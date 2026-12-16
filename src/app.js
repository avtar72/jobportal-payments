'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const configLib = require('./config');
const dbLib = require('./db');
const { createRazorpay } = require('./gateway/razorpay');
const { createEmulator } = require('./gateway/emulator');
const { createPaymentService } = require('./services/payments');
const { createNotifier } = require('./services/notify');
const { safeEqual, randomToken, h, rateLimiter } = require('./util');

function parseCookies(req) {
  if (req._cookies) return req._cookies;
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    const k = part.slice(0, i).trim(); const v = part.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return (req._cookies = out);
}

function createApp(options = {}) {
  const cfg = options.cfg || configLib.build();
  const db = options.db || dbLib.open(cfg.dbFile);
  const log = options.log || console;
  const gateway = createRazorpay(cfg.razorpay);
  const notify = createNotifier({ db, cfg, log });
  const payments = createPaymentService({ db, gateway, cfg, notify, log });

  const app = express();
  app.disable('x-powered-by');
  if (cfg.trustProxy) app.set('trust proxy', 1);

  // Security headers + per-request CSP nonce.
  app.use((req, res, next) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.locals.nonce = nonce;
    res.set({
      'Content-Security-Policy': [
        "default-src 'self'", `script-src 'self' 'nonce-${nonce}' https://checkout.razorpay.com`,
        "frame-src https://api.razorpay.com https://checkout.razorpay.com", "connect-src 'self' https://lumberjack.razorpay.com https://api.razorpay.com",
        "img-src 'self' data: https:", "style-src 'self' 'unsafe-inline'", "form-action 'self' https://api.razorpay.com",
        "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'",
      ].join('; '),
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(self "https://checkout.razorpay.com")',
    });
    if (cfg.baseUrl.startsWith('https://')) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  // CSRF: double-submit token (cookie + hidden field), compared in constant time.
  app.use((req, res, next) => {
    let t = parseCookies(req).csrf;
    if (!t || t.length < 20) {
      t = randomToken(24);
      res.cookie('csrf', t, { httpOnly: true, sameSite: 'lax', secure: cfg.cookieSecure, path: '/' });
    }
    res.locals.csrfToken = t;
    next();
  });
  const csrf = (req, res, next) => {
    const c = parseCookies(req).csrf;
    if (!c || !req.body || !safeEqual(c, String(req.body._csrf || ''))) return res.status(403).send('Security check failed (CSRF). Please go back, reload the page and try again.');
    next();
  };

  // Liveness/readiness probe for load balancers and uptime monitors. Reveals nothing sensitive.
  app.get('/healthz', (req, res) => {
    try { db.get('SELECT 1'); res.set('Cache-Control', 'no-store').json({ ok: true, mode: cfg.paymentMode }); }
    catch { res.status(503).json({ ok: false }); }
  });

  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));

  // Webhooks need the raw body for HMAC verification — registered before any body parser.
  app.post('/webhooks/razorpay', rateLimiter({ windowMs: 60000, max: 600 * cfg.rateLimitScale }), express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
    const r = await payments.handleWebhook(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), {
      signature: req.get('x-razorpay-signature'), eventId: req.get('x-razorpay-event-id'), ip: req.ip,
    });
    res.status(r.status).type('text/plain').send(r.body);
  });

  let emulator = null;
  if (cfg.gateway === 'emulator') {
    if (cfg.paymentMode === 'live') throw new Error('Emulator cannot run in live mode');
    emulator = createEmulator({
      keyId: cfg.razorpay.keyId, keySecret: cfg.razorpay.keySecret, webhookSecret: cfg.razorpay.webhookSecret,
      webhookUrl: `${cfg.baseUrl}/webhooks/razorpay`, refundAutoSettleMs: options.refundAutoSettleMs ?? 3000, log: log.error?.bind(log) || (() => {}),
    });
    app.use('/sandbox-gateway', emulator.router);
  }

  app.use('/admin', require('./routes/admin')({ db, cfg, payments, csrf, cookies: parseCookies }));
  app.use('/', require('./routes/public')({ db, cfg, payments, notify, csrf }));

  app.use((req, res) => res.status(404).type('html').send('<!doctype html><title>Not found</title><link rel="stylesheet" href="/static/style.css"><main class="wrap"><h1>Page not found</h1><p><a href="/">Home</a></p></main>'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const id = randomToken(6);
    log.error?.(`[${id}]`, err && err.stack ? err.stack : err);
    res.status(500).type('html').send(`<!doctype html><title>Error</title><link rel="stylesheet" href="/static/style.css"><main class="wrap"><h1>Something went wrong</h1><p>Reference ${h(id)}. No payment status was changed by this error.</p></main>`);
  });

  let timer = null;
  function startScheduler(ms = 60000) {
    timer = setInterval(() => payments.reconcile().catch((e) => log.error?.('reconcile', e.message)), ms);
    timer.unref();
  }
  const stop = () => { if (timer) clearInterval(timer); };
  return { app, db, cfg, payments, gateway, emulator, startScheduler, stop };
}

module.exports = { createApp };
