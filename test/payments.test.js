'use strict';
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { hmacHex } = require('../src/gateway/razorpay');
const { startServer, client, candidate, addJob, apply, payNow, appRow, adminLogin } = require('./helpers');

let ctx;
before(async () => { ctx = await startServer(); });
after(async () => { await ctx.close(); });

function pdfText(buf) {
  const f = path.join(os.tmpdir(), `t-${Date.now()}-${Math.random()}.pdf`);
  fs.writeFileSync(f, buf);
  try { return execFileSync('pdftotext', ['-layout', f, '-']).toString(); } catch { return null; } finally { fs.unlinkSync(f); }
}
const emu = () => ctx.emulator;
const webhook = (payloadObj, { secret = ctx.cfg.razorpay.webhookSecret, eventId = 'evt_' + Math.random().toString(36).slice(2) } = {}) => {
  const body = JSON.stringify(payloadObj);
  return fetch(ctx.url + '/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': hmacHex(secret, body), 'x-razorpay-event-id': eventId } });
};

describe('free jobs', () => {
  test('free application skips payment and issues Application ID + acknowledgement', async () => {
    const job = addJob(ctx.db, { isPaid: 0 });
    const c = client(ctx.url);
    const { token } = await apply(ctx, c, job);
    let a = appRow(ctx, token);
    assert.equal(a.payment_status, 'NOT_REQUIRED'); assert.equal(a.application_no, null);
    const review = await c.get(`/a/${token}`);
    assert.match(review.text, /No fee required/); assert.doesNotMatch(review.text, /Pay Now/);
    const csrf = await c.csrf(`/a/${token}`);
    const r = await c.post(`/a/${token}/pay`, { accept: '1', _csrf: csrf });
    assert.equal(ctx.db.get('SELECT COUNT(*) n FROM payment_orders WHERE application_id = ?', a.id).n, 0, 'no order for free job');
    await c.post(`/a/${token}/submit`, { accept: '1', _csrf: csrf });
    a = appRow(ctx, token);
    assert.equal(a.stage, 'submitted'); assert.match(a.application_no, /^APP-\d{4}-\d{3}-\d{6}$/);
    const pdf = await c.get(`/a/${token}/acknowledgement.pdf`);
    assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    const txt = pdfText(pdf.buf); if (txt) assert.match(txt, new RegExp(a.application_no));
    assert.equal((await c.get(`/a/${token}/receipt.pdf`)).status, 404, 'no receipt for free job');
  });
});

describe('paid job — full happy path through hosted checkout', () => {
  test('apply → review shows full fee + refund policy → Pay Now → gateway → webhook → success, receipt', async () => {
    const job = addJob(ctx.db, { title: 'Accountant', fee: 20000 });
    const c = client(ctx.url);
    const { token } = await apply(ctx, c, job);
    assert.equal(appRow(ctx, token).payment_status, 'PENDING');
    const review = await c.get(`/a/${token}`);
    assert.match(review.text, /₹200\.00/); assert.match(review.text, /Refundable within 7 days/); assert.match(review.text, /Pay Now/);

    // Pay Now without accepting the fee/refund terms is refused.
    const csrf = await c.csrf(`/a/${token}`);
    const noTerms = await c.post(`/a/${token}/pay`, { _csrf: csrf });
    assert.match(noTerms.location, /e=terms/);

    const { r, order } = await payNow(ctx, c, token);
    assert.equal(r.status, 303); assert.match(r.location, /\/checkout$/);
    assert.equal(order.amount_paise, 20000); assert.equal(order.status, 'open');
    const co = await c.get(`/a/${token}/checkout`);
    assert.match(co.text, /sandbox-gateway\/checkout\?/);

    // Candidate completes payment in the gateway's hosted checkout (UPI via PhonePe).
    const gw = client(ctx.url);
    const page = await gw.get(`/sandbox-gateway/checkout?key=${ctx.cfg.razorpay.keyId}&order_id=${order.gateway_order_id}&callback_url=/payments/callback`);
    assert.equal(page.status, 200);
    const done = await gw.post('/sandbox-gateway/checkout/complete', { order_id: order.gateway_order_id, callback_url: '/payments/callback', method: 'upi', upi_option: 'phonepe', outcome: 'success', webhook: 'sync' });
    const fields = Object.fromEntries([...done.text.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    assert.ok(fields.razorpay_signature);

    // Webhook (signed) already arrived; browser returns to callback.
    const cb = await c.post('/payments/callback', fields);
    assert.equal(cb.status, 303);
    const a = appRow(ctx, token);
    assert.equal(a.payment_status, 'SUCCESS'); assert.equal(a.stage, 'submitted'); assert.match(a.application_no, /^APP-/);
    const p = ctx.db.get('SELECT * FROM payments WHERE application_id = ?', a.id);
    assert.equal(p.status, 'SUCCESS'); assert.equal(p.method, 'upi'); assert.equal(p.method_detail, 'PhonePe'); assert.match(p.receipt_no, /^RCT-\d{8}-\d{6}$/);
    const status = await c.get(`/a/${token}`);
    assert.match(status.text, /Payment Successful/); assert.match(status.text, new RegExp(p.gateway_payment_id));

    const receipt = await c.get(`/a/${token}/receipt.pdf`);
    assert.equal(receipt.status, 200);
    const txt = pdfText(receipt.buf);
    if (txt) {
      for (const needle of [ctx.db.settings().site_name, p.receipt_no, 'Asha Verma', a.application_no, 'Accountant', '₹200.00', 'UPI (PhonePe)', p.gateway_payment_id, 'Payment Successful', 'Payment date'])
        assert.ok(txt.includes(needle), `receipt contains ${needle}`);
    }
    // Confirmation email with both PDFs queued.
    const mail = ctx.db.get('SELECT * FROM outbox WHERE to_addr = ? ORDER BY id DESC', a.email);
    assert.match(mail.subject, /Payment successful/); assert.match(mail.attachments, /receipt-.*acknowledgement-/);
    // Paying again is impossible.
    const again = await c.post(`/a/${token}/pay`, { accept: '1', _csrf: await c.csrf(`/a/${token}`) });
    assert.equal(again.location, `/a/${token}`);
    assert.equal(ctx.db.get('SELECT COUNT(*) n FROM payment_orders WHERE application_id = ?', a.id).n, 1);
  });

  test('all payment methods are recorded (cards store last4 only)', async () => {
    const cases = [['upi', 'google_pay', 'Google Pay'], ['upi', 'paytm', 'Paytm'], ['upi', 'upi_qr', 'QR Code'], ['card', 'debit_rupay', 'RuPay debit ••••1111'],
      ['card', 'credit_mastercard', 'MasterCard credit ••••1111'], ['netbanking', 'HDFC', 'HDFC'], ['wallet', 'mobikwik', 'mobikwik']];
    const job = addJob(ctx.db, { fee: 10000 });
    for (const [method, option, detail] of cases) {
      const c = client(ctx.url);
      const { token } = await apply(ctx, c, job);
      const { order } = await payNow(ctx, c, token);
      await emu().simulatePayment({ orderId: order.gateway_order_id, method, option, webhook: 'sync' });
      const p = ctx.db.get('SELECT * FROM payments WHERE application_id = ?', appRow(ctx, token).id);
      assert.equal(p.status, 'SUCCESS'); assert.equal(p.method, method); assert.equal(p.method_detail, detail);
    }
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM payments WHERE method_detail LIKE '%4111%'").n, 0);
  });
});

describe('never trust the browser', () => {
  test('forged callback (bad signature, fake payment id) does not mark paid', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url);
    const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    const r = await c.post('/payments/callback', { razorpay_order_id: order.gateway_order_id, razorpay_payment_id: 'pay_FAKE1234567890', razorpay_signature: 'deadbeef'.repeat(8) });
    assert.equal(r.status, 303);
    assert.equal(appRow(ctx, token).payment_status, 'PENDING');
    assert.ok(ctx.db.get("SELECT 1 FROM audit_logs WHERE action = 'CHECKOUT_CALLBACK_BAD_SIGNATURE' AND entity_id = ?", String(appRow(ctx, token).id)));
  });

  test('a VALID signature alone is not enough: status comes from the gateway API', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url);
    const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    // Attacker who somehow has a correctly signed pair for a payment that is not captured (e.g. failed attempt).
    const { payment, signature } = await emu().simulatePayment({ orderId: order.gateway_order_id, outcome: 'failure', webhook: 'none' });
    await c.post('/payments/callback', { razorpay_order_id: order.gateway_order_id, razorpay_payment_id: payment.id, razorpay_signature: signature });
    assert.equal(appRow(ctx, token).payment_status, 'FAILED');
  });

  test('client cannot change the amount: order amount comes from the DB snapshot', async () => {
    const job = addJob(ctx.db, { fee: 50000 });
    const c = client(ctx.url);
    const { token } = await apply(ctx, c, job);
    const csrf = await c.csrf(`/a/${token}`);
    await c.post(`/a/${token}/pay`, { accept: '1', _csrf: csrf, amount: '1', fee_paise: '100' });
    const order = ctx.db.get('SELECT * FROM payment_orders WHERE application_id = ?', appRow(ctx, token).id);
    assert.equal(order.amount_paise, 50000);
    assert.equal(emu().orders.get(order.gateway_order_id).amount, 50000);
  });

  test('payment whose amount differs from the order is rejected', async () => {
    const job = addJob(ctx.db, { fee: 50000 });
    const c = client(ctx.url);
    const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    const o = emu().orders.get(order.gateway_order_id); o.amount = 100; // tampered at gateway side
    await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'sync' });
    assert.equal(appRow(ctx, token).payment_status, 'PENDING');
    assert.ok(ctx.db.get("SELECT 1 FROM audit_logs WHERE action = 'PAYMENT_AMOUNT_MISMATCH'"));
  });

  test('lost webhook: callback triggers server-side API verification; reconciliation also catches it', async () => {
    const job = addJob(ctx.db);
    const c1 = client(ctx.url); const t1 = (await apply(ctx, c1, job)).token;
    const o1 = (await payNow(ctx, c1, t1)).order;
    const pay1 = await emu().simulatePayment({ orderId: o1.gateway_order_id, webhook: 'none' });
    await c1.post('/payments/callback', { razorpay_order_id: o1.gateway_order_id, razorpay_payment_id: pay1.payment.id, razorpay_signature: pay1.signature });
    assert.equal(appRow(ctx, t1).payment_status, 'SUCCESS');

    // No webhook AND the browser never came back (closed tab): background reconciliation finds it.
    const c2 = client(ctx.url); const t2 = (await apply(ctx, c2, job)).token;
    const o2 = (await payNow(ctx, c2, t2)).order;
    await emu().simulatePayment({ orderId: o2.gateway_order_id, webhook: 'none' });
    assert.equal(appRow(ctx, t2).payment_status, 'PENDING');
    ctx.db.run("UPDATE payment_orders SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", o2.id);
    await ctx.payments.reconcile();
    assert.equal(appRow(ctx, t2).payment_status, 'SUCCESS');
  });
});

describe('webhooks', () => {
  test('rejects invalid signature and changes nothing', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    const { payment } = await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'none' });
    const r = await webhook({ event: 'payment.captured', payload: { payment: { entity: payment } } }, { secret: 'wrong-secret' });
    assert.equal(r.status, 400);
    assert.equal(appRow(ctx, token).payment_status, 'PENDING');
    const r2 = await fetch(ctx.url + '/webhooks/razorpay', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(r2.status, 400, 'missing signature');
    assert.ok(ctx.db.get("SELECT 1 FROM webhook_events WHERE signature_valid = 0"));
  });

  test('forged webhook payload with valid signature is still verified against the API', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    const { payment } = await emu().simulatePayment({ orderId: order.gateway_order_id, outcome: 'failure', webhook: 'none' });
    // Payload claims "captured" but the API says failed.
    const r = await webhook({ event: 'payment.captured', payload: { payment: { entity: { ...payment, status: 'captured' } } } });
    assert.equal(r.status, 200);
    assert.equal(appRow(ctx, token).payment_status, 'FAILED');
  });

  test('replayed webhooks and repeated events are processed exactly once', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    const { payment } = await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'none' });
    const evt = { event: 'payment.captured', payload: { payment: { entity: payment } } };
    const results = await Promise.all([webhook(evt, { eventId: 'evt_same' }), webhook(evt, { eventId: 'evt_same' }), webhook(evt), webhook({ event: 'order.paid', payload: { payment: { entity: payment } } })]);
    results.forEach((r) => assert.equal(r.status, 200));
    const a = appRow(ctx, token);
    assert.equal(ctx.db.get('SELECT COUNT(*) n FROM payments WHERE application_id = ?', a.id).n, 1);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM audit_logs WHERE action = 'PAYMENT_SUCCESSFUL' AND entity_id = ?", String(a.id)).n, 1);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM outbox WHERE to_addr = ? AND subject LIKE 'Payment successful%'", a.email).n, 1);
  });
});

describe('duplicates', () => {
  test('same email or mobile cannot apply twice for the same job; resume link is emailed, not shown', async () => {
    const job = addJob(ctx.db);
    const data = candidate();
    const c = client(ctx.url);
    const { token } = await apply(ctx, c, job, data);
    const other = client(ctx.url);
    const csrf = await other.csrf(`/jobs/${job}/apply`);
    const r1 = await other.post(`/jobs/${job}/apply`, { ...data, phone: '9000000001', _csrf: csrf });
    assert.equal(r1.status, 200); assert.match(r1.text, /already exists/); assert.ok(!r1.text.includes(token));
    const r2 = await other.post(`/jobs/${job}/apply`, { ...data, email: 'different@example.com', _csrf: csrf });
    assert.match(r2.text, /already exists/);
    assert.equal(ctx.db.get('SELECT COUNT(*) n FROM applications WHERE job_id = ?', job).n, 1);
    assert.ok(ctx.db.get("SELECT 1 FROM outbox WHERE to_addr = ? AND body LIKE ?", data.email, `%${token}%`));
    // Same person can apply to a different job.
    await apply(ctx, client(ctx.url), addJob(ctx.db), data);
  });

  test('double-clicking Pay Now creates a single gateway order', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const csrf = await c.csrf(`/a/${token}`);
    await Promise.all(Array.from({ length: 5 }, () => c.post(`/a/${token}/pay`, { accept: '1', _csrf: csrf })));
    assert.equal(ctx.db.get('SELECT COUNT(*) n FROM payment_orders WHERE application_id = ?', appRow(ctx, token).id).n, 1);
  });

  test('a failed attempt can be retried on the same order; then success', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    await emu().simulatePayment({ orderId: order.gateway_order_id, outcome: 'failure', webhook: 'sync' });
    assert.equal(appRow(ctx, token).payment_status, 'FAILED');
    assert.match((await c.get(`/a/${token}`)).text, /last payment attempt failed/);
    const again = await payNow(ctx, c, token);
    assert.equal(again.order.id, order.id, 'same order reused');
    await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'sync' });
    assert.equal(appRow(ctx, token).payment_status, 'SUCCESS');
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM payments WHERE application_id = ? AND status = 'FAILED'", appRow(ctx, token).id).n, 1);
  });

  test('a second captured payment for an already-paid application is auto-refunded', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'sync' });
    const a = appRow(ctx, token);
    // Simulate a second order having been paid (e.g. from an old tab before the first order existed).
    const g2 = await ctx.gateway.createOrder({ amount: a.fee_paise, currency: 'INR', receipt: `dup-${a.id}`, notes: {} });
    ctx.db.run("INSERT INTO payment_orders(application_id, gateway, gateway_order_id, receipt, amount_paise, currency, status, created_at, expires_at) VALUES (?,?,?,?,?,?,'expired',?,?)",
      a.id, 'razorpay', g2.id, `dup-${a.id}`, a.fee_paise, 'INR', new Date().toISOString(), '');
    await emu().simulatePayment({ orderId: g2.id, webhook: 'sync' });
    const dup = ctx.db.get('SELECT * FROM payments WHERE application_id = ? AND is_duplicate = 1', a.id);
    assert.ok(dup); assert.equal(dup.status, 'REFUND_INITIATED');
    const rf = ctx.db.get('SELECT * FROM refunds WHERE payment_id = ?', dup.id);
    assert.equal(rf.amount_paise, a.fee_paise); assert.equal(rf.initiated_by, 'system:auto-refund');
    assert.equal(appRow(ctx, token).payment_status, 'SUCCESS', 'original payment unaffected');
  });
});

describe('deadlines & expiry', () => {
  test('pending application expires after the payment deadline; Pay Now refused', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    await payNow(ctx, c, token);
    ctx.db.run("UPDATE applications SET fee_payment_deadline = '2001-01-01T00:00:00.000Z' WHERE token = ?", token);
    const n = await ctx.payments.expireOverdue();
    assert.ok(n >= 1);
    assert.equal(appRow(ctx, token).payment_status, 'EXPIRED');
    assert.equal(ctx.db.get("SELECT status FROM payment_orders WHERE application_id = ?", appRow(ctx, token).id).status, 'expired');
    const r = await c.post(`/a/${token}/pay`, { accept: '1', _csrf: await c.csrf(`/a/${token}`) });
    assert.equal(r.location, `/a/${token}`);
    assert.match((await c.get(`/a/${token}`)).text, /Payment Expired/);
  });

  test('payment made before the deadline but confirmed after expiry sweep is honoured', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'none' });
    ctx.db.run("UPDATE applications SET fee_payment_deadline = ? WHERE token = ?", new Date(Date.now() + 1000).toISOString(), token);
    await new Promise((r) => setTimeout(r, 1100));
    await ctx.payments.expireOverdue(); // sweep re-checks the gateway first
    assert.equal(appRow(ctx, token).payment_status, 'SUCCESS');
  });
});

describe('fee changes', () => {
  test('changing a job fee affects only new applications', async () => {
    const job = addJob(ctx.db, { fee: 10000 });
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const admin = await adminLogin(ctx);
    const csrf = await admin.csrf(`/admin/jobs/${job}/edit`);
    const j = ctx.db.get('SELECT * FROM jobs WHERE id = ?', job);
    const r = await admin.post(`/admin/jobs/${job}`, { _csrf: csrf, title: j.title, organization: j.organization, location: j.location, description: j.description, status: 'published',
      is_paid: '1', fee: '350', payment_deadline: '2030-01-01T10:00', refund_policy: 'New policy: non-refundable except cancellation.', payment_instructions: '' });
    assert.equal(r.status, 303);
    assert.equal(ctx.db.get('SELECT fee_paise FROM jobs WHERE id = ?', job).fee_paise, 35000);
    assert.equal(appRow(ctx, token).fee_paise, 10000, 'existing application keeps original fee');
    assert.match(appRow(ctx, token).fee_refund_policy, /Refundable within 7 days/);
    const { order } = await payNow(ctx, c, token);
    assert.equal(order.amount_paise, 10000);
    const n = await apply(ctx, client(ctx.url), job);
    assert.equal(appRow(ctx, n.token).fee_paise, 35000);
    assert.ok(ctx.db.get("SELECT 1 FROM job_fee_history WHERE job_id = ? AND fee_paise = 35000", job));
    assert.ok(ctx.db.get("SELECT 1 FROM audit_logs WHERE action = 'JOB_FEE_CHANGED' AND entity_id = ?", String(job)));
  });

  test('switching a job between free and paid', async () => {
    const admin = await adminLogin(ctx);
    const csrf = await admin.csrf('/admin/jobs/new');
    const base = { _csrf: csrf, title: 'Switch Job', organization: 'Org', location: 'X', description: 'd', status: 'published' };
    await admin.post('/admin/jobs', { ...base, is_paid: '0' });
    const job = ctx.db.get("SELECT * FROM jobs WHERE title = 'Switch Job'");
    assert.equal(job.is_paid, 0); assert.equal(job.fee_paise, 0);
    const bad = await admin.post(`/admin/jobs/${job.id}`, { ...base, is_paid: '1', fee: '100' });
    assert.match(bad.text, /Payment deadline is required/); assert.match(bad.text, /refund policy/);
    await admin.post(`/admin/jobs/${job.id}`, { ...base, is_paid: '1', fee: '100', payment_deadline: '2030-01-01T10:00', refund_policy: 'Refunds only if the job is cancelled by the employer.' });
    assert.equal(ctx.db.get('SELECT fee_paise FROM jobs WHERE id = ?', job.id).fee_paise, 10000);
  });

  test('government-authorisation claims are rejected without a formal reference', async () => {
    const admin = await adminLogin(ctx);
    const csrf = await admin.csrf('/admin/jobs/new');
    const r = await admin.post('/admin/jobs', { _csrf: csrf, title: 'Clerk – Government Approved Recruitment', organization: 'X', status: 'published', is_paid: '0' });
    assert.match(r.text, /claim government approval/);
    const r2 = await admin.post('/admin/jobs', { _csrf: csrf, title: 'Clerk – Government Approved Recruitment', organization: 'X', status: 'published', is_paid: '0', gov_authorization_ref: 'Order 12/2026 dated 1 Jan 2026, Dept of Labour' });
    assert.match(r2.text, /Confirm that you hold/);
    const r3 = await admin.post('/admin/jobs', { _csrf: csrf, title: 'Clerk – Government Approved Recruitment', organization: 'X', status: 'published', is_paid: '0', gov_authorization_ref: 'Order 12/2026 dated 1 Jan 2026, Dept of Labour', gov_confirm: '1' });
    assert.equal(r3.status, 303);
  });
});

describe('refunds', () => {
  async function paidApp() {
    const job = addJob(ctx.db, { fee: 20000 });
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'sync' });
    const a = appRow(ctx, token);
    return { a, c, token, p: ctx.db.get('SELECT * FROM payments WHERE application_id = ?', a.id) };
  }

  test('admin initiates refund → Refund Initiated → gateway webhook → Refund Completed', async () => {
    const { p, token, c } = await paidApp();
    const admin = await adminLogin(ctx);
    const csrf = await admin.csrf(`/admin/payments/${p.id}`);
    const tooMuch = await admin.post(`/admin/payments/${p.id}/refund`, { _csrf: csrf, amount: '500', reason: 'test' });
    assert.match(decodeURIComponent(tooMuch.location), /refundable balance/);
    const r = await admin.post(`/admin/payments/${p.id}/refund`, { _csrf: csrf, amount: '200', reason: 'Job cancelled by employer' });
    assert.match(r.location, /msg=/);
    assert.equal(appRow(ctx, token).payment_status, 'REFUND_INITIATED');
    const rf = ctx.db.get('SELECT * FROM refunds WHERE payment_id = ?', p.id);
    assert.equal(rf.status, 'REFUND_INITIATED'); assert.match(rf.gateway_refund_id, /^rfnd_/);
    const second = await admin.post(`/admin/payments/${p.id}/refund`, { _csrf: csrf, amount: '1', reason: 'again' });
    assert.match(decodeURIComponent(second.location), /already in progress/);
    await emu().settleRefund(rf.gateway_refund_id, 'processed');
    assert.equal(ctx.db.get('SELECT status FROM refunds WHERE id = ?', rf.id).status, 'REFUND_COMPLETED');
    assert.equal(appRow(ctx, token).payment_status, 'REFUND_COMPLETED');
    assert.match((await c.get(`/a/${token}`)).text, /Refund Completed/);
    assert.match((await admin.get('/admin/refunds')).text, /Refund Completed/);
  });

  test('refund failure at the gateway → Refund Failed; can retry; status sync button works', async () => {
    const { p, token } = await paidApp();
    const admin = await adminLogin(ctx);
    const csrf = await admin.csrf(`/admin/payments/${p.id}`);
    await admin.post(`/admin/payments/${p.id}/refund`, { _csrf: csrf, amount: '50', reason: 'Partial goodwill refund' });
    let rf = ctx.db.get('SELECT * FROM refunds WHERE payment_id = ? ORDER BY id DESC', p.id);
    // Gateway marks it failed but the webhook is lost; admin clicks "Check status".
    const er = emu().refunds.get(rf.gateway_refund_id); er.status = 'failed';
    await admin.post(`/admin/refunds/${rf.id}/sync`, { _csrf: csrf });
    assert.equal(ctx.db.get('SELECT status FROM refunds WHERE id = ?', rf.id).status, 'REFUND_FAILED');
    assert.equal(appRow(ctx, token).payment_status, 'REFUND_FAILED');
    await admin.post(`/admin/payments/${p.id}/refund`, { _csrf: csrf, amount: '50', reason: 'Retry partial refund' });
    rf = ctx.db.get('SELECT * FROM refunds WHERE payment_id = ? ORDER BY id DESC', p.id);
    await emu().settleRefund(rf.gateway_refund_id, 'processed');
    assert.equal(appRow(ctx, token).payment_status, 'REFUND_COMPLETED');
    assert.equal(ctx.payments.refundSummary(p.id).refundable, 15000);
  });

  test('cannot refund failed payments', async () => {
    const job = addJob(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    const { order } = await payNow(ctx, c, token);
    await emu().simulatePayment({ orderId: order.gateway_order_id, outcome: 'failure', webhook: 'sync' });
    const p = ctx.db.get('SELECT * FROM payments WHERE application_id = ?', appRow(ctx, token).id);
    await assert.rejects(ctx.payments.initiateRefund({ paymentId: p.id, reason: 'x y z', actor: 't' }), /Only successful/);
  });
});

describe('admin dashboard & security', () => {
  test('admin pages and payment APIs require login; CSRF enforced', async () => {
    const anon = client(ctx.url);
    for (const p of ['/admin/payments', '/admin/payments/export.csv', '/admin/payments/export.xlsx', '/admin/refunds', '/admin/audit', '/admin/payments/1/receipt.pdf'])
      assert.equal((await anon.get(p)).status, 303, p);
    assert.equal((await anon.post('/admin/payments/1/refund', { amount: '1', reason: 'x' })).status, 303);
    const admin = await adminLogin(ctx);
    const r = await admin.post('/admin/payments/1/refund', { amount: '1', reason: 'x', _csrf: 'wrong' });
    assert.equal(r.status, 403);
    const badLogin = client(ctx.url);
    const lc = await badLogin.csrf('/admin/login');
    assert.equal((await badLogin.post('/admin/login', { email: 'admin@test.local', password: 'nope', _csrf: lc })).status, 401);
  });

  test('dashboard stats, job-wise revenue, search, filters and exports', async () => {
    const job = addJob(ctx.db, { title: 'Export Job ZQX', fee: 12300 });
    const c = client(ctx.url); const { token } = await apply(ctx, c, job, candidate({ full_name: '=HYPERLINK("http://evil")' }));
    const { order } = await payNow(ctx, c, token);
    await emu().simulatePayment({ orderId: order.gateway_order_id, webhook: 'sync' });
    const a = appRow(ctx, token); const p = ctx.db.get('SELECT * FROM payments WHERE application_id = ?', a.id);
    const admin = await adminLogin(ctx);
    const dash = await admin.get('/admin/payments');
    for (const t of ['Total collections', "Today's collections", 'This month', 'Successful payments', 'Pending payments', 'Failed payments', 'Refunds', 'Job-wise revenue', 'Export Job ZQX'])
      assert.ok(dash.text.includes(t), t);
    const byTxn = await admin.get(`/admin/payments?txn=${p.gateway_payment_id}`);
    assert.match(byTxn.text, /1 transaction\(s\) match/);
    const byApp = await admin.get(`/admin/payments?app=${a.application_no}`);
    assert.match(byApp.text, /1 transaction\(s\) match/);
    const byName = await admin.get(`/admin/payments?name=HYPERLINK`);
    assert.match(byName.text, /1 transaction\(s\) match/);
    const byJob = await admin.get(`/admin/payments?job=${job}&status=SUCCESS`);
    assert.match(byJob.text, /1 transaction\(s\) match/);
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    assert.match((await admin.get(`/admin/payments?job=${job}&from=${today}&to=${today}`)).text, /1 transaction\(s\) match/);
    assert.match((await admin.get(`/admin/payments?job=${job}&from=2001-01-01&to=2001-01-02`)).text, /0 transaction\(s\) match/);
    const csv = await admin.get(`/admin/payments/export.csv?job=${job}`);
    assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.ok(csv.text.includes(p.gateway_payment_id)); assert.ok(csv.text.includes(`"'=HYPERLINK(""http://evil"")"`), 'formula neutralised');
    const xlsx = await admin.get(`/admin/payments/export.xlsx?job=${job}`);
    assert.equal(xlsx.status, 200); assert.equal(xlsx.buf.slice(0, 2).toString(), 'PK');
    const ExcelJS = require('exceljs'); const wb = new ExcelJS.Workbook(); await wb.xlsx.load(xlsx.buf);
    const ws = wb.getWorksheet('Transactions');
    assert.equal(ws.getRow(2).getCell(2).value, p.gateway_payment_id); assert.equal(ws.getRow(2).getCell(10).value, 123);
    assert.ok(wb.getWorksheet('Job-wise revenue'));
    const rc = await admin.get(`/admin/payments/${p.id}/receipt.pdf`);
    assert.equal(rc.status, 200); assert.equal(rc.buf.slice(0, 4).toString(), '%PDF');
  });

  test('audit log is append-only and records payment events', () => {
    assert.ok(ctx.db.get("SELECT COUNT(*) n FROM audit_logs WHERE action IN ('ORDER_CREATED','PAYMENT_SUCCESSFUL','PAYMENT_FAILED','REFUND_INITIATED')").n > 5);
    assert.throws(() => ctx.db.run('UPDATE audit_logs SET action = ? WHERE id = 1', 'x'), /append-only/);
    assert.throws(() => ctx.db.run('DELETE FROM audit_logs'), /append-only/);
  });

  test('candidate links are capability tokens; tracking needs ID + email + mobile', async () => {
    assert.equal((await client(ctx.url).get('/a/1')).status, 404);
    assert.equal((await client(ctx.url).get('/a/' + 'x'.repeat(32))).status, 404);
    const a = ctx.db.get("SELECT * FROM applications WHERE application_no IS NOT NULL LIMIT 1");
    const c = client(ctx.url); const csrf = await c.csrf('/track');
    assert.equal((await c.post('/track', { _csrf: csrf, application_no: a.application_no, email: a.email, phone: '9999999990' })).status, 404);
    const ok = await c.post('/track', { _csrf: csrf, application_no: a.application_no, email: a.email, phone: a.phone });
    assert.equal(ok.location, `/a/${a.token}`);
  });

  test('security headers and disclosures are present', async () => {
    const r = await client(ctx.url).get('/');
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.match(r.text, /privately operated recruitment platform/);
    assert.match(r.text, /SANDBOX MODE/);
    const contact = await client(ctx.url).get('/contact');
    assert.match(contact.text, /Grievance process/);
    const c = client(ctx.url); const csrf = await c.csrf('/contact');
    const g = await c.post('/contact', { _csrf: csrf, name: 'A', email: 'a@example.com', category: 'Refund request', message: 'help' });
    assert.match(g.text, /ticket number is GRV-/);
  });
});

describe('configuration guards', () => {
  const { build } = require('../src/config');
  test('live mode is refused without live keys, HTTPS and explicit enable flag', () => {
    assert.throws(() => build({ skipDotEnv: true, PAYMENT_MODE: 'live', GATEWAY: 'emulator' }), /Live payments blocked/);
    assert.throws(() => build({ skipDotEnv: true, PAYMENT_MODE: 'live', GATEWAY: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_x', BASE_URL: 'https://x.in' }), /live key/);
    assert.throws(() => build({ skipDotEnv: true, PAYMENT_MODE: 'live', GATEWAY: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_x', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w', BASE_URL: 'https://x.in' }), /ENABLE_LIVE_PAYMENTS/);
    assert.ok(build({ skipDotEnv: true, PAYMENT_MODE: 'live', GATEWAY: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_x', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w', BASE_URL: 'https://x.in', ENABLE_LIVE_PAYMENTS: 'I_UNDERSTAND_REAL_MONEY' }));
  });
  test('sandbox mode refuses live keys', () => {
    assert.throws(() => build({ skipDotEnv: true, PAYMENT_MODE: 'sandbox', GATEWAY: 'razorpay', RAZORPAY_KEY_ID: 'rzp_live_x' }), /TEST key/);
  });
});
