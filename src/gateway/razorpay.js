'use strict';
// Razorpay REST client (https://razorpay.com/docs/api/). The same client talks to the real
// Razorpay API (test or live keys) or to the local sandbox emulator, which speaks the same protocol.
const crypto = require('crypto');

class GatewayError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

function hmacHex(secret, data) { return crypto.createHmac('sha256', secret).update(data).digest('hex'); }
function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/i.test(a)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function createRazorpay({ keyId, keySecret, webhookSecret, apiBase, timeoutMs = 15000 }) {
  const auth = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');

  async function call(method, path, body) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(apiBase + path, {
        method, signal: ctrl.signal,
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new GatewayError(`Gateway unreachable: ${e.message}`, 0);
    } finally { clearTimeout(t); }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (!res.ok) throw new GatewayError(json?.error?.description || `Gateway HTTP ${res.status}`, res.status, json);
    return json;
  }

  return {
    name: 'razorpay',
    keyId,
    createOrder: ({ amount, currency, receipt, notes }) =>
      call('POST', '/v1/orders', { amount, currency, receipt, notes, partial_payment: false }),
    fetchOrder: (id) => call('GET', `/v1/orders/${encodeURIComponent(id)}`),
    fetchOrderPayments: (id) => call('GET', `/v1/orders/${encodeURIComponent(id)}/payments`),
    fetchPayment: (id) => call('GET', `/v1/payments/${encodeURIComponent(id)}`),
    capturePayment: (id, amount, currency) => call('POST', `/v1/payments/${encodeURIComponent(id)}/capture`, { amount, currency }),
    refundPayment: (id, { amount, notes, receipt }) =>
      call('POST', `/v1/payments/${encodeURIComponent(id)}/refund`, { amount, speed: 'normal', notes, receipt }),
    fetchRefund: (id) => call('GET', `/v1/refunds/${encodeURIComponent(id)}`),
    fetchPaymentRefunds: (id) => call('GET', `/v1/payments/${encodeURIComponent(id)}/refunds`),

    // Checkout handler signature: HMAC_SHA256(order_id + "|" + payment_id, key_secret)
    verifyCheckoutSignature({ orderId, paymentId, signature }) {
      if (!orderId || !paymentId || !signature) return false;
      return safeHexEqual(hmacHex(keySecret, `${orderId}|${paymentId}`), signature);
    },
    // Webhook signature: HMAC_SHA256(raw request body, webhook_secret) in X-Razorpay-Signature
    verifyWebhookSignature(rawBody, signature) {
      if (!Buffer.isBuffer(rawBody) || !signature) return false;
      return safeHexEqual(hmacHex(webhookSecret, rawBody), signature);
    },
  };
}

module.exports = { createRazorpay, GatewayError, hmacHex };
