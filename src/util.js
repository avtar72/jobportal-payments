'use strict';
const crypto = require('crypto');

const now = () => new Date().toISOString();
const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function h(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));
}

// ---- Money (integer paise) ----
function rupeesToPaise(input) {
  const s = String(input ?? '').trim();
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(s)) return null;
  const [r, p = ''] = s.split('.');
  return Number(r) * 100 + Number((p + '00').slice(0, 2));
}
const fmtINR = (paise) => '₹' + (Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const paiseToRupeesStr = (paise) => (Number(paise || 0) / 100).toFixed(2);

// ---- Time (display + input in IST, storage in UTC) ----
const IST_OFFSET_MIN = 330;
function fmtIST(iso, withTime = true) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const opts = { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' };
  if (withTime) Object.assign(opts, { hour: '2-digit', minute: '2-digit', hour12: true });
  return d.toLocaleString('en-IN', opts) + (withTime ? ' IST' : '');
}
// "2026-12-31T23:59" (datetime-local, IST) -> ISO UTC
function istLocalToIso(s) {
  if (!s || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return null;
  const d = new Date(s + ':00+05:30');
  return isNaN(d) ? null : d.toISOString();
}
function isoToIstLocal(iso) {
  if (!iso) return '';
  const d = new Date(new Date(iso).getTime() + IST_OFFSET_MIN * 60000);
  return d.toISOString().slice(0, 16);
}
// Start of an IST calendar day ("YYYY-MM-DD") as ISO UTC
const istDayStartIso = (ymd) => new Date(ymd + 'T00:00:00+05:30').toISOString();
function istToday() { return isoToIstLocal(now()).slice(0, 10); }
function istMonthStart() { return istToday().slice(0, 8) + '01'; }
function addDays(ymd, n) { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

// ---- Passwords (scrypt) ----
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, keyHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const key = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(keyHex, 'hex');
  return want.length === key.length && crypto.timingSafeEqual(key, want);
}
function safeEqual(a, b) {
  const A = Buffer.from(String(a)); const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

// ---- Audit ----
function audit(db, { actor, action, entity, entityId, details, ip }) {
  db.run('INSERT INTO audit_logs(at, actor, action, entity, entity_id, details, ip) VALUES (?,?,?,?,?,?,?)',
    now(), actor || 'system', action, entity || null, entityId == null ? null : String(entityId),
    details ? JSON.stringify(details) : null, ip || null);
}

// ---- Simple in-memory fixed-window rate limiter ----
function rateLimiter({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (v.reset < t) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const k = key(req); const t = Date.now();
    let e = hits.get(k);
    if (!e || e.reset < t) { e = { n: 0, reset: t + windowMs }; hits.set(k, e); }
    if (++e.n > max) return res.status(429).send('Too many requests. Please wait a minute and try again.');
    next();
  };
}

// Prevent CSV/Excel formula injection from candidate-supplied text.
const neutralizeFormula = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? "'" + v : v);

const STATUS_LABELS = {
  NOT_REQUIRED: 'Free – No Payment Required',
  PENDING: 'Payment Pending',
  SUCCESS: 'Payment Successful',
  FAILED: 'Payment Failed',
  EXPIRED: 'Payment Expired',
  REFUND_INITIATED: 'Refund Initiated',
  REFUND_COMPLETED: 'Refund Completed',
  REFUND_FAILED: 'Refund Failed',
  REQUESTING: 'Refund Requesting',
};
const statusLabel = (s) => STATUS_LABELS[s] || s;

const METHOD_LABELS = { upi: 'UPI', card: 'Card', netbanking: 'Net Banking', wallet: 'Wallet', emi: 'EMI', paylater: 'Pay Later' };
function methodLabel(method, detail) {
  if (!method) return '';
  const base = METHOD_LABELS[method] || method;
  return detail ? `${base} (${detail})` : base;
}

module.exports = {
  now, randomToken, sha256, h, rupeesToPaise, fmtINR, paiseToRupeesStr, fmtIST, istLocalToIso, isoToIstLocal,
  istDayStartIso, istToday, istMonthStart, addDays, hashPassword, verifyPassword, safeEqual, audit, rateLimiter,
  neutralizeFormula, statusLabel, STATUS_LABELS, methodLabel,
};
