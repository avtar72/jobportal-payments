'use strict';
const express = require('express');
const {
  h, now, randomToken, sha256, fmtINR, fmtIST, paiseToRupeesStr, rupeesToPaise, istLocalToIso, isoToIstLocal,
  verifyPassword, audit, rateLimiter, statusLabel, methodLabel, STATUS_LABELS,
} = require('../util');
const { page, flash, badge } = require('../views/layout');
const reports = require('../services/reports');
const docs = require('../services/documents');
const { PaymentError } = require('../services/payments');

const SESSION_HOURS = 8;
const GOV_CLAIM = /(government|govt\.?|sarkari|ministry|central govt|state govt|psu)[^.]{0,40}(approved|authori[sz]ed|recogni[sz]ed|official|notification|recruitment board)|official\s+government/i;

module.exports = function adminRoutes({ db, cfg, payments, csrf, cookies }) {
  const r = express.Router();
  const form = express.urlencoded({ extended: false, limit: '100kb' });
  const loginLimiter = rateLimiter({ windowMs: 15 * 60000, max: 10 * cfg.rateLimitScale });

  // ------------------------------------------------------------------ auth
  function loadSession(req) {
    const tok = cookies(req).admin_session;
    if (!tok) return null;
    const s = db.get(`SELECT s.*, a.email, a.name FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = ? AND s.expires_at > ?`, sha256(tok), now());
    return s || null;
  }
  function requireAdmin(req, res, next) {
    const s = loadSession(req);
    if (!s) return res.redirect(303, '/admin/login');
    req.admin = { id: s.admin_id, email: s.email, name: s.name, csrf: res.locals.csrfToken };
    res.set('Cache-Control', 'no-store');
    next();
  }
  const actor = (req) => `admin:${req.admin.email}`;
  const render = (req, res, title, body, status = 200) => res.status(status).send(page({ title, body, s: db.settings(), cfg, admin: req.admin || null, nonce: res.locals.nonce }));
  const hidden = (res) => `<input type="hidden" name="_csrf" value="${h(res.locals.csrfToken)}">`;

  r.get('/login', (req, res) => render(req, res, 'Admin login', loginForm(res)));
  const loginForm = (res, err = '') => `<h1>Administrator login</h1>${flash(err, 'error')}<form method="post" action="/admin/login" class="card" style="max-width:420px">${hidden(res)}
    <label>Email</label><input type="email" name="email" required autocomplete="username"><label>Password</label><input type="password" name="password" required autocomplete="current-password">
    <p><button class="btn primary">Log in</button></p></form>`;
  r.post('/login', loginLimiter, form, csrf, (req, res) => {
    const a = db.get('SELECT * FROM admins WHERE email = ?', String(req.body.email || '').trim());
    const ok = a && verifyPassword(String(req.body.password || ''), a.password_hash);
    audit(db, { actor: a ? `admin:${a.email}` : 'anonymous', action: ok ? 'ADMIN_LOGIN' : 'ADMIN_LOGIN_FAILED', details: { email: String(req.body.email || '').slice(0, 100) }, ip: req.ip });
    if (!ok) return render(req, res, 'Admin login', loginForm(res, 'Invalid email or password.'), 401);
    const tok = randomToken(32);
    db.run('DELETE FROM sessions WHERE expires_at < ?', now());
    db.run('INSERT INTO sessions(token_hash, admin_id, csrf, created_at, expires_at, ip) VALUES (?,?,?,?,?,?)', sha256(tok), a.id, '-', now(), new Date(Date.now() + SESSION_HOURS * 3600e3).toISOString(), req.ip);
    res.cookie('admin_session', tok, { httpOnly: true, sameSite: 'strict', secure: cfg.cookieSecure, path: '/admin', maxAge: SESSION_HOURS * 3600e3 });
    res.redirect(303, '/admin/payments');
  });
  r.post('/logout', form, csrf, (req, res) => {
    const tok = cookies(req).admin_session;
    if (tok) db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(tok));
    res.clearCookie('admin_session', { path: '/admin' });
    res.redirect(303, '/admin/login');
  });

  r.use(requireAdmin);
  r.get('/', (req, res) => res.redirect('/admin/payments'));

  // ------------------------------------------------------------------ payment dashboard
  const statusOpts = (sel, list = Object.keys(STATUS_LABELS).filter((k) => k !== 'NOT_REQUIRED' && k !== 'REQUESTING')) =>
    `<option value="">All statuses</option>${list.map((k) => `<option value="${k}" ${sel === k ? 'selected' : ''}>${h(statusLabel(k))}</option>`).join('')}`;
  const jobOpts = (sel) => `<option value="">All jobs</option>${db.all('SELECT id, title FROM jobs ORDER BY id DESC').map((j) => `<option value="${j.id}" ${String(sel) === String(j.id) ? 'selected' : ''}>${h(j.title)}</option>`).join('')}`;
  const pickFilters = (q) => ({ q: q.q || '', txn: q.txn || '', name: q.name || '', app: q.app || '', job: q.job || '', status: q.status || '', from: q.from || '', to: q.to || '' });
  const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null)).toString();

  r.get('/payments', (req, res) => {
    const f = pickFilters(req.query);
    const pageNo = Math.max(1, Number(req.query.page) || 1); const per = 50;
    const s = reports.dashboardStats(db); const jobs = reports.jobRevenue(db);
    const { total, rows } = reports.transactions(db, f, { limit: per, offset: (pageNo - 1) * per });
    const tile = (k, v, sub = '') => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
    render(req, res, 'Payment management', `<h1>Payment management</h1>${flash(req.query.msg, 'ok')}
      <div class="grid g4">
        ${tile('Total collections (gross)', fmtINR(s.gross), `Net after refunds ${fmtINR(s.net)}`)}
        ${tile("Today's collections", fmtINR(s.today.s), `${s.today.n} payment(s)`)}
        ${tile('This month', fmtINR(s.month.s), `${s.month.n} payment(s)`)}
        ${tile('Successful payments', s.successful, s.duplicates ? `${s.duplicates} duplicate(s) auto-refunded` : 'no duplicates')}
        ${tile('Pending payments', s.pending, 'applications awaiting payment')}
        ${tile('Failed payments', s.failedAttempts, `${s.failedApps} application(s) currently failed`)}
        ${tile('Expired', s.expired, 'missed the payment deadline')}
        ${tile('Refunds', fmtINR(s.refunds.completedAmt), `${s.refunds.completed} completed · ${s.refunds.initiated} in progress · ${s.refunds.failed} failed`)}
      </div>
      <h2>Job-wise revenue</h2><div class="tbl"><table><tr><th>Job</th><th>Current fee</th><th class="num">Applications</th><th class="num">Paid</th><th class="num">Gross</th><th class="num">Refunded</th><th class="num">Net</th></tr>
        ${jobs.map((j) => `<tr><td><a href="/admin/payments?job=${j.id}">${h(j.title)}</a> ${badge(j.status, j.status)}</td><td>${j.is_paid ? fmtINR(j.fee_paise) : 'Free'}</td>
          <td class="num">${j.applications}</td><td class="num">${j.paid_count}</td><td class="num">${fmtINR(j.gross)}</td><td class="num">${fmtINR(j.refunded)}</td><td class="num"><b>${fmtINR(j.net)}</b></td></tr>`).join('')}</table></div>
      <h2>Transaction history</h2>
      <form method="get" class="card filters">
        <div><label>Transaction ID</label><input type="search" name="txn" value="${h(f.txn)}" placeholder="pay_…"></div>
        <div><label>Candidate name</label><input type="search" name="name" value="${h(f.name)}"></div>
        <div><label>Application ID</label><input type="search" name="app" value="${h(f.app)}" placeholder="APP-…"></div>
        <div><label>Any (order, receipt, email)</label><input type="search" name="q" value="${h(f.q)}"></div>
        <div><label>Job</label><select name="job">${jobOpts(f.job)}</select></div>
        <div><label>Status</label><select name="status">${statusOpts(f.status)}</select></div>
        <div><label>From</label><input type="date" name="from" value="${h(f.from)}"></div><div><label>To</label><input type="date" name="to" value="${h(f.to)}"></div>
        <div style="flex:0"><button class="btn primary">Filter</button></div><div style="flex:0"><a class="btn" href="/admin/payments">Reset</a></div>
      </form>
      <p><a class="btn sm" href="/admin/payments/export.xlsx?${h(qs(f))}">Download Excel</a> <a class="btn sm" href="/admin/payments/export.csv?${h(qs(f))}">Download CSV</a>
         <span class="muted">${total} transaction(s) match. Exports include all matching rows.</span></p>
      <div class="tbl"><table><tr><th>Date (IST)</th><th>Transaction / order</th><th>Candidate</th><th>Application ID</th><th>Job</th><th class="num">Amount</th><th>Method</th><th>Status</th><th></th></tr>
      ${rows.map((t) => `<tr><td>${h(fmtIST(t.at))}</td><td>${t.txn_id ? `<code>${h(t.txn_id)}</code><br>` : ''}<span class="muted">${h(t.order_id)}</span></td>
        <td>${h(t.full_name)}<br><span class="muted">${h(t.email)}</span></td><td>${h(t.application_no || '—')}</td><td>${h(t.job_title)}</td>
        <td class="num">${fmtINR(t.amount_paise)}${t.refunded ? `<br><span class="muted">refunded ${fmtINR(t.refunded)}</span>` : ''}</td>
        <td>${h(methodLabel(t.method, t.method_detail))}</td><td>${badge(t.status, statusLabel(t.status))}${t.is_duplicate ? '<br><span class="badge">duplicate</span>' : ''}</td>
        <td>${t.kind === 'payment' ? `<a class="btn sm" href="/admin/payments/${t.id}">View</a>` : `<a class="btn sm" href="/admin/applications/${t.app_pk}">View</a>`}</td></tr>`).join('') || '<tr><td colspan="9">No transactions.</td></tr>'}
      </table></div>
      <div class="pager">${pageNo > 1 ? `<a class="btn sm" href="?${h(qs({ ...f, page: pageNo - 1 }))}">← Prev</a>` : ''}<span>Page ${pageNo} of ${Math.max(1, Math.ceil(total / per))}</span>
        ${pageNo * per < total ? `<a class="btn sm" href="?${h(qs({ ...f, page: pageNo + 1 }))}">Next →</a>` : ''}</div>`);
  });

  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '');
  r.get('/payments/export.csv', (req, res) => {
    const rows = reports.exportRows(db, pickFilters(req.query));
    audit(db, { actor: actor(req), action: 'REPORT_EXPORTED', details: { format: 'csv', rows: rows.length, filters: pickFilters(req.query) }, ip: req.ip });
    res.type('text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="payments-${stamp()}.csv"`).send(reports.toCsv(rows));
  });
  r.get('/payments/export.xlsx', async (req, res) => {
    const rows = reports.exportRows(db, pickFilters(req.query));
    audit(db, { actor: actor(req), action: 'REPORT_EXPORTED', details: { format: 'xlsx', rows: rows.length, filters: pickFilters(req.query) }, ip: req.ip });
    const buf = await reports.toXlsx(rows, reports.dashboardStats(db), reports.jobRevenue(db));
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').set('Content-Disposition', `attachment; filename="payments-${stamp()}.xlsx"`).send(buf);
  });

  // ------------------------------------------------------------------ payment detail / refunds
  const auditFor = (entity, id) => db.all('SELECT * FROM audit_logs WHERE entity = ? AND entity_id = ? ORDER BY id DESC LIMIT 100', entity, String(id));
  const auditTable = (rows) => `<div class="tbl"><table><tr><th>Time</th><th>Actor</th><th>Action</th><th>Details</th></tr>${rows.map((x) => `<tr><td>${h(fmtIST(x.at))}</td><td>${h(x.actor)}</td><td>${h(x.action)}</td><td><code>${h(x.details || '')}</code></td></tr>`).join('') || '<tr><td colspan="4">None</td></tr>'}</table></div>`;

  r.get('/payments/:id(\\d+)', (req, res) => {
    const p = db.get('SELECT * FROM payments WHERE id = ?', Number(req.params.id));
    if (!p) return render(req, res, 'Not found', '<h1>Payment not found</h1>', 404);
    const a = db.get('SELECT * FROM applications WHERE id = ?', p.application_id); const j = db.get('SELECT * FROM jobs WHERE id = ?', a.job_id);
    const o = db.get('SELECT * FROM payment_orders WHERE id = ?', p.order_id);
    const rf = db.all('SELECT * FROM refunds WHERE payment_id = ? ORDER BY id DESC', p.id);
    const sum = payments.refundSummary(p.id);
    const eligible = payments.PAID_STATES.includes(p.status) && sum.refundable >= 100 && !sum.inflight;
    render(req, res, 'Payment', `<h1>Payment ${h(p.gateway_payment_id)}</h1>${flash(req.query.msg, 'ok')}${flash(req.query.err, 'error')}
      <div class="grid g2"><div class="card"><dl class="kv">
        <dt>Status</dt><dd>${badge(p.status, statusLabel(p.status))}${p.is_duplicate ? ' <span class="badge">duplicate / late — not counted</span>' : ''}</dd>
        <dt>Receipt no.</dt><dd>${h(p.receipt_no || '—')}</dd><dt>Gateway transaction ID</dt><dd><code>${h(p.gateway_payment_id)}</code></dd>
        <dt>Gateway order ID</dt><dd><code>${h(o.gateway_order_id)}</code> (ref ${h(o.receipt)})</dd>
        <dt>Amount</dt><dd>${fmtINR(p.amount_paise)}</dd><dt>Refunded</dt><dd>${fmtINR(sum.completed)} completed · refundable balance ${fmtINR(sum.refundable)}</dd>
        <dt>Method</dt><dd>${h(methodLabel(p.method, p.method_detail))}</dd><dt>Paid at</dt><dd>${h(fmtIST(p.captured_at))}</dd>
        ${p.error_description ? `<dt>Failure reason</dt><dd>${h(p.error_description)}</dd>` : ''}
        <dt>Candidate</dt><dd><a href="/admin/applications/${a.id}">${h(a.full_name)}</a> · ${h(a.email)} · ${h(a.phone)}</dd>
        <dt>Application ID</dt><dd>${h(a.application_no || '—')}</dd><dt>Job</dt><dd>${h(j.title)}</dd>
        <dt>Fee at application time</dt><dd>${fmtINR(a.fee_paise)} ${a.fee_paise !== j.fee_paise ? `<span class="muted">(job fee now ${j.is_paid ? fmtINR(j.fee_paise) : 'free'})</span>` : ''}</dd></dl>
        <p>${p.receipt_no ? `<a class="btn sm" href="/admin/payments/${p.id}/receipt.pdf">View receipt (PDF)</a>` : ''}
          <form method="post" action="/admin/payments/${p.id}/sync" class="inline">${hidden(res)}<button class="btn sm">Re-check with gateway</button></form></p></div>
      <div class="card"><h2 style="margin-top:0">Refund</h2>
        ${eligible ? `<form method="post" action="/admin/payments/${p.id}/refund" data-confirm="Initiate this refund through Razorpay? This cannot be undone." data-once>${hidden(res)}
          <label>Amount (₹) <span class="hint">max ${paiseToRupeesStr(sum.refundable)}</span></label><input type="text" name="amount" value="${paiseToRupeesStr(sum.refundable)}" required>
          <label>Reason (recorded in audit log and sent to gateway)</label><textarea name="reason" required minlength="3" maxlength="250"></textarea>
          <p><button class="btn danger">Initiate refund via gateway</button></p></form>`
        : `<p class="muted">${sum.inflight ? 'A refund is in progress.' : sum.refundable < 100 ? 'Nothing left to refund.' : 'Only successful payments can be refunded.'}</p>`}
        <h2>Refund history</h2><div class="tbl"><table><tr><th>Created</th><th>Amount</th><th>Status</th><th>Gateway refund ID</th><th>Reason / by</th><th></th></tr>
        ${rf.map((x) => `<tr><td>${h(fmtIST(x.created_at))}</td><td>${fmtINR(x.amount_paise)}</td><td>${badge(x.status, statusLabel(x.status))}${x.error ? `<br><span class="muted">${h(x.error)}</span>` : ''}</td>
          <td><code>${h(x.gateway_refund_id || '—')}</code></td><td>${h(x.reason)}<br><span class="muted">${h(x.initiated_by)}</span></td>
          <td>${['REQUESTING', 'REFUND_INITIATED'].includes(x.status) ? `<form method="post" action="/admin/refunds/${x.id}/sync">${hidden(res)}<button class="btn sm">Check status</button></form>` : ''}</td></tr>`).join('') || '<tr><td colspan="6">No refunds</td></tr>'}</table></div></div></div>
      <h2>Audit trail</h2>${auditTable(auditFor('payment', p.id).concat(auditFor('application', a.id)).sort((x, y) => y.id - x.id))}`);
  });

  r.post('/payments/:id(\\d+)/refund', form, csrf, async (req, res) => {
    const id = Number(req.params.id);
    const amount = rupeesToPaise(req.body.amount);
    try {
      if (amount === null) throw new PaymentError('Enter a valid amount', 'BAD_AMOUNT');
      await payments.initiateRefund({ paymentId: id, amountPaise: amount, reason: String(req.body.reason || ''), actor: actor(req), ip: req.ip });
      res.redirect(303, `/admin/payments/${id}?msg=${encodeURIComponent('Refund initiated with the gateway.')}`);
    } catch (e) { res.redirect(303, `/admin/payments/${id}?err=${encodeURIComponent(e.message)}`); }
  });
  r.post('/payments/:id(\\d+)/sync', form, csrf, async (req, res) => {
    const p = db.get('SELECT * FROM payments WHERE id = ?', Number(req.params.id)); if (!p) return res.sendStatus(404);
    try { await payments.syncOrder(db.get('SELECT * FROM payment_orders WHERE id = ?', p.order_id), `admin:${req.admin.email}`); res.redirect(303, `/admin/payments/${p.id}?msg=Synced`); }
    catch (e) { res.redirect(303, `/admin/payments/${p.id}?err=${encodeURIComponent(e.message)}`); }
  });
  r.get('/payments/:id(\\d+)/receipt.pdf', async (req, res) => {
    const p = db.get('SELECT * FROM payments WHERE id = ? AND receipt_no IS NOT NULL', Number(req.params.id)); if (!p) return res.sendStatus(404);
    const a = db.get('SELECT * FROM applications WHERE id = ?', p.application_id);
    const pdf = await docs.receiptPdf({ settings: db.settings(), payment: p, application: a, job: db.get('SELECT * FROM jobs WHERE id = ?', a.job_id), refunds: db.all('SELECT * FROM refunds WHERE payment_id = ?', p.id) });
    res.type('application/pdf').set('Content-Disposition', `inline; filename="receipt-${p.receipt_no}.pdf"`).send(pdf);
  });

  r.get('/refunds', (req, res) => {
    const st = req.query.status || '';
    const rows = db.all(`SELECT r.*, p.gateway_payment_id, p.id pid, a.full_name, a.application_no, j.title FROM refunds r JOIN payments p ON p.id = r.payment_id
      JOIN applications a ON a.id = p.application_id JOIN jobs j ON j.id = a.job_id ${st ? 'WHERE r.status = ?' : ''} ORDER BY r.id DESC LIMIT 500`, ...(st ? [st] : []));
    render(req, res, 'Refunds', `<h1>Refund tracking</h1>${flash(req.query.msg, 'ok')}
      <form class="filters card" method="get"><div><label>Status</label><select name="status">${statusOpts(st, ['REQUESTING', 'REFUND_INITIATED', 'REFUND_COMPLETED', 'REFUND_FAILED'])}</select></div><div style="flex:0"><button class="btn">Filter</button></div></form>
      <div class="tbl"><table><tr><th>Created</th><th>Updated</th><th>Candidate</th><th>Application</th><th>Job</th><th class="num">Amount</th><th>Status</th><th>Gateway refund</th><th>Reason</th><th></th></tr>
      ${rows.map((x) => `<tr><td>${h(fmtIST(x.created_at))}</td><td>${h(fmtIST(x.updated_at))}</td><td>${h(x.full_name)}</td><td>${h(x.application_no || '—')}</td><td>${h(x.title)}</td>
        <td class="num">${fmtINR(x.amount_paise)}</td><td>${badge(x.status, statusLabel(x.status))}</td><td><code>${h(x.gateway_refund_id || '—')}</code></td><td>${h(x.reason)}<br><span class="muted">${h(x.initiated_by)}</span></td>
        <td><a class="btn sm" href="/admin/payments/${x.pid}">Payment</a>${['REQUESTING', 'REFUND_INITIATED'].includes(x.status) ? ` <form class="inline" method="post" action="/admin/refunds/${x.id}/sync">${hidden(res)}<button class="btn sm">Check</button></form>` : ''}</td></tr>`).join('') || '<tr><td colspan="10">No refunds</td></tr>'}</table></div>`);
  });
  r.post('/refunds/:id(\\d+)/sync', form, csrf, async (req, res) => {
    const x = db.get('SELECT * FROM refunds WHERE id = ?', Number(req.params.id)); if (!x) return res.sendStatus(404);
    let msg; try { msg = 'Refund status: ' + statusLabel(await payments.syncRefund(x)); } catch (e) { msg = 'Gateway error: ' + e.message; }
    res.redirect(303, `/admin/payments/${x.payment_id}?msg=${encodeURIComponent(msg)}`);
  });

  // ------------------------------------------------------------------ applications
  r.get('/applications', (req, res) => {
    const f = { job: req.query.job || '', status: req.query.status || '', q: String(req.query.q || '').trim() };
    const w = []; const p = [];
    if (f.job) { w.push('a.job_id = ?'); p.push(Number(f.job)); }
    if (f.status) { w.push('a.payment_status = ?'); p.push(f.status); }
    if (f.q) { w.push('(a.full_name LIKE ? OR a.email LIKE ? OR a.phone = ? OR a.application_no = ?)'); p.push(`%${f.q}%`, `%${f.q}%`, f.q, f.q.toUpperCase()); }
    const rows = db.all(`SELECT a.*, j.title FROM applications a JOIN jobs j ON j.id = a.job_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 500`, ...p);
    render(req, res, 'Applications', `<h1>Applications</h1>
      <form class="filters card" method="get"><div><label>Search</label><input type="search" name="q" value="${h(f.q)}" placeholder="name, email, mobile, Application ID"></div>
        <div><label>Job</label><select name="job">${jobOpts(f.job)}</select></div><div><label>Payment status</label><select name="status">${statusOpts(f.status, Object.keys(STATUS_LABELS).filter((k) => k !== 'REQUESTING'))}</select></div>
        <div style="flex:0"><button class="btn primary">Filter</button></div></form>
      <div class="tbl"><table><tr><th>Created</th><th>Application ID</th><th>Candidate</th><th>Job</th><th>Fee (snapshot)</th><th>Stage</th><th>Payment</th><th></th></tr>
      ${rows.map((a) => `<tr><td>${h(fmtIST(a.created_at))}</td><td>${h(a.application_no || '—')}</td><td>${h(a.full_name)}<br><span class="muted">${h(a.email)} · ${h(a.phone)}</span></td>
        <td>${h(a.title)}</td><td>${a.fee_is_paid ? fmtINR(a.fee_paise) : 'Free'}</td><td>${h(a.stage)}</td><td>${badge(a.payment_status, statusLabel(a.payment_status))}</td><td><a class="btn sm" href="/admin/applications/${a.id}">View</a></td></tr>`).join('') || '<tr><td colspan="8">None</td></tr>'}</table></div>`);
  });

  r.get('/applications/:id(\\d+)', (req, res) => {
    const a = db.get('SELECT * FROM applications WHERE id = ?', Number(req.params.id)); if (!a) return res.sendStatus(404);
    const j = db.get('SELECT * FROM jobs WHERE id = ?', a.job_id);
    const orders = db.all('SELECT * FROM payment_orders WHERE application_id = ? ORDER BY id DESC', a.id);
    const pays = db.all('SELECT * FROM payments WHERE application_id = ? ORDER BY id DESC', a.id);
    render(req, res, 'Application', `<h1>${h(a.full_name)} — ${h(a.application_no || 'no Application ID yet')}</h1>${flash(req.query.msg, 'ok')}
      <div class="grid g2"><div class="card"><dl class="kv"><dt>Job</dt><dd>${h(j.title)}</dd><dt>Stage</dt><dd>${h(a.stage)}</dd><dt>Payment</dt><dd>${badge(a.payment_status, statusLabel(a.payment_status))}</dd>
        <dt>Fee snapshot</dt><dd>${a.fee_is_paid ? fmtINR(a.fee_paise) : 'Free'} (job fee now: ${j.is_paid ? fmtINR(j.fee_paise) : 'Free'})</dd><dt>Payment deadline</dt><dd>${h(fmtIST(a.fee_payment_deadline) || '—')}</dd>
        <dt>Terms accepted</dt><dd>${h(fmtIST(a.terms_accepted_at) || '—')}</dd><dt>Email</dt><dd>${h(a.email)}</dd><dt>Mobile</dt><dd>${h(a.phone)}</dd><dt>DOB</dt><dd>${h(a.dob)}</dd>
        <dt>Qualification</dt><dd>${h(a.qualification)}</dd><dt>Experience</dt><dd>${h(a.experience_years)}</dd><dt>Address</dt><dd>${h(a.address)}</dd><dt>Created</dt><dd>${h(fmtIST(a.created_at))}</dd><dt>Submitted</dt><dd>${h(fmtIST(a.submitted_at) || '—')}</dd></dl>
        <form method="post" action="/admin/applications/${a.id}/sync">${hidden(res)}<button class="btn sm">Re-check payments with gateway</button></form></div>
      <div class="card"><h2 style="margin-top:0">Gateway orders</h2><div class="tbl"><table><tr><th>Order</th><th>Ref</th><th>Amount</th><th>Status</th><th>Created</th></tr>
        ${orders.map((o) => `<tr><td><code>${h(o.gateway_order_id)}</code></td><td>${h(o.receipt)}</td><td>${fmtINR(o.amount_paise)}</td><td>${h(o.status)}</td><td>${h(fmtIST(o.created_at))}</td></tr>`).join('') || '<tr><td colspan="5">None</td></tr>'}</table></div>
        <h2>Payment attempts</h2><div class="tbl"><table><tr><th>Transaction</th><th>Method</th><th>Status</th><th></th></tr>
        ${pays.map((p) => `<tr><td><code>${h(p.gateway_payment_id)}</code><br><span class="muted">${h(fmtIST(p.created_at))}</span></td><td>${h(methodLabel(p.method, p.method_detail))}</td><td>${badge(p.status, statusLabel(p.status))}${p.is_duplicate ? ' <span class="badge">duplicate</span>' : ''}</td><td><a class="btn sm" href="/admin/payments/${p.id}">View</a></td></tr>`).join('') || '<tr><td colspan="4">None</td></tr>'}</table></div></div></div>
      <h2>Audit trail</h2>${auditTable(auditFor('application', a.id))}`);
  });
  r.post('/applications/:id(\\d+)/sync', form, csrf, async (req, res) => {
    const id = Number(req.params.id);
    let msg = 'Synced with gateway';
    for (const o of db.all("SELECT * FROM payment_orders WHERE application_id = ?", id)) { try { await payments.syncOrder(o, `admin:${req.admin.email}`); } catch (e) { msg = 'Gateway error: ' + e.message; } }
    res.redirect(303, `/admin/applications/${id}?msg=${encodeURIComponent(msg)}`);
  });

  // ------------------------------------------------------------------ jobs & fee settings
  r.get('/jobs', (req, res) => {
    const jobs = db.all('SELECT j.*, (SELECT COUNT(*) FROM applications a WHERE a.job_id = j.id) n FROM jobs j ORDER BY j.id DESC');
    render(req, res, 'Jobs', `<h1>Jobs, job fairs &amp; registration fees</h1>${flash(req.query.msg, 'ok')}<p><a class="btn primary" href="/admin/jobs/new">+ Publish a job</a> <a class="btn" href="/admin/jobs/new?type=job_fair">+ Publish a job fair</a></p>
      <div class="tbl"><table><tr><th>Listing</th><th>Status</th><th>Application type</th><th>Fee</th><th>Payment deadline</th><th class="num">Applications</th><th></th></tr>
      ${jobs.map((j) => `<tr><td>${h(j.title)} ${j.listing_type === 'job_fair' ? '<span class="badge st-NOT_REQUIRED">Job fair</span>' : ''}<br><span class="muted">${h(j.organization)}${j.listing_type === 'job_fair' && j.event_start ? ' · ' + h(fmtIST(j.event_start)) : ''}</span></td><td>${badge(j.status, j.status)}</td><td>${j.is_paid ? 'Paid' : 'Free'}${j.capacity ? `<br><span class="muted">capacity ${j.capacity}</span>` : ''}</td>
        <td>${j.is_paid ? fmtINR(j.fee_paise) : '—'}</td><td>${h(fmtIST(j.payment_deadline) || '—')}</td><td class="num">${j.n}</td><td><a class="btn sm" href="/admin/jobs/${j.id}/edit">Edit</a> <a class="btn sm" href="/jobs/${j.id}" target="_blank">View</a></td></tr>`).join('')}</table></div>`);
  });

  function jobForm(req, res, j = {}, err = '', isNew = true) {
    const v = (k) => h(j[k] ?? '');
    const history = isNew ? [] : db.all('SELECT * FROM job_fee_history WHERE job_id = ? ORDER BY id DESC', j.id);
    const existing = isNew ? 0 : db.get('SELECT COUNT(*) n FROM applications WHERE job_id = ?', j.id).n;
    const paid = String(j.is_paid ?? '0') === '1';
    const fair = j.listing_type === 'job_fair';
    const noun = fair ? 'job fair' : 'job';
    render(req, res, isNew ? `New ${noun}` : `Edit ${noun}`, `<h1>${isNew ? `Publish a ${noun}` : `Edit ${noun}`}</h1>${flash(err, 'error')}
      <form method="post" action="${isNew ? '/admin/jobs' : `/admin/jobs/${j.id}`}" class="card">${hidden(res)}
        <div class="row"><div><label>Listing type</label><select name="listing_type"><option value="job" ${!fair ? 'selected' : ''}>Job vacancy</option><option value="job_fair" ${fair ? 'selected' : ''}>Job fair registration</option></select></div></div>
        <div class="row"><div><label>Title</label><input type="text" name="title" required maxlength="150" value="${v('title')}"></div>
          <div><label>Hiring organisation / organiser</label><input type="text" name="organization" required maxlength="150" value="${v('organization')}"></div></div>
        <div class="row"><div><label>Location</label><input type="text" name="location" maxlength="150" value="${v('location')}"></div>
          <div><label>Vacancies</label><input type="number" name="vacancies" min="1" value="${v('vacancies')}"></div>
          <div><label>Last date to apply (IST)</label><input type="datetime-local" name="last_date" value="${h(isoToIstLocal(j.last_date))}"></div>
          <div><label>Status</label><select name="status">${['draft', 'published', 'closed'].map((s) => `<option ${j.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div></div>
        <fieldset id="fair-fields"><legend>Job fair details <span class="hint">(job fairs only)</span></legend>
          <div class="row"><div><label>Starts (IST)</label><input type="datetime-local" name="event_start" value="${h(isoToIstLocal(j.event_start))}"></div>
            <div><label>Ends (IST)</label><input type="datetime-local" name="event_end" value="${h(isoToIstLocal(j.event_end))}"></div>
            <div><label>Registration capacity <span class="hint">blank = unlimited</span></label><input type="number" name="capacity" min="1" value="${v('capacity')}"></div></div>
          <label>Venue</label><input type="text" name="event_venue" maxlength="300" value="${v('event_venue')}"></fieldset>
        <label>Description</label><textarea name="description" maxlength="20000">${v('description')}</textarea>
        <h2>Application fee</h2>
        <label class="check"><input type="radio" name="is_paid" value="0" ${!paid ? 'checked' : ''}> <span>Free application — candidates submit without payment</span></label>
        <label class="check"><input type="radio" name="is_paid" value="1" ${paid ? 'checked' : ''}> <span>Paid application — candidates must pay a registration fee</span></label>
        <div id="fee-fields">
          <div class="row"><div><label>Registration fee amount (INR)</label><input type="text" name="fee" value="${j.fee_paise ? paiseToRupeesStr(j.fee_paise) : h(j.fee || '')}" placeholder="e.g. 200"></div>
            <div><label>Payment deadline (IST)</label><input type="datetime-local" name="payment_deadline" value="${h(isoToIstLocal(j.payment_deadline))}"></div></div>
          <label>Refund policy <span class="hint">shown to candidates before payment and printed on the receipt</span></label><textarea name="refund_policy" maxlength="5000">${v('refund_policy')}</textarea>
          <label>Payment instructions</label><textarea name="payment_instructions" maxlength="5000">${v('payment_instructions')}</textarea>
          ${!isNew && existing ? `<label class="check"><input type="checkbox" name="extend_existing_deadline" value="1"> <span>Also apply the new payment deadline to existing unpaid applications — pending, failed, and expired ones are reopened if the new deadline is in the future. Their fee amount is never changed.</span></label>` : ''}
        </div>
        ${!isNew && existing ? `<p class="flash info">${existing} existing application(s) keep the fee and refund policy recorded when they applied. Fee changes apply to new applications only.</p>` : ''}
        <h2>Government authorisation</h2>
        <p class="muted">Leave blank unless you hold a formal written authorisation from a government body for this specific recruitment. Listings without a reference are shown as private recruitment, and wording claiming government approval is rejected.</p>
        <label>Authorisation reference (order no., authority, date)</label><input type="text" name="gov_authorization_ref" maxlength="300" value="${v('gov_authorization_ref')}">
        <label class="check"><input type="checkbox" name="gov_confirm" value="1"> <span>I confirm we hold the formal authorisation referenced above and can produce it on request.</span></label>
        <p><button class="btn primary">${isNew ? 'Save job' : 'Save changes'}</button> <a class="btn" href="/admin/jobs">Cancel</a></p></form>
      ${history.length ? `<h2>Fee history</h2><div class="tbl"><table><tr><th>Changed</th><th>By</th><th>Type</th><th>Fee</th><th>Deadline</th></tr>
        ${history.map((x) => `<tr><td>${h(fmtIST(x.changed_at))}</td><td>${h(x.changed_by)}</td><td>${x.is_paid ? 'Paid' : 'Free'}</td><td>${x.is_paid ? fmtINR(x.fee_paise) : '—'}</td><td>${h(fmtIST(x.payment_deadline) || '—')}</td></tr>`).join('')}</table></div>` : ''}`);
  }

  function parseJob(b) {
    const errs = [];
    const j = {
      title: String(b.title || '').trim(), organization: String(b.organization || '').trim(), location: String(b.location || '').trim(),
      description: String(b.description || '').trim(), vacancies: b.vacancies ? Math.max(1, parseInt(b.vacancies, 10) || 0) || null : null,
      last_date: istLocalToIso(b.last_date), status: ['draft', 'published', 'closed'].includes(b.status) ? b.status : 'draft',
      is_paid: b.is_paid === '1' ? 1 : 0, fee: b.fee, refund_policy: String(b.refund_policy || '').trim(), payment_instructions: String(b.payment_instructions || '').trim(),
      payment_deadline: istLocalToIso(b.payment_deadline), gov_authorization_ref: String(b.gov_authorization_ref || '').trim() || null,
      listing_type: b.listing_type === 'job_fair' ? 'job_fair' : 'job',
      event_start: istLocalToIso(b.event_start), event_end: istLocalToIso(b.event_end), event_venue: String(b.event_venue || '').trim(),
      capacity: b.capacity ? Math.max(1, parseInt(b.capacity, 10) || 0) || null : null,
    };
    if (j.listing_type === 'job_fair') {
      if (!j.event_start) errs.push('Job fair start date/time is required.');
      if (!j.event_venue) errs.push('Job fair venue is required.');
      if (j.event_start && j.event_end && j.event_end < j.event_start) errs.push('Job fair end must be after the start.');
      if (j.is_paid && j.payment_deadline && j.event_start && j.payment_deadline > j.event_start) errs.push('Payment deadline must be before the job fair starts.');
    } else { j.event_start = j.event_end = j.capacity = null; j.event_venue = ''; }
    if (!j.title) errs.push('Title is required.');
    if (!j.organization) errs.push('Hiring organisation is required.');
    if (j.is_paid) {
      j.fee_paise = rupeesToPaise(b.fee);
      if (j.fee_paise === null || j.fee_paise < 100 || j.fee_paise > 10000000) errs.push('Enter a registration fee between ₹1 and ₹1,00,000.');
      if (!j.payment_deadline) errs.push('Payment deadline is required for paid applications.');
      if (j.refund_policy.length < 20) errs.push('A clear refund policy (at least 20 characters) is required for paid applications.');
    } else { j.fee_paise = 0; j.payment_deadline = null; }
    if (j.gov_authorization_ref && b.gov_confirm !== '1') errs.push('Confirm that you hold the formal government authorisation, or clear the reference.');
    if (!j.gov_authorization_ref && GOV_CLAIM.test(`${j.title} ${j.organization} ${j.description}`))
      errs.push('The listing appears to claim government approval/authorisation. Remove that wording or enter a formal authorisation reference.');
    return { j, errs };
  }

  r.get('/jobs/new', (req, res) => jobForm(req, res, { status: 'draft', is_paid: 0, listing_type: req.query.type === 'job_fair' ? 'job_fair' : 'job' }));
  r.post('/jobs', form, csrf, (req, res) => {
    const { j, errs } = parseJob(req.body);
    if (errs.length) return jobForm(req, res, j, errs.join(' '));
    const id = db.tx(() => {
      const t = now();
      const id = db.run(`INSERT INTO jobs(title, organization, location, description, vacancies, last_date, status, is_paid, fee_paise, payment_deadline, refund_policy, payment_instructions, gov_authorization_ref, listing_type, event_start, event_end, event_venue, capacity, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, j.title, j.organization, j.location, j.description, j.vacancies, j.last_date, j.status, j.is_paid, j.fee_paise, j.payment_deadline, j.refund_policy, j.payment_instructions, j.gov_authorization_ref, j.listing_type, j.event_start, j.event_end, j.event_venue, j.capacity, t, t).lastInsertRowid;
      db.run('INSERT INTO job_fee_history(job_id, is_paid, fee_paise, payment_deadline, refund_policy, changed_by, changed_at) VALUES (?,?,?,?,?,?,?)', id, j.is_paid, j.fee_paise, j.payment_deadline, j.refund_policy, actor(req), t);
      audit(db, { actor: actor(req), action: 'JOB_CREATED', entity: 'job', entityId: id, details: { title: j.title, is_paid: j.is_paid, fee_paise: j.fee_paise, status: j.status }, ip: req.ip });
      return id;
    });
    res.redirect(303, `/admin/jobs?msg=${encodeURIComponent('Job saved (#' + id + ')')}`);
  });
  r.get('/jobs/:id(\\d+)/edit', (req, res) => {
    const j = db.get('SELECT * FROM jobs WHERE id = ?', Number(req.params.id)); if (!j) return res.sendStatus(404);
    jobForm(req, res, j, '', false);
  });
  r.post('/jobs/:id(\\d+)', form, csrf, (req, res) => {
    const old = db.get('SELECT * FROM jobs WHERE id = ?', Number(req.params.id)); if (!old) return res.sendStatus(404);
    const { j, errs } = parseJob(req.body);
    j.id = old.id;
    if (errs.length) return jobForm(req, res, j, errs.join(' '), false);
    db.tx(() => {
      const t = now();
      db.run(`UPDATE jobs SET title=?, organization=?, location=?, description=?, vacancies=?, last_date=?, status=?, is_paid=?, fee_paise=?, payment_deadline=?, refund_policy=?, payment_instructions=?, gov_authorization_ref=?, listing_type=?, event_start=?, event_end=?, event_venue=?, capacity=?, updated_at=? WHERE id=?`,
        j.title, j.organization, j.location, j.description, j.vacancies, j.last_date, j.status, j.is_paid, j.fee_paise, j.payment_deadline, j.refund_policy, j.payment_instructions, j.gov_authorization_ref, j.listing_type, j.event_start, j.event_end, j.event_venue, j.capacity, t, old.id);
      const feeChanged = old.is_paid !== j.is_paid || old.fee_paise !== j.fee_paise || old.payment_deadline !== j.payment_deadline || old.refund_policy !== j.refund_policy;
      if (feeChanged) {
        db.run('INSERT INTO job_fee_history(job_id, is_paid, fee_paise, payment_deadline, refund_policy, changed_by, changed_at) VALUES (?,?,?,?,?,?,?)', old.id, j.is_paid, j.fee_paise, j.payment_deadline, j.refund_policy, actor(req), t);
        audit(db, { actor: actor(req), action: 'JOB_FEE_CHANGED', entity: 'job', entityId: old.id, details: { from: { is_paid: old.is_paid, fee_paise: old.fee_paise, deadline: old.payment_deadline }, to: { is_paid: j.is_paid, fee_paise: j.fee_paise, deadline: j.payment_deadline } }, ip: req.ip });
      }
      if (req.body.extend_existing_deadline === '1' && j.is_paid && j.payment_deadline) {
        const n = db.run("UPDATE applications SET fee_payment_deadline = ?, updated_at = ? WHERE job_id = ? AND fee_is_paid = 1 AND payment_status IN ('PENDING','FAILED','EXPIRED')", j.payment_deadline, t, old.id).changes;
        const reopened = j.payment_deadline > t
          ? db.run("UPDATE applications SET payment_status = 'PENDING', updated_at = ? WHERE job_id = ? AND fee_is_paid = 1 AND payment_status = 'EXPIRED' AND stage = 'draft'", t, old.id).changes : 0;
        audit(db, { actor: actor(req), action: 'PENDING_DEADLINES_UPDATED', entity: 'job', entityId: old.id, details: { deadline: j.payment_deadline, applications: n, reopened_expired: reopened }, ip: req.ip });
      }
      audit(db, { actor: actor(req), action: 'JOB_UPDATED', entity: 'job', entityId: old.id, details: { status: j.status }, ip: req.ip });
    });
    res.redirect(303, `/admin/jobs?msg=${encodeURIComponent('Job updated. Existing applications keep their original fee.')}`);
  });

  // ------------------------------------------------------------------ audit, webhooks, outbox, grievances, settings
  r.get('/audit', (req, res) => {
    const pageNo = Math.max(1, Number(req.query.page) || 1);
    const act = String(req.query.action || '');
    const rows = db.all(`SELECT * FROM audit_logs ${act ? 'WHERE action = ?' : ''} ORDER BY id DESC LIMIT 100 OFFSET ?`, ...(act ? [act] : []), (pageNo - 1) * 100);
    const actions = db.all('SELECT DISTINCT action FROM audit_logs ORDER BY action').map((x) => x.action);
    render(req, res, 'Audit log', `<h1>Payment audit log</h1><p class="muted">Append-only: entries cannot be edited or deleted (enforced by database triggers).
      Also see <a href="/admin/webhooks">webhook deliveries</a> and <a href="/admin/outbox">candidate emails</a>.</p>
      <form class="filters card" method="get"><div><label>Action</label><select name="action"><option value="">All</option>${actions.map((x) => `<option ${x === act ? 'selected' : ''}>${h(x)}</option>`).join('')}</select></div><div style="flex:0"><button class="btn">Filter</button></div></form>
      <div class="tbl"><table><tr><th>Time</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th><th>IP</th></tr>
      ${rows.map((x) => `<tr><td>${h(fmtIST(x.at))}</td><td>${h(x.actor)}</td><td>${h(x.action)}</td><td>${h(x.entity || '')} ${x.entity === 'application' ? `<a href="/admin/applications/${h(x.entity_id)}">#${h(x.entity_id)}</a>` : x.entity === 'payment' ? `<a href="/admin/payments/${h(x.entity_id)}">#${h(x.entity_id)}</a>` : h(x.entity_id || '')}</td><td><code>${h(x.details || '')}</code></td><td>${h(x.ip || '')}</td></tr>`).join('')}</table></div>
      <div class="pager">${pageNo > 1 ? `<a class="btn sm" href="?page=${pageNo - 1}&action=${h(act)}">← Newer</a>` : ''}${rows.length === 100 ? `<a class="btn sm" href="?page=${pageNo + 1}&action=${h(act)}">Older →</a>` : ''}</div>`);
  });
  r.get('/webhooks', (req, res) => {
    const rows = db.all('SELECT * FROM webhook_events ORDER BY id DESC LIMIT 200');
    render(req, res, 'Webhooks', `<h1>Webhook deliveries</h1><p class="muted">Webhook endpoint for the Razorpay dashboard: <code>${h(cfg.baseUrl)}/webhooks/razorpay</code></p>
      <div class="tbl"><table><tr><th>Received</th><th>Event</th><th>Event ID</th><th>Signature</th><th>Result</th><th>Payload</th></tr>
      ${rows.map((x) => `<tr><td>${h(fmtIST(x.received_at))}</td><td>${h(x.event)}</td><td><code>${h(x.event_id || '')}</code></td><td>${x.signature_valid ? badge('SUCCESS', 'valid') : badge('FAILED', 'INVALID')}</td><td>${h(x.result || (x.processed_at ? 'ok' : 'unprocessed'))}</td><td><details><summary>show</summary><pre>${h(x.payload)}</pre></details></td></tr>`).join('')}</table></div>`);
  });
  r.get('/outbox', (req, res) => {
    const rows = db.all('SELECT * FROM outbox ORDER BY id DESC LIMIT 200');
    render(req, res, 'Emails', `<h1>Candidate emails</h1><p class="muted">${cfg.smtp ? 'SMTP configured.' : 'SMTP is not configured: emails are recorded here but not sent. Set SMTP_* in .env.'}</p>
      <div class="tbl"><table><tr><th>Created</th><th>To</th><th>Subject</th><th>Attachments</th><th>Status</th><th>Body</th></tr>
      ${rows.map((x) => `<tr><td>${h(fmtIST(x.created_at))}</td><td>${h(x.to_addr)}</td><td>${h(x.subject)}</td><td>${h(x.attachments)}</td><td>${h(x.status)}</td><td><details><summary>show</summary><pre>${h(x.body)}</pre></details></td></tr>`).join('')}</table></div>`);
  });
  r.get('/grievances', (req, res) => {
    const rows = db.all("SELECT * FROM grievances ORDER BY (status = 'resolved'), id DESC LIMIT 300");
    render(req, res, 'Grievances', `<h1>Grievances</h1>${flash(req.query.msg, 'ok')}<div class="tbl"><table><tr><th>Ticket</th><th>Received</th><th>From</th><th>Category</th><th>Message</th><th>Status / note</th></tr>
      ${rows.map((g) => `<tr><td>${h(g.ticket_no)}</td><td>${h(fmtIST(g.created_at))}</td><td>${h(g.name)}<br><span class="muted">${h(g.email)} ${h(g.phone || '')}</span><br>${h(g.application_no || '')}</td><td>${h(g.category)}</td>
        <td style="max-width:360px">${h(g.message)}</td><td><form method="post" action="/admin/grievances/${g.id}">${hidden(res)}<select name="status">${['open', 'in_progress', 'resolved'].map((s) => `<option ${g.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
        <textarea name="admin_note" placeholder="internal note">${h(g.admin_note || '')}</textarea><button class="btn sm">Update</button></form></td></tr>`).join('') || '<tr><td colspan="6">None</td></tr>'}</table></div>`);
  });
  r.post('/grievances/:id(\\d+)', form, csrf, (req, res) => {
    const st = ['open', 'in_progress', 'resolved'].includes(req.body.status) ? req.body.status : 'open';
    db.run('UPDATE grievances SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?', st, String(req.body.admin_note || '').slice(0, 3000), now(), Number(req.params.id));
    audit(db, { actor: actor(req), action: 'GRIEVANCE_UPDATED', entity: 'grievance', entityId: req.params.id, details: { status: st }, ip: req.ip });
    res.redirect(303, '/admin/grievances?msg=Updated');
  });

  const SETTINGS = [['site_name', 'Website name'], ['legal_entity', 'Legal entity operating the site'], ['contact_email', 'Support email'], ['contact_phone', 'Support phone'],
    ['support_hours', 'Support hours'], ['contact_address', 'Registered address'], ['grievance_officer', 'Grievance officer name'], ['grievance_email', 'Grievance email'], ['grievance_sla_days', 'Grievance response time (working days)']];
  r.get('/settings', (req, res) => {
    const s = db.settings();
    render(req, res, 'Settings', `<h1>Settings</h1>${flash(req.query.msg, 'ok')}
      <div class="grid g2"><form method="post" action="/admin/settings" class="card">${hidden(res)}<h2 style="margin-top:0">Business &amp; grievance details</h2>
        ${SETTINGS.map(([k, l]) => `<label>${l}</label><input type="text" name="${k}" value="${h(s[k])}" maxlength="300" required>`).join('')}<p><button class="btn primary">Save</button></p></form>
      <div class="card"><h2 style="margin-top:0">Payment gateway</h2><dl class="kv"><dt>Mode</dt><dd>${badge(cfg.paymentMode === 'live' ? 'SUCCESS' : 'PENDING', cfg.paymentMode.toUpperCase())}</dd>
        <dt>Gateway</dt><dd>${cfg.gateway === 'emulator' ? 'Local sandbox emulator' : 'Razorpay'}</dd><dt>Key ID</dt><dd><code>${h(cfg.razorpay.keyId)}</code></dd>
        <dt>Webhook URL</dt><dd><code>${h(cfg.baseUrl)}/webhooks/razorpay</code></dd><dt>Webhook events</dt><dd>payment.captured, payment.failed, payment.authorized, order.paid, refund.created, refund.processed, refund.failed</dd></dl>
        <p class="muted">Keys and secrets are read from the server's environment (.env) only — they are never stored in the database or shown here. Live mode is refused unless live keys, HTTPS and ENABLE_LIVE_PAYMENTS are all set. See README "Going live".</p></div></div>`);
  });
  r.post('/settings', form, csrf, (req, res) => {
    db.tx(() => { for (const [k] of SETTINGS) if (typeof req.body[k] === 'string' && req.body[k].trim()) db.run('UPDATE settings SET value = ? WHERE key = ?', req.body[k].trim().slice(0, 300), k); });
    audit(db, { actor: actor(req), action: 'SETTINGS_UPDATED', ip: req.ip });
    res.redirect(303, '/admin/settings?msg=Saved');
  });

  return r;
};
