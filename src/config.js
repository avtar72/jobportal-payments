'use strict';
// Central configuration. All secrets come from the environment (.env), never from code or the DB.
const fs = require('fs');
const path = require('path');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

function build(overrides = {}) {
  if (!overrides.skipDotEnv) loadDotEnv(path.join(__dirname, '..', '.env'));
  const env = { ...process.env, ...overrides };
  const port = Number(env.PORT || 3000);
  const cfg = {
    env: env.NODE_ENV || 'development',
    port,
    baseUrl: (env.BASE_URL || `http://localhost:${port}`).replace(/\/$/, ''),
    dbFile: env.DB_FILE || path.join(__dirname, '..', 'data', 'app.db'),
    // "sandbox" or "live". Live payments are refused unless every safeguard below is satisfied.
    paymentMode: (env.PAYMENT_MODE || 'sandbox').toLowerCase(),
    // "emulator" = built-in local Razorpay-protocol simulator (no account needed, for development/CI)
    // "razorpay" = real Razorpay API (use rzp_test_ keys in sandbox, rzp_live_ keys in live)
    gateway: (env.GATEWAY || 'emulator').toLowerCase(),
    razorpay: {
      keyId: env.RAZORPAY_KEY_ID || 'rzp_test_emulator',
      keySecret: env.RAZORPAY_KEY_SECRET || 'emulator_key_secret_change_me',
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || 'emulator_webhook_secret_change_me',
      apiBase: env.RAZORPAY_API_BASE || 'https://api.razorpay.com',
      checkoutJs: 'https://checkout.razorpay.com/v1/checkout.js',
    },
    enableLivePayments: env.ENABLE_LIVE_PAYMENTS === 'I_UNDERSTAND_REAL_MONEY',
    orderTtlMinutes: Number(env.ORDER_TTL_MINUTES || 30),
    schedulerEnabled: env.SCHEDULER !== 'off',
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : (env.BASE_URL || '').startsWith('https://'),
    smtp: env.SMTP_HOST ? {
      host: env.SMTP_HOST, port: Number(env.SMTP_PORT || 587), secure: env.SMTP_SECURE === 'true',
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      from: env.MAIL_FROM || env.SMTP_USER,
    } : null,
    trustProxy: env.TRUST_PROXY === 'true',
    rateLimitScale: Math.max(1, Number(env.RATE_LIMIT_SCALE || 1)),
  };
  if (cfg.gateway === 'emulator') cfg.razorpay.apiBase = `${cfg.baseUrl}/sandbox-gateway`;
  validate(cfg);
  return cfg;
}

function validate(cfg) {
  if (!['sandbox', 'live'].includes(cfg.paymentMode)) throw new Error('PAYMENT_MODE must be sandbox or live');
  if (!['emulator', 'razorpay'].includes(cfg.gateway)) throw new Error('GATEWAY must be emulator or razorpay');
  const k = cfg.razorpay.keyId;
  if (cfg.paymentMode === 'sandbox') {
    if (cfg.gateway === 'razorpay' && !k.startsWith('rzp_test_'))
      throw new Error('Sandbox mode requires a Razorpay TEST key (rzp_test_...). Refusing to start.');
  } else {
    const problems = [];
    if (cfg.gateway !== 'razorpay') problems.push('GATEWAY must be razorpay');
    if (!k.startsWith('rzp_live_')) problems.push('RAZORPAY_KEY_ID must be a live key (rzp_live_...)');
    if (!cfg.enableLivePayments) problems.push('ENABLE_LIVE_PAYMENTS=I_UNDERSTAND_REAL_MONEY is not set');
    if (!cfg.baseUrl.startsWith('https://')) problems.push('BASE_URL must be https://');
    if (/emulator|change_me/.test(cfg.razorpay.keySecret + cfg.razorpay.webhookSecret)) problems.push('real key secret and webhook secret are required');
    if (problems.length) throw new Error('Live payments blocked: ' + problems.join('; '));
  }
}

module.exports = { build };
