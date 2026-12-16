'use strict';
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { build } = require('../src/config');
const { createApp } = require('../src/app');
const { hashPassword, now } = require('../src/util');

async function startServer(extra = {}) {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-test-'));
  const cfg = build({ skipDotEnv: true, PORT: String(port), BASE_URL: `http://127.0.0.1:${port}`, DB_FILE: path.join(dir, 't.db'),
    PAYMENT_MODE: 'sandbox', GATEWAY: 'emulator', SCHEDULER: 'off', RATE_LIMIT_SCALE: '100', ...extra.env });
  const quiet = { error: () => {}, log: () => {} };
  const ctx = createApp({ cfg, log: extra.verbose ? console : quiet, refundAutoSettleMs: 0 });
  server.on('request', ctx.app);
  ctx.db.run('INSERT INTO admins(email, name, password_hash, created_at) VALUES (?,?,?,?)', 'admin@test.local', 'Admin', hashPassword('correct horse battery'), now());
  ctx.url = `http://127.0.0.1:${port}`;
  ctx.close = () => new Promise((r) => { ctx.stop(); server.closeAllConnections?.(); server.close(r); });
  return ctx;
}

// Minimal browser-like client: cookie jar, no automatic redirects.
function client(base) {
  const jar = {};
  async function req(method, p, { form, headers = {}, body } = {}) {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const opts = { method, redirect: 'manual', headers: { ...headers, ...(cookie ? { cookie } : {}) } };
    if (form) { opts.body = new URLSearchParams(form).toString(); opts.headers['content-type'] = 'application/x-www-form-urlencoded'; }
    if (body) opts.body = body;
    const res = await fetch(base + p, opts);
    for (const c of res.headers.getSetCookie?.() || []) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      const k = kv.slice(0, i); const v = kv.slice(i + 1);
      if (/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c) || v === '') delete jar[k]; else jar[k] = v;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, location: res.headers.get('location'), buf, text: buf.toString('utf8') };
  }
  const c = {
    jar,
    get: (p, o) => req('GET', p, o),
    post: (p, form, o = {}) => req('POST', p, { ...o, form }),
    async csrf(p = '/') { const r = await c.get(p); const m = r.text.match(/name="_csrf" value="([^"]+)"/); return m ? m[1] : decodeURIComponent(jar.csrf || ''); },
  };
  return c;
}

const candidate = (over = {}) => ({
  full_name: 'Asha Verma', dob: '1998-04-12', email: `asha${Math.random().toString(36).slice(2, 8)}@example.com`,
  phone: '9' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0'), gender: 'Female', qualification: 'B.Com',
  experience_years: '2', address: '12 MG Road, Pune 411001', declaration: '1', ...over,
});

function addJob(db, { title = 'Test Job', isPaid = 1, fee = 20000, deadlineDays = 10, status = 'published' } = {}) {
  const t = now();
  return Number(db.run(`INSERT INTO jobs(title, organization, location, description, status, is_paid, fee_paise, payment_deadline, refund_policy, payment_instructions, last_date, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, title, 'Test Org', 'Pune', 'desc', status, isPaid, isPaid ? fee : 0,
  isPaid ? new Date(Date.now() + deadlineDays * 864e5).toISOString() : null, isPaid ? 'Refundable within 7 days of payment on request.' : '', 'Pay online only.',
  new Date(Date.now() + 30 * 864e5).toISOString(), t, t).lastInsertRowid);
}

// Candidate creates an application and gets to the review page. Returns token.
async function apply(ctx, c, jobId, data = candidate()) {
  const csrf = await c.csrf(`/jobs/${jobId}/apply`);
  const r = await c.post(`/jobs/${jobId}/apply`, { ...data, _csrf: csrf });
  if (r.status !== 303) throw new Error('apply failed: ' + r.status + ' ' + (r.text.match(/flash error">([^<]*)/)?.[1] || ''));
  return { token: r.location.split('/a/')[1], data, res: r };
}

// Candidate accepts terms and clicks Pay Now; returns gateway order id.
async function payNow(ctx, c, token) {
  const csrf = await c.csrf(`/a/${token}`);
  const r = await c.post(`/a/${token}/pay`, { accept: '1', _csrf: csrf });
  const app = ctx.db.get('SELECT * FROM applications WHERE token = ?', token);
  const order = ctx.db.get("SELECT * FROM payment_orders WHERE application_id = ? ORDER BY id DESC", app.id);
  return { r, app, order };
}

const appRow = (ctx, token) => ctx.db.get('SELECT * FROM applications WHERE token = ?', token);

async function adminLogin(ctx) {
  const c = client(ctx.url);
  const csrf = await c.csrf('/admin/login');
  const r = await c.post('/admin/login', { email: 'admin@test.local', password: 'correct horse battery', _csrf: csrf });
  if (r.status !== 303) throw new Error('admin login failed');
  return c;
}

module.exports = { startServer, client, candidate, addJob, apply, payNow, appRow, adminLogin };
