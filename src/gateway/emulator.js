'use strict';
// LOCAL SANDBOX EMULATOR — development and automated testing only. Never mounted in live mode.
//
// It reproduces the parts of Razorpay's protocol this site uses (Orders, Payments, Refunds REST API with
// Basic auth, the checkout redirect with an HMAC-signed handler response, and HMAC-signed webhooks with
// X-Razorpay-Event-Id), so the whole payment workflow can be exercised end to end without a gateway account.
// It is a stand-in for Razorpay *Test Mode*: before going live, repeat the tests against real
// Razorpay test keys (GATEWAY=razorpay, rzp_test_...). See README.
//
// It never receives real card/bank data: the "checkout" only offers buttons for the method and outcome.
const crypto = require('crypto');
const express = require('express');
const { hmacHex } = require('./razorpay');
const { h } = require('../util');

const UPI_APPS = { google_pay: 'Google Pay', phonepe: 'PhonePe', paytm: 'Paytm', bhim: 'BHIM / any UPI app', upi_qr: 'UPI QR Code', upi_id: 'UPI ID (collect)' };
const BANKS = { SBIN: 'State Bank of India', HDFC: 'HDFC Bank', ICIC: 'ICICI Bank', UTIB: 'Axis Bank', KKBK: 'Kotak Mahindra Bank' };
const WALLETS = { paytm: 'Paytm Wallet', phonepe: 'PhonePe Wallet', mobikwik: 'MobiKwik', amazonpay: 'Amazon Pay', freecharge: 'Freecharge' };
const CARDS = { debit_visa: ['debit', 'Visa'], debit_rupay: ['debit', 'RuPay'], credit_mastercard: ['credit', 'MasterCard'], credit_visa: ['credit', 'Visa'] };

function createEmulator({ keyId, keySecret, webhookSecret, webhookUrl, refundAutoSettleMs = 3000, log = () => {} }) {
  const orders = new Map(); const payments = new Map(); const refunds = new Map();
  const id = (p) => `${p}_${crypto.randomBytes(7).toString('hex')}`;
  const unix = () => Math.floor(Date.now() / 1000);
  const router = express.Router();
  const json = express.json({ limit: '50kb' });
  const form = express.urlencoded({ extended: false, limit: '20kb' });

  const deliveries = []; // record of webhook deliveries (for tests / debugging)
  async function sendWebhook(event, entities) {
    const body = JSON.stringify({
      entity: 'event', account_id: 'acc_emulator', event, contains: Object.keys(entities),
      payload: Object.fromEntries(Object.entries(entities).map(([k, v]) => [k, { entity: v }])), created_at: unix(),
    });
    const eventId = id('evt');
    const sig = hmacHex(webhookSecret, body);
    try {
      const r = await fetch(webhookUrl, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sig, 'X-Razorpay-Event-Id': eventId } });
      deliveries.push({ event, eventId, status: r.status });
    } catch (e) { deliveries.push({ event, eventId, error: e.message }); log('emulator webhook failed', e.message); }
    return { eventId, body, sig };
  }

  function requireAuth(req, res, next) {
    const want = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    if (req.get('authorization') !== want) return res.status(401).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'The api key provided is invalid' } });
    next();
  }
  const notFound = (res, what) => res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: `The id provided does not exist (${what})` } });

  // ---------------- REST API ----------------
  router.post('/v1/orders', requireAuth, json, (req, res) => {
    const { amount, currency = 'INR', receipt, notes = {} } = req.body || {};
    if (!Number.isInteger(amount) || amount < 100) return res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Order amount less than minimum amount allowed' } });
    if (receipt && [...orders.values()].some((o) => o.receipt === receipt))
      return res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'receipt already exists' } });
    const o = { id: id('order'), entity: 'order', amount, amount_paid: 0, amount_due: amount, currency, receipt, status: 'created', attempts: 0, notes, created_at: unix() };
    orders.set(o.id, o); res.json(o);
  });
  router.get('/v1/orders/:id', requireAuth, (req, res) => { const o = orders.get(req.params.id); o ? res.json(o) : notFound(res, 'order'); });
  router.get('/v1/orders/:id/payments', requireAuth, (req, res) => {
    if (!orders.has(req.params.id)) return notFound(res, 'order');
    const items = [...payments.values()].filter((p) => p.order_id === req.params.id);
    res.json({ entity: 'collection', count: items.length, items });
  });
  router.get('/v1/payments/:id', requireAuth, (req, res) => { const p = payments.get(req.params.id); p ? res.json(p) : notFound(res, 'payment'); });
  router.post('/v1/payments/:id/capture', requireAuth, json, (req, res) => {
    const p = payments.get(req.params.id); if (!p) return notFound(res, 'payment');
    if (p.status !== 'authorized') return res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'This payment has already been captured' } });
    if (req.body?.amount !== p.amount) return res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Capture amount must be equal to the amount authorized' } });
    p.status = 'captured'; p.captured = true; markOrderPaid(p); res.json(p);
  });
  router.post('/v1/payments/:id/refund', requireAuth, json, (req, res) => {
    const p = payments.get(req.params.id); if (!p) return notFound(res, 'payment');
    const amount = req.body?.amount ?? p.amount - p.amount_refunded;
    if (p.status !== 'captured' && p.status !== 'refunded') return res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Payment is not captured' } });
    if (!Number.isInteger(amount) || amount <= 0 || amount > p.amount - p.amount_refunded)
      return res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'The refund amount provided is greater than amount captured' } });
    const r = { id: id('rfnd'), entity: 'refund', amount, currency: p.currency, payment_id: p.id, notes: req.body?.notes || {}, receipt: req.body?.receipt || null, status: 'pending', speed_requested: 'normal', created_at: unix() };
    refunds.set(r.id, r);
    p.amount_refunded += amount; p.refund_status = p.amount_refunded === p.amount ? 'full' : 'partial';
    if (p.amount_refunded === p.amount) p.status = 'refunded';
    sendWebhook('refund.created', { refund: r, payment: p });
    if (refundAutoSettleMs > 0) setTimeout(() => settleRefund(r.id, 'processed'), refundAutoSettleMs).unref();
    res.json(r);
  });
  router.get('/v1/payments/:id/refunds', requireAuth, (req, res) => {
    const items = [...refunds.values()].filter((r) => r.payment_id === req.params.id);
    res.json({ entity: 'collection', count: items.length, items });
  });
  router.get('/v1/refunds/:id', requireAuth, (req, res) => { const r = refunds.get(req.params.id); r ? res.json(r) : notFound(res, 'refund'); });

  function markOrderPaid(p) {
    const o = orders.get(p.order_id);
    o.amount_paid = o.amount; o.amount_due = 0; o.status = 'paid';
  }

  async function settleRefund(rid, outcome) {
    const r = refunds.get(rid); if (!r || r.status !== 'pending') return r;
    r.status = outcome === 'failed' ? 'failed' : 'processed';
    const p = payments.get(r.payment_id);
    if (r.status === 'failed') { p.amount_refunded -= r.amount; p.refund_status = p.amount_refunded ? 'partial' : null; if (p.status === 'refunded') p.status = 'captured'; }
    await sendWebhook(r.status === 'failed' ? 'refund.failed' : 'refund.processed', { refund: r, payment: p });
    return r;
  }

  // Simulate a payment attempt on an order (what the customer does inside the gateway's checkout).
  async function simulatePayment({ orderId, outcome = 'success', method = 'upi', option, webhook = 'sync', autoCapture = true }) {
    const o = orders.get(orderId);
    if (!o) throw new Error('unknown order');
    if (o.status === 'paid') throw new Error('Order already paid');
    o.attempts++; if (o.status === 'created') o.status = 'attempted';
    const p = {
      id: id('pay'), entity: 'payment', amount: o.amount, currency: o.currency, status: 'created', order_id: o.id,
      method, amount_refunded: 0, refund_status: null, captured: false, description: 'Registration fee',
      bank: null, wallet: null, vpa: null, card: null, email: 'candidate@example.com', contact: '+919999999999',
      error_code: null, error_description: null, error_reason: null, created_at: unix(), notes: o.notes,
    };
    if (method === 'upi') { p.vpa = option === 'upi_id' ? 'candidate@okaxis' : 'success@razorpay'; p.upi = { flow: option === 'upi_qr' ? 'qr' : option === 'upi_id' ? 'collect' : 'intent', app: option || 'bhim' }; }
    if (method === 'netbanking') p.bank = option || 'SBIN';
    if (method === 'wallet') p.wallet = option || 'paytm';
    if (method === 'card') { const [type, network] = CARDS[option] || CARDS.debit_visa; p.card = { id: id('card'), last4: '1111', network, type, issuer: 'TEST' }; }
    payments.set(p.id, p);
    if (outcome === 'success') {
      p.status = 'authorized';
      if (autoCapture) { p.status = 'captured'; p.captured = true; markOrderPaid(p); }
    } else {
      p.status = 'failed'; p.error_code = 'BAD_REQUEST_ERROR'; p.error_reason = 'payment_failed';
      p.error_description = outcome === 'cancel' ? 'Payment was cancelled by the customer' : 'Payment failed at the bank (sandbox simulated failure)';
    }
    const fire = async () => {
      if (p.status === 'captured') { await sendWebhook('payment.captured', { payment: p }); await sendWebhook('order.paid', { order: o, payment: p }); }
      else if (p.status === 'authorized') await sendWebhook('payment.authorized', { payment: p });
      else await sendWebhook('payment.failed', { payment: p });
    };
    if (webhook === 'sync') await fire();
    else if (webhook === 'async') setTimeout(fire, 500).unref();
    const signature = hmacHex(keySecret, `${o.id}|${p.id}`);
    return { payment: p, order: o, signature };
  }

  // ---------------- Hosted checkout page (stand-in for Razorpay Checkout) ----------------
  router.get('/checkout', (req, res) => {
    const o = orders.get(String(req.query.order_id));
    if (!o || req.query.key !== keyId) return res.status(400).send('Invalid checkout request');
    const cb = String(req.query.callback_url || '');
    const name = String(req.query.name || 'Merchant');
    const opt = (obj) => Object.entries(obj).map(([k, v]) => `<option value="${h(k)}">${h(v)}</option>`).join('');
    res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sandbox Checkout</title><link rel="stylesheet" href="/static/style.css"></head><body class="gw">
<div class="gw-card">
  <div class="sandbox-strip">SANDBOX GATEWAY EMULATOR — no real money moves. Do not enter real card or bank details anywhere.</div>
  <h2>${h(name)}</h2>
  <p class="gw-amount">Pay ₹${(o.amount / 100).toFixed(2)}</p>
  <p class="muted">Order ${h(o.id)} · ${o.status === 'paid' ? '<b>Already paid</b>' : 'Awaiting payment'}</p>
  <form method="post" action="/sandbox-gateway/checkout/complete">
    <input type="hidden" name="order_id" value="${h(o.id)}"><input type="hidden" name="callback_url" value="${h(cb)}">
    <fieldset><legend>Choose a payment method</legend>
      <label class="gw-m"><input type="radio" name="method" value="upi" checked> UPI <select name="upi_option">${opt(UPI_APPS)}</select></label>
      <label class="gw-m"><input type="radio" name="method" value="card"> Debit / Credit card <select name="card_option">${opt({ debit_visa: 'Debit · Visa (test)', debit_rupay: 'Debit · RuPay (test)', credit_mastercard: 'Credit · MasterCard (test)', credit_visa: 'Credit · Visa (test)' })}</select></label>
      <label class="gw-m"><input type="radio" name="method" value="netbanking"> Net Banking <select name="nb_option">${opt(BANKS)}</select></label>
      <label class="gw-m"><input type="radio" name="method" value="wallet"> Wallet <select name="wallet_option">${opt(WALLETS)}</select></label>
    </fieldset>
    <fieldset><legend>Simulated outcome</legend>
      <label><input type="radio" name="outcome" value="success" checked> Success</label>
      <label><input type="radio" name="outcome" value="failure"> Bank failure</label>
      <label><input type="radio" name="outcome" value="cancel"> Customer cancels</label>
    </fieldset>
    <fieldset><legend>Webhook delivery</legend>
      <label><input type="radio" name="webhook" value="sync" checked> Immediately</label>
      <label><input type="radio" name="webhook" value="async"> Delayed</label>
      <label><input type="radio" name="webhook" value="none"> Lost (tests reconciliation)</label>
    </fieldset>
    <button class="btn primary" ${o.status === 'paid' ? 'disabled' : ''}>Pay ₹${(o.amount / 100).toFixed(2)}</button>
  </form>
</div></body></html>`);
  });

  router.post('/checkout/complete', form, async (req, res) => {
    const b = req.body || {};
    const optionFor = { upi: b.upi_option, card: b.card_option, netbanking: b.nb_option, wallet: b.wallet_option };
    let result;
    try {
      result = await simulatePayment({ orderId: b.order_id, outcome: b.outcome, method: b.method, option: optionFor[b.method], webhook: b.webhook });
    } catch (e) { return res.status(400).send(h(e.message)); }
    const { payment, order, signature } = result;
    const fields = payment.status === 'failed'
      ? { 'error[code]': payment.error_code, 'error[description]': payment.error_description, 'error[reason]': payment.error_reason,
        'error[metadata]': JSON.stringify({ payment_id: payment.id, order_id: order.id }) }
      : { razorpay_payment_id: payment.id, razorpay_order_id: order.id, razorpay_signature: signature };
    // Only redirect to callback URLs on this site.
    let cb = '/';
    try { const u = new URL(b.callback_url, webhookUrl); if (u.origin === new URL(webhookUrl).origin) cb = u.pathname + u.search; } catch {}
    const nonce = res.locals.nonce || '';
    res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Redirecting…</title><link rel="stylesheet" href="/static/style.css"></head><body class="gw"><div class="gw-card">
<p>${payment.status === 'failed' ? 'Payment failed.' : 'Payment processed by the sandbox gateway.'} Returning to the merchant…</p>
<form id="f" method="post" action="${h(cb)}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${h(k)}" value="${h(v)}">`).join('')}
<button class="btn primary">Continue</button></form>
<script nonce="${h(nonce)}">document.getElementById('f').submit()</script></div></body></html>`);
  });

  // ---------------- Test controls (emulator only) ----------------
  router.post('/_control/pay', json, async (req, res) => {
    try { res.json(await simulatePayment(req.body || {})); } catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/_control/refunds/:id/settle', json, async (req, res) => res.json(await settleRefund(req.params.id, req.body?.outcome)));

  return { router, simulatePayment, settleRefund, sendWebhook, orders, payments, refunds, deliveries };
}

module.exports = { createEmulator };
