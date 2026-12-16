'use strict';
// Core payment logic. Rules enforced here:
//  * The amount charged always comes from the application's fee snapshot in our DB — never from the browser.
//  * An application is marked paid ONLY from a payment entity fetched from the gateway API (server to server)
//    or from a webhook whose HMAC signature verified AND whose payment we re-fetch from the API.
//    Browser redirects only trigger a server-side re-check; their contents never set a status.
//  * Idempotent: one row per gateway payment id, webhook event ids deduplicated, one open order per
//    application, one successful payment per application (DB unique indexes back these up).
//  * Any extra captured payment (double payment, or payment begun after the deadline) is refunded automatically.
const { now, audit } = require('../util');

const PAID_STATES = ['SUCCESS', 'REFUND_INITIATED', 'REFUND_COMPLETED', 'REFUND_FAILED'];
const iso = (unixSec) => (unixSec ? new Date(unixSec * 1000).toISOString() : null);

class PaymentError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

function methodDetail(p) {
  if (p.method === 'upi') return p.upi?.app ? ({ google_pay: 'Google Pay', phonepe: 'PhonePe', paytm: 'Paytm', bhim: 'BHIM', upi_qr: 'QR Code', upi_id: p.vpa || 'UPI ID' }[p.upi.app] || p.upi.app) : (p.vpa || null);
  if (p.method === 'card' && p.card) return `${p.card.network || ''} ${p.card.type || ''} ••••${p.card.last4 || ''}`.trim(); // last4 only; never full PAN
  if (p.method === 'netbanking') return p.bank;
  if (p.method === 'wallet') return p.wallet;
  return null;
}

function createPaymentService({ db, gateway, cfg, notify = async () => {}, log = console }) {
  // Per-key async mutex so concurrent requests (double clicks, webhook + callback) serialize.
  const locks = new Map();
  async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release; const p = new Promise((r) => (release = r));
    const chain = prev.then(() => p);
    locks.set(key, chain);
    await prev;
    try { return await fn(); } finally { release(); if (locks.get(key) === chain) locks.delete(key); }
  }

  const getApp = (id) => db.get('SELECT * FROM applications WHERE id = ?', id);
  // Job fair capacity: confirmed registrations hold a seat (a fully refunded one releases it).
  function seatsLeft(jobId, exceptAppId = 0) {
    const job = db.get('SELECT capacity FROM jobs WHERE id = ?', jobId);
    if (!job?.capacity) return Infinity;
    const taken = db.get("SELECT COUNT(*) n FROM applications WHERE job_id = ? AND stage = 'submitted' AND payment_status <> 'REFUND_COMPLETED' AND id <> ?", jobId, exceptAppId).n;
    return job.capacity - taken;
  }
  const deadlinePassed = (app) => app.fee_payment_deadline && new Date(app.fee_payment_deadline) < new Date();

  function issueApplicationNo(app) {
    if (app.application_no) return app.application_no;
    const no = `APP-${new Date().getUTCFullYear()}-${String(app.job_id).padStart(3, '0')}-${String(app.id).padStart(6, '0')}`;
    db.run('UPDATE applications SET application_no = ? WHERE id = ? AND application_no IS NULL', no, app.id);
    return no;
  }

  // ------------------------------------------------------------------ orders
  async function ensureOrder(appId, { ip } = {}) {
    return withLock(`app:${appId}`, async () => {
      let app = getApp(appId);
      if (!app) throw new PaymentError('Application not found', 'NOT_FOUND');
      if (!app.fee_is_paid) throw new PaymentError('This job does not require payment', 'FREE');
      if (PAID_STATES.includes(app.payment_status)) throw new PaymentError('Payment already received for this application', 'ALREADY_PAID');
      if (!app.terms_accepted_at) throw new PaymentError('Please review your application and accept the fee and refund policy first', 'TERMS');

      let order = db.get("SELECT * FROM payment_orders WHERE application_id = ? AND status = 'open'", app.id);
      if (order) {
        await syncOrderUnlocked(order, 'pre_pay_check'); // the earlier attempt may have succeeded already
        app = getApp(appId);
        if (PAID_STATES.includes(app.payment_status)) throw new PaymentError('Payment already received for this application', 'ALREADY_PAID');
      }
      if (deadlinePassed(app)) {
        await expireUnlocked(app);
        throw new PaymentError('The payment deadline for this job has passed', 'EXPIRED');
      }
      if (app.payment_status === 'EXPIRED') throw new PaymentError('This application has expired', 'EXPIRED');
      if (seatsLeft(app.job_id) <= 0) throw new PaymentError('Registrations are full', 'FULL');
      order = db.get("SELECT * FROM payment_orders WHERE application_id = ? AND status = 'open'", app.id);
      if (order) return order; // reuse: the same order is retried until paid -> no parallel charges

      const receipt = `A${app.id}-${Date.now().toString(36)}`; // unique, <= 40 chars
      const g = await gateway.createOrder({
        amount: app.fee_paise, currency: app.fee_currency, receipt,
        notes: { application_ref: String(app.id), job_id: String(app.job_id) },
      });
      if (g.amount !== app.fee_paise || g.currency !== app.fee_currency) throw new PaymentError('Gateway returned a mismatching order amount', 'MISMATCH');
      return db.tx(() => {
        db.run(`INSERT INTO payment_orders(application_id, gateway, gateway_order_id, receipt, amount_paise, currency, status, created_at, expires_at)
                VALUES (?,?,?,?,?,?,'open',?,?)`, app.id, gateway.name, g.id, receipt, g.amount, g.currency, now(), app.fee_payment_deadline || '');
        if (app.payment_status === 'FAILED') db.run("UPDATE applications SET payment_status='PENDING', updated_at=? WHERE id=?", now(), app.id);
        audit(db, { actor: 'candidate', action: 'ORDER_CREATED', entity: 'application', entityId: app.id, details: { order: g.id, amount: g.amount, receipt }, ip });
        return db.get('SELECT * FROM payment_orders WHERE gateway_order_id = ?', g.id);
      });
    });
  }

  async function syncOrder(orderRow, source = 'api_sync') {
    return withLock(`app:${orderRow.application_id}`, () => syncOrderUnlocked(orderRow, source));
  }
  async function syncOrderUnlocked(orderRow, source) {
    const list = await gateway.fetchOrderPayments(orderRow.gateway_order_id);
    for (const p of list.items || []) await recordUnlocked(p, source);
    db.run('UPDATE payment_orders SET last_synced_at = ? WHERE id = ?', now(), orderRow.id);
  }

  // ------------------------------------------------------------------ payments
  // `p` must be a payment entity obtained from the gateway API (or a signature-verified webhook re-fetched from the API).
  async function recordGatewayPayment(p, source) {
    const order = db.get('SELECT * FROM payment_orders WHERE gateway_order_id = ?', p.order_id);
    if (!order) { audit(db, { action: 'PAYMENT_UNKNOWN_ORDER', entity: 'gateway_payment', entityId: p.id, details: { order: p.order_id, source } }); return { ignored: true }; }
    return withLock(`app:${order.application_id}`, () => recordUnlocked(p, source));
  }

  async function recordUnlocked(p, source) {
    const order = db.get('SELECT * FROM payment_orders WHERE gateway_order_id = ?', p.order_id);
    if (!order) return { ignored: true };
    if (p.amount !== order.amount_paise || p.currency !== order.currency) {
      audit(db, { action: 'PAYMENT_AMOUNT_MISMATCH', entity: 'application', entityId: order.application_id, details: { payment: p.id, got: p.amount, expected: order.amount_paise, source } });
      return { ignored: true, reason: 'amount_mismatch' };
    }
    if (p.status === 'authorized') {
      // Auto-capture should normally be enabled in the Razorpay dashboard; capture defensively if not.
      try { p = await gateway.capturePayment(p.id, p.amount, p.currency); audit(db, { action: 'PAYMENT_CAPTURED_BY_SERVER', entity: 'gateway_payment', entityId: p.id }); }
      catch (e) { p = await gateway.fetchPayment(p.id); }
    }
    const kind = ['captured', 'refunded'].includes(p.status) ? 'paid' : p.status === 'failed' ? 'failed' : 'pending';
    const t = now();
    let after = null;

    db.tx(() => {
      const app = getApp(order.application_id);
      const existing = db.get('SELECT * FROM payments WHERE gateway_payment_id = ?', p.id);
      const common = [p.method || null, methodDetail(p), iso(p.created_at)];

      if (kind === 'paid') {
        if (existing && !['PENDING', 'FAILED'].includes(existing.status)) return; // already recorded — idempotent
        const other = db.get(`SELECT id FROM payments WHERE application_id = ? AND is_duplicate = 0 AND status NOT IN ('PENDING','FAILED') AND gateway_payment_id <> ?`, app.id, p.id);
        const startedAfterDeadline = app.fee_payment_deadline && p.created_at && iso(p.created_at) > app.fee_payment_deadline;
        const full = !other && !startedAfterDeadline && seatsLeft(app.job_id, app.id) <= 0;
        const duplicate = !!other || !!startedAfterDeadline || full;
        let payId;
        if (existing) {
          db.run(`UPDATE payments SET status='SUCCESS', is_duplicate=?, method=?, method_detail=?, gateway_created_at=?, captured_at=?, error_description=NULL, updated_at=? WHERE id=?`,
            duplicate ? 1 : 0, ...common, t, t, existing.id);
          payId = existing.id;
        } else {
          payId = db.run(`INSERT INTO payments(application_id, order_id, gateway_payment_id, amount_paise, currency, method, method_detail, gateway_created_at, status, is_duplicate, captured_at, created_at, updated_at)
                  VALUES (?,?,?,?,?,?,?,?,'SUCCESS',?,?,?,?)`, app.id, order.id, p.id, p.amount, p.currency, ...common, duplicate ? 1 : 0, t, t, t).lastInsertRowid;
        }
        const receiptNo = `RCT-${t.slice(0, 10).replace(/-/g, '')}-${String(payId).padStart(6, '0')}`;
        db.run('UPDATE payments SET receipt_no = COALESCE(receipt_no, ?) WHERE id = ?', receiptNo, payId);
        db.run("UPDATE payment_orders SET status='paid' WHERE id = ?", order.id);
        if (duplicate) {
          audit(db, { action: 'DUPLICATE_PAYMENT_DETECTED', entity: 'payment', entityId: payId, details: { gateway_payment: p.id, reason: other ? 'already_paid' : full ? 'capacity_full' : 'after_deadline', source } });
          after = { refund: payId, reason: other ? 'Automatic refund: duplicate payment for an application that was already paid'
            : full ? 'Automatic refund: registrations were already full when this payment arrived' : 'Automatic refund: payment started after the payment deadline' };
          return;
        }
        const appNo = issueApplicationNo(app);
        db.run("UPDATE applications SET payment_status='SUCCESS', stage='submitted', submitted_at=COALESCE(submitted_at, ?), updated_at=? WHERE id=?", t, t, app.id);
        // Any other open order for this application can no longer be used.
        db.run("UPDATE payment_orders SET status='expired' WHERE application_id = ? AND status = 'open'", app.id);
        audit(db, { action: 'PAYMENT_SUCCESSFUL', entity: 'application', entityId: app.id, details: { application_no: appNo, gateway_payment: p.id, amount: p.amount, method: p.method, receipt_no: receiptNo, source } });
        after = { success: payId };
      } else if (kind === 'failed') {
        if (existing && existing.status !== 'PENDING') return;
        if (existing) db.run(`UPDATE payments SET status='FAILED', error_description=?, updated_at=? WHERE id=?`, p.error_description || 'Payment failed', t, existing.id);
        else db.run(`INSERT INTO payments(application_id, order_id, gateway_payment_id, amount_paise, currency, method, method_detail, gateway_created_at, status, error_description, created_at, updated_at)
                 VALUES (?,?,?,?,?,?,?,?,'FAILED',?,?,?)`, app.id, order.id, p.id, p.amount, p.currency, ...common, p.error_description || 'Payment failed', t, t);
        if (app.payment_status === 'PENDING') db.run("UPDATE applications SET payment_status='FAILED', updated_at=? WHERE id=?", t, app.id);
        audit(db, { action: 'PAYMENT_FAILED', entity: 'application', entityId: app.id, details: { gateway_payment: p.id, error: p.error_description, source } });
      } else if (!existing) {
        db.run(`INSERT INTO payments(application_id, order_id, gateway_payment_id, amount_paise, currency, method, method_detail, gateway_created_at, status, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,'PENDING',?,?)`, app.id, order.id, p.id, p.amount, p.currency, ...common, t, t);
      }
    });

    if (after?.refund) {
      // Must not hold the app lock across refund? Refund uses its own lock key, so this is safe.
      try { await initiateRefund({ paymentId: after.refund, reason: after.reason, actor: 'system:auto-refund' }); }
      catch (e) { log.error?.('auto refund failed', e.message); audit(db, { action: 'AUTO_REFUND_FAILED', entity: 'payment', entityId: after.refund, details: { error: e.message } }); }
      return { duplicate: true };
    }
    if (after?.success) {
      notify('payment_success', { paymentId: after.success }).catch((e) => log.error?.('notify failed', e.message));
      return { success: true };
    }
    return { kind };
  }

  // ------------------------------------------------------------------ browser return
  // The browser POSTs here after checkout. Its contents are only used to find the order; the status is
  // re-read from the gateway API. A bad signature is logged as suspicious.
  async function handleCheckoutCallback(body, { ip } = {}) {
    let orderId = body.razorpay_order_id; let paymentId = body.razorpay_payment_id;
    if (!orderId && body['error[metadata]']) {
      try { const m = JSON.parse(body['error[metadata]']); orderId = m.order_id; paymentId = m.payment_id; } catch {}
    }
    if (typeof orderId !== 'string' || !/^order_[A-Za-z0-9]{6,40}$/.test(orderId)) return null;
    const order = db.get('SELECT * FROM payment_orders WHERE gateway_order_id = ?', orderId);
    if (!order) return null;
    const sigOk = body.razorpay_signature ? gateway.verifyCheckoutSignature({ orderId, paymentId, signature: body.razorpay_signature }) : null;
    audit(db, { actor: 'candidate', action: sigOk === false ? 'CHECKOUT_CALLBACK_BAD_SIGNATURE' : 'CHECKOUT_CALLBACK', entity: 'application', entityId: order.application_id,
      details: { order: orderId, payment: paymentId, signature_valid: sigOk, error: body['error[description]'] }, ip });
    try { await syncOrder(order, 'checkout_callback'); } catch (e) { log.error?.('callback sync failed', e.message); }
    return getApp(order.application_id);
  }

  // ------------------------------------------------------------------ webhooks
  async function handleWebhook(rawBody, { signature, eventId, ip } = {}) {
    const valid = gateway.verifyWebhookSignature(rawBody, signature);
    const payloadText = rawBody.toString('utf8').slice(0, 200000);
    let evt = null; try { evt = JSON.parse(payloadText); } catch {}
    if (!valid) {
      db.run('INSERT INTO webhook_events(event_id, event, signature_valid, payload, received_at, result) VALUES (NULL,?,0,?,?,?)', evt?.event || null, payloadText, now(), 'rejected: bad signature');
      audit(db, { action: 'WEBHOOK_REJECTED', details: { reason: 'invalid signature', event: evt?.event }, ip });
      return { status: 400, body: 'invalid signature' };
    }
    if (!evt) return { status: 400, body: 'invalid json' };
    const eid = eventId || `nohdr:${require('crypto').createHash('sha256').update(rawBody).digest('hex')}`;
    const prior = db.get('SELECT * FROM webhook_events WHERE event_id = ?', eid);
    if (prior?.processed_at) return { status: 200, body: 'duplicate event ignored' };
    if (!prior) db.run('INSERT INTO webhook_events(event_id, event, signature_valid, payload, received_at) VALUES (?,?,1,?,?)', eid, evt.event, payloadText, now());

    let result = 'ignored';
    try {
      const pay = evt.payload?.payment?.entity; const ref = evt.payload?.refund?.entity;
      if (['payment.captured', 'payment.authorized', 'payment.failed', 'order.paid'].includes(evt.event) && pay?.id) {
        const fresh = await gateway.fetchPayment(pay.id); // confirm with the gateway API, not just the payload
        const r = await recordGatewayPayment(fresh, `webhook:${evt.event}`);
        result = JSON.stringify(r);
      } else if (['refund.created', 'refund.processed', 'refund.failed'].includes(evt.event) && ref?.id) {
        const fresh = await gateway.fetchRefund(ref.id);
        result = applyRefundEntity(fresh, `webhook:${evt.event}`);
      }
    } catch (e) {
      db.run('UPDATE webhook_events SET result = ? WHERE event_id = ?', 'error: ' + e.message, eid);
      return { status: 500, body: 'processing error, retry' }; // gateway will retry delivery
    }
    db.run('UPDATE webhook_events SET processed_at = ?, result = ? WHERE event_id = ?', now(), result, eid);
    return { status: 200, body: 'ok' };
  }

  // ------------------------------------------------------------------ refunds
  const REFUND_MAP = { pending: 'REFUND_INITIATED', processed: 'REFUND_COMPLETED', failed: 'REFUND_FAILED' };

  function refundSummary(paymentId) {
    const pay = db.get('SELECT * FROM payments WHERE id = ?', paymentId);
    const r = db.get(`SELECT COALESCE(SUM(CASE WHEN status IN ('REQUESTING','REFUND_INITIATED','REFUND_COMPLETED') THEN amount_paise END),0) AS committed,
                             COALESCE(SUM(CASE WHEN status = 'REFUND_COMPLETED' THEN amount_paise END),0) AS completed,
                             SUM(CASE WHEN status IN ('REQUESTING','REFUND_INITIATED') THEN 1 ELSE 0 END) AS inflight
                      FROM refunds WHERE payment_id = ?`, paymentId);
    return { pay, committed: r.committed, completed: r.completed, inflight: r.inflight || 0, refundable: pay ? pay.amount_paise - r.committed : 0 };
  }

  function recomputePaymentStatus(paymentId) {
    const pay = db.get('SELECT * FROM payments WHERE id = ?', paymentId);
    const latest = db.get('SELECT status FROM refunds WHERE payment_id = ? ORDER BY id DESC LIMIT 1', paymentId);
    let st = 'SUCCESS';
    if (latest) st = latest.status === 'REQUESTING' ? 'REFUND_INITIATED' : latest.status;
    db.run('UPDATE payments SET status = ?, updated_at = ? WHERE id = ?', st, now(), paymentId);
    if (!pay.is_duplicate) db.run('UPDATE applications SET payment_status = ?, updated_at = ? WHERE id = ?', st, now(), pay.application_id);
    return st;
  }

  async function initiateRefund({ paymentId, amountPaise, reason, actor, ip }) {
    return withLock(`refund:${paymentId}`, async () => {
      const s = refundSummary(paymentId);
      if (!s.pay) throw new PaymentError('Payment not found', 'NOT_FOUND');
      if (!PAID_STATES.includes(s.pay.status)) throw new PaymentError('Only successful payments can be refunded', 'NOT_ELIGIBLE');
      if (s.inflight) throw new PaymentError('A refund for this payment is already in progress', 'IN_PROGRESS');
      const amount = amountPaise ?? s.refundable;
      if (!Number.isInteger(amount) || amount < 100 || amount > s.refundable)
        throw new PaymentError(`Refund amount must be between ₹1.00 and the refundable balance (₹${(s.refundable / 100).toFixed(2)})`, 'BAD_AMOUNT');
      if (!reason || reason.trim().length < 3) throw new PaymentError('A refund reason is required', 'REASON');

      const refundId = db.tx(() => {
        const id = db.run(`INSERT INTO refunds(payment_id, amount_paise, status, reason, initiated_by, created_at, updated_at) VALUES (?,?, 'REQUESTING', ?,?,?,?)`,
          paymentId, amount, reason.trim(), actor, now(), now()).lastInsertRowid;
        recomputePaymentStatus(paymentId);
        audit(db, { actor, action: 'REFUND_REQUESTED', entity: 'payment', entityId: paymentId, details: { refund: id, amount, reason }, ip });
        return id;
      });
      try {
        const g = await gateway.refundPayment(s.pay.gateway_payment_id, { amount, receipt: `RF${refundId}`, notes: { reason: reason.slice(0, 250), refund_ref: String(refundId) } });
        db.tx(() => {
          db.run('UPDATE refunds SET gateway_refund_id = ?, status = ?, updated_at = ? WHERE id = ?', g.id, REFUND_MAP[g.status] || 'REFUND_INITIATED', now(), refundId);
          recomputePaymentStatus(paymentId);
          audit(db, { actor, action: 'REFUND_INITIATED', entity: 'payment', entityId: paymentId, details: { refund: refundId, gateway_refund: g.id, status: g.status }, ip });
        });
      } catch (e) {
        if (e.status === 0) { // timeout / network: outcome unknown; reconciliation will look it up by receipt
          audit(db, { actor, action: 'REFUND_OUTCOME_UNKNOWN', entity: 'payment', entityId: paymentId, details: { refund: refundId, error: e.message } });
          return db.get('SELECT * FROM refunds WHERE id = ?', refundId);
        }
        db.tx(() => {
          db.run("UPDATE refunds SET status = 'REFUND_FAILED', error = ?, updated_at = ? WHERE id = ?", e.message, now(), refundId);
          recomputePaymentStatus(paymentId);
          audit(db, { actor, action: 'REFUND_REJECTED_BY_GATEWAY', entity: 'payment', entityId: paymentId, details: { refund: refundId, error: e.message } });
        });
        throw new PaymentError(`Gateway rejected the refund: ${e.message}`, 'GATEWAY');
      }
      return db.get('SELECT * FROM refunds WHERE id = ?', refundId);
    });
  }

  function applyRefundEntity(r, source) {
    let row = db.get('SELECT * FROM refunds WHERE gateway_refund_id = ?', r.id);
    if (!row && /^RF\d+$/.test(r.receipt || '')) row = db.get("SELECT * FROM refunds WHERE id = ? AND gateway_refund_id IS NULL", Number(r.receipt.slice(2)));
    if (!row) { audit(db, { action: 'REFUND_UNKNOWN', entity: 'gateway_refund', entityId: r.id, details: { source } }); return 'unknown refund'; }
    const st = REFUND_MAP[r.status] || row.status;
    if (row.status === st && row.gateway_refund_id === r.id) return 'no change';
    if (row.status === 'REFUND_COMPLETED') return 'already completed';
    db.tx(() => {
      db.run('UPDATE refunds SET gateway_refund_id = ?, status = ?, updated_at = ? WHERE id = ?', r.id, st, now(), row.id);
      recomputePaymentStatus(row.payment_id);
      audit(db, { action: st, entity: 'payment', entityId: row.payment_id, details: { refund: row.id, gateway_refund: r.id, source } });
    });
    if (st === 'REFUND_COMPLETED' || st === 'REFUND_FAILED') notify('refund_update', { refundId: row.id }).catch(() => {});
    return st;
  }

  async function syncRefund(refundRow) {
    if (refundRow.gateway_refund_id) return applyRefundEntity(await gateway.fetchRefund(refundRow.gateway_refund_id), 'api_sync');
    const pay = db.get('SELECT * FROM payments WHERE id = ?', refundRow.payment_id);
    const list = await gateway.fetchPaymentRefunds(pay.gateway_payment_id);
    const match = (list.items || []).find((x) => x.receipt === `RF${refundRow.id}`);
    if (match) return applyRefundEntity(match, 'api_sync');
    if (Date.now() - new Date(refundRow.created_at).getTime() > 10 * 60000) {
      db.tx(() => {
        db.run("UPDATE refunds SET status='REFUND_FAILED', error='Refund was not created at the gateway', updated_at=? WHERE id=?", now(), refundRow.id);
        recomputePaymentStatus(refundRow.payment_id);
        audit(db, { action: 'REFUND_FAILED', entity: 'payment', entityId: refundRow.payment_id, details: { refund: refundRow.id, reason: 'not found at gateway' } });
      });
      return 'REFUND_FAILED';
    }
    return 'pending';
  }

  // ------------------------------------------------------------------ expiry & reconciliation
  async function expireUnlocked(app) {
    const open = db.all("SELECT * FROM payment_orders WHERE application_id = ? AND status = 'open'", app.id);
    for (const o of open) { try { await syncOrderUnlocked(o, 'pre_expiry_check'); } catch (e) { return false; } }
    const fresh = getApp(app.id);
    if (!['PENDING', 'FAILED'].includes(fresh.payment_status)) return false;
    db.tx(() => {
      db.run("UPDATE payment_orders SET status='expired' WHERE application_id = ? AND status = 'open'", app.id);
      db.run("UPDATE applications SET payment_status='EXPIRED', updated_at=? WHERE id=?", now(), app.id);
      audit(db, { action: 'PAYMENT_EXPIRED', entity: 'application', entityId: app.id, details: { deadline: app.fee_payment_deadline } });
    });
    return true;
  }

  async function expireOverdue() {
    const rows = db.all(`SELECT * FROM applications WHERE fee_is_paid = 1 AND payment_status IN ('PENDING','FAILED')
                         AND fee_payment_deadline IS NOT NULL AND fee_payment_deadline < ?`, now());
    let n = 0;
    for (const a of rows) if (await withLock(`app:${a.id}`, () => expireUnlocked(a))) n++;
    return n;
  }

  async function reconcile() {
    const cutoff = new Date(Date.now() - 60000).toISOString();
    const orders = db.all(`SELECT * FROM payment_orders WHERE status='open' AND created_at < ? AND (last_synced_at IS NULL OR last_synced_at < ?) ORDER BY id LIMIT 100`,
      cutoff, new Date(Date.now() - 5 * 60000).toISOString());
    for (const o of orders) { try { await syncOrder(o, 'reconcile'); } catch (e) { log.error?.('reconcile order', o.gateway_order_id, e.message); } }
    const refunds = db.all("SELECT * FROM refunds WHERE status IN ('REQUESTING','REFUND_INITIATED') AND updated_at < ? LIMIT 100", cutoff);
    for (const r of refunds) { try { await syncRefund(r); } catch (e) { log.error?.('reconcile refund', r.id, e.message); } }
    const expired = await expireOverdue();
    return { orders: orders.length, refunds: refunds.length, expired };
  }

  return { seatsLeft, ensureOrder, syncOrder, recordGatewayPayment, handleCheckoutCallback, handleWebhook, initiateRefund, syncRefund, applyRefundEntity, refundSummary, expireOverdue, reconcile, issueApplicationNo, PAID_STATES };
}

module.exports = { createPaymentService, PaymentError, PAID_STATES };
