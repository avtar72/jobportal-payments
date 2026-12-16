'use strict';
const express = require('express');
const { h, now, randomToken, fmtINR, fmtIST, statusLabel, methodLabel, audit, rateLimiter } = require('../util');
const { page, flash, badge } = require('../views/layout');
const docs = require('../services/documents');
const { PaymentError, PAID_STATES } = require('../services/payments');

const PHONE_RE = /^[6-9]\d{9}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

function feeBlock(j, prefix = 'fee') {
  // Works for job rows (is_paid/fee_paise) and application snapshots (fee_is_paid/...)
  const paid = j.fee_is_paid ?? j.is_paid; const fee = j.fee_paise;
  return paid ? `<span class="badge st-PENDING">Registration fee ${h(fmtINR(fee))}</span>` : `<span class="badge st-NOT_REQUIRED">Free application</span>`;
}

function steps(active) {
  const s = ['1. Select job', '2. Application form', '3. Review', '4. Fee & payment', '5. Confirmation'];
  return `<ol class="steps">${s.map((x, i) => `<li class="${i + 1 === active ? 'on' : ''}">${x}</li>`).join('')}</ol>`;
}

module.exports = function publicRoutes({ db, cfg, payments, notify, csrf }) {
  const r = express.Router();
  const form = express.urlencoded({ extended: false, limit: '30kb' });
  const render = (req, res, title, body, status = 200) => res.status(status).send(page({ title, body, s: db.settings(), cfg, nonce: res.locals.nonce }));
  const applyLimiter = rateLimiter({ windowMs: 60000, max: 20 * cfg.rateLimitScale });
  const payLimiter = rateLimiter({ windowMs: 60000, max: 30 * cfg.rateLimitScale });
  const trackLimiter = rateLimiter({ windowMs: 60000, max: 10 * cfg.rateLimitScale });

  const openJob = (id) => db.get("SELECT * FROM jobs WHERE id = ? AND status = 'published'", Number(id));
  const appByToken = (t) => (typeof t === 'string' && t.length >= 20 ? db.get('SELECT * FROM applications WHERE token = ?', t) : null);
  const jobOf = (a) => db.get('SELECT * FROM jobs WHERE id = ?', a.job_id);
  const successPayment = (a) => db.get(`SELECT * FROM payments WHERE application_id = ? AND is_duplicate = 0 AND status IN ('SUCCESS','REFUND_INITIATED','REFUND_COMPLETED','REFUND_FAILED')`, a.id);
  const isFair = (j) => j.listing_type === 'job_fair';
  const isFull = (j) => payments.seatsLeft(j.id) <= 0;
  const isClosed = (j) => (j.last_date && new Date(j.last_date) < new Date()) || (isFair(j) && j.event_start && new Date(j.event_start) < new Date());
  const fairInfo = (j) => isFair(j) ? `<dt>Event</dt><dd><b>Job fair</b> · ${h(fmtIST(j.event_start))}${j.event_end ? ' – ' + h(fmtIST(j.event_end)) : ''}</dd><dt>Venue</dt><dd>${h(j.event_venue)}</dd>
    ${j.capacity ? `<dt>Seats</dt><dd>${Math.max(0, payments.seatsLeft(j.id))} of ${j.capacity} available</dd>` : ''}` : '';

  // ------------------------------------------------------------------ listing
  r.get('/', (req, res) => {
    const jobs = db.all("SELECT * FROM jobs WHERE status = 'published' ORDER BY id DESC");
    const type = req.query.type === 'job_fair' ? 'job_fair' : req.query.type === 'job' ? 'job' : '';
    const shown = jobs.filter((j) => !type || j.listing_type === type);
    const tab = (t, label) => `<a class="btn sm ${type === t ? 'primary' : ''}" href="/${t ? '?type=' + t : ''}">${label}</a>`;
    render(req, res, 'Jobs', `${steps(1)}<h1>Open positions &amp; job fairs</h1>
      <p class="tabs">${tab('', 'All')} ${tab('job', 'Jobs')} ${tab('job_fair', 'Job fairs')}</p>
      ${shown.length ? shown.map((j) => `<div class="card job"><div>
        <h2 style="margin:0"><a href="/jobs/${j.id}">${h(j.title)}</a> ${isFair(j) ? '<span class="badge st-NOT_REQUIRED">Job fair</span>' : ''}</h2>
        <div class="muted">${h(j.organization)} · ${h(isFair(j) ? j.event_venue : j.location)}${j.vacancies ? ` · ${j.vacancies} vacancies` : ''}</div>
        <div>${isFair(j) ? `On ${h(fmtIST(j.event_start))}` : `Apply by ${h(fmtIST(j.last_date))}`}${isFull(j) ? ' · <b>Registrations full</b>' : ''}</div></div>
        <div>${feeBlock(j)}<br><a class="btn primary sm" style="margin-top:8px" href="/jobs/${j.id}">${isFair(j) ? 'View &amp; register' : 'View &amp; apply'}</a></div></div>`).join('') : '<p>Nothing open right now. Please check back soon.</p>'}`);
  });

  r.get('/jobs/:id', (req, res) => {
    const j = openJob(req.params.id);
    if (!j) return render(req, res, 'Not found', '<h1>Job not found or no longer open</h1>', 404);
    render(req, res, j.title, `${steps(1)}<h1>${h(j.title)}</h1>
      <div class="card"><dl class="kv">
        <dt>${isFair(j) ? 'Organiser' : 'Hiring organisation'}</dt><dd>${h(j.organization)}</dd>${fairInfo(j)}${j.location ? `<dt>Location</dt><dd>${h(j.location)}</dd>` : ''}
        ${j.vacancies ? `<dt>Vacancies</dt><dd>${j.vacancies}</dd>` : ''}<dt>Last date to apply</dt><dd>${h(fmtIST(j.last_date))}</dd>
        <dt>Registration fee</dt><dd>${j.is_paid ? `<b>${h(fmtINR(j.fee_paise))}</b> (total payable — no extra convenience fee)` : '<b>Free</b> — no payment required'}</dd>
        ${j.is_paid ? `<dt>Payment deadline</dt><dd>${h(fmtIST(j.payment_deadline))}</dd>` : ''}
        <dt>Authorisation</dt><dd>${j.gov_authorization_ref ? `Formally authorised: ${h(j.gov_authorization_ref)}` : 'Private recruitment listing — <b>not</b> a government job notification'}</dd>
      </dl></div>
      <div class="card"><h2 style="margin-top:0">Description</h2><div class="policy">${h(j.description)}</div></div>
      ${j.is_paid ? `<div class="card"><h2 style="margin-top:0">Refund policy for this job</h2><div class="policy">${h(j.refund_policy)}</div>
        ${j.payment_instructions ? `<h2>Payment instructions</h2><div class="policy">${h(j.payment_instructions)}</div>` : ''}</div>` : ''}
      ${isClosed(j) ? '<div class="flash error">Applications are closed.</div>' : isFull(j) ? '<div class="flash error">Registrations are full.</div>' : `<a class="btn primary" href="/jobs/${j.id}/apply">${isFair(j) ? 'Register now' : 'Apply now'}</a>`}`);
  });

  // ------------------------------------------------------------------ application form
  function applyForm(req, res, j, v = {}, err = '') {
    const f = (k) => h(v[k] ?? '');
    render(req, res, `Apply – ${j.title}`, `${steps(2)}<h1>Application: ${h(j.title)}</h1>${flash(err, 'error')}
      <p>${feeBlock(j)} <span class="muted">You will review everything — including the full fee — before any payment.</span></p>
      <form method="post" action="/jobs/${j.id}/apply" class="card" data-once>
        <input type="hidden" name="_csrf" value="${h(res.locals.csrfToken)}">
        <div class="row"><div><label>Full name (as per ID)</label><input type="text" name="full_name" required maxlength="100" value="${f('full_name')}"></div>
          <div><label>Date of birth</label><input type="date" name="dob" required value="${f('dob')}"></div></div>
        <div class="row"><div><label>Email</label><input type="email" name="email" required maxlength="200" value="${f('email')}"></div>
          <div><label>Mobile number <span class="hint">10 digits</span></label><input type="tel" name="phone" required pattern="[6-9][0-9]{9}" maxlength="10" value="${f('phone')}"></div>
          <div><label>Gender</label><select name="gender">${['', 'Female', 'Male', 'Other', 'Prefer not to say'].map((g) => `<option ${v.gender === g ? 'selected' : ''}>${g}</option>`).join('')}</select></div></div>
        <label>Highest qualification</label><input type="text" name="qualification" required maxlength="200" value="${f('qualification')}">
        <label>Total experience (years)</label><input type="number" name="experience_years" min="0" max="60" step="0.5" value="${f('experience_years') || 0}">
        <label>Address</label><textarea name="address" required maxlength="500">${f('address')}</textarea>
        <label class="check"><input type="checkbox" name="declaration" value="1" required> <span>I declare that the information given is true and complete.</span></label>
        <p><button class="btn primary">Continue to review</button></p>
      </form>`);
  }

  r.get('/jobs/:id/apply', (req, res) => {
    const j = openJob(req.params.id);
    if (!j || isClosed(j) || isFull(j)) return render(req, res, 'Closed', '<h1>Applications are not open</h1><p>This listing is closed or full.</p>', 404);
    applyForm(req, res, j);
  });

  r.post('/jobs/:id/apply', applyLimiter, form, csrf, async (req, res) => {
    const j = openJob(req.params.id);
    if (!j || isClosed(j) || isFull(j)) return render(req, res, 'Closed', '<h1>Applications are not open</h1><p>This listing is closed or full.</p>', 404);
    const b = req.body;
    const v = {
      full_name: String(b.full_name || '').trim().replace(/\s+/g, ' '), email: String(b.email || '').trim(), phone: String(b.phone || '').replace(/\D/g, '').slice(-10),
      dob: String(b.dob || ''), gender: ['Female', 'Male', 'Other', 'Prefer not to say'].includes(b.gender) ? b.gender : null,
      qualification: String(b.qualification || '').trim(), address: String(b.address || '').trim(), experience_years: Number(b.experience_years || 0),
    };
    const errs = [];
    if (v.full_name.length < 2 || v.full_name.length > 100) errs.push('Enter your full name.');
    if (!EMAIL_RE.test(v.email)) errs.push('Enter a valid email.');
    if (!PHONE_RE.test(v.phone)) errs.push('Enter a valid 10-digit Indian mobile number.');
    const age = (Date.now() - new Date(v.dob)) / (365.25 * 864e5);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v.dob) || !(age >= 14 && age <= 80)) errs.push('Enter a valid date of birth.');
    if (!v.qualification || v.qualification.length > 200) errs.push('Enter your qualification.');
    if (!v.address || v.address.length > 500) errs.push('Enter your address.');
    if (!(v.experience_years >= 0 && v.experience_years <= 60)) errs.push('Experience must be 0–60 years.');
    if (b.declaration !== '1') errs.push('Please accept the declaration.');
    if (errs.length) return applyForm(req, res, j, v, errs.join(' '));

    const emailNorm = v.email.toLowerCase();
    const dup = db.get('SELECT * FROM applications WHERE job_id = ? AND (email_norm = ? OR phone = ?)', j.id, emailNorm, v.phone);
    if (dup) {
      // Never reveal another person's application link on screen. Email the resume link to the registered address.
      notify('resume_link', { appId: dup.id });
      audit(db, { actor: 'candidate', action: 'DUPLICATE_APPLICATION_BLOCKED', entity: 'application', entityId: dup.id, ip: req.ip });
      return applyForm(req, res, j, v, 'An application for this job already exists with this email or mobile number. Duplicate applications are not allowed. ' +
        'We have emailed the link to continue or view that application to its registered email address.');
    }
    const t = now();
    let id;
    try {
      id = db.run(`INSERT INTO applications(token, job_id, full_name, email, email_norm, phone, dob, gender, address, qualification, experience_years,
          fee_is_paid, fee_paise, fee_currency, fee_payment_deadline, fee_refund_policy, fee_payment_instructions, stage, payment_status, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`,
        randomToken(24), j.id, v.full_name, v.email, emailNorm, v.phone, v.dob, v.gender, v.address, v.qualification, v.experience_years,
        j.is_paid, j.fee_paise, 'INR', j.is_paid ? j.payment_deadline : null, j.is_paid ? j.refund_policy : '', j.is_paid ? j.payment_instructions : '',
        j.is_paid ? 'PENDING' : 'NOT_REQUIRED', t, t).lastInsertRowid;
    } catch (e) {
      if (/UNIQUE/.test(e.message)) return applyForm(req, res, j, v, 'An application for this job already exists with this email or mobile number.');
      throw e;
    }
    audit(db, { actor: 'candidate', action: 'APPLICATION_DRAFT_CREATED', entity: 'application', entityId: id, details: { job: j.id, fee_paise: j.fee_paise, is_paid: j.is_paid }, ip: req.ip });
    const a = db.get('SELECT token FROM applications WHERE id = ?', id);
    res.redirect(303, `/a/${a.token}`);
  });

  // ------------------------------------------------------------------ review / status hub
  r.get('/a/:token', (req, res) => {
    const a = appByToken(req.params.token);
    if (!a) return render(req, res, 'Not found', '<h1>Application not found</h1>', 404);
    const j = jobOf(a);
    if (a.stage === 'submitted' || ['EXPIRED', ...PAID_STATES].includes(a.payment_status)) return statusPage(req, res, a, j);
    reviewPage(req, res, a, j, req.query.e);
  });

  function details(a, j) {
    return `<dl class="kv"><dt>Applying for</dt><dd>${h(j.title)} — ${h(j.organization)}</dd><dt>Name</dt><dd>${h(a.full_name)}</dd>
      <dt>Email</dt><dd>${h(a.email)}</dd><dt>Mobile</dt><dd>${h(a.phone)}</dd><dt>Date of birth</dt><dd>${h(a.dob)}</dd>
      <dt>Gender</dt><dd>${h(a.gender || '—')}</dd><dt>Qualification</dt><dd>${h(a.qualification)}</dd>
      <dt>Experience</dt><dd>${h(a.experience_years)} year(s)</dd><dt>Address</dt><dd>${h(a.address)}</dd></dl>`;
  }

  function reviewPage(req, res, a, j, err) {
    const s = db.settings();
    const msgs = { terms: 'Please confirm that you have read the fee and refund policy.', failed: 'Your last payment attempt failed. No money was taken for a failed attempt; you can try again.',
      expired: 'The payment deadline has passed.', gateway: 'The payment gateway is temporarily unavailable. Please try again in a few minutes.', paid: 'This application is already paid.',
      full: 'Sorry — all seats have been taken. No payment was taken for this registration.' };
    const failed = a.payment_status === 'FAILED';
    const attempted = db.get("SELECT 1 FROM payment_orders o WHERE o.application_id = ? AND o.status = 'open'", a.id);
    render(req, res, 'Review application', `${steps(3)}<h1>Review your application</h1>
      ${flash(msgs[err] || (failed ? msgs.failed : ''), err || failed ? 'error' : 'info')}
      ${attempted && !failed ? `<div class="flash info" id="status-poll" data-url="/a/${h(a.token)}/status.json" data-status="${h(a.payment_status)}">
        If you have just completed a payment, we are confirming it with the payment gateway — this page updates automatically. Please do not pay again.</div>` : ''}
      <div class="flash info">Bookmark this page to come back later: it is your private link for this application.</div>
      <div class="card">${details(a, j)}<p class="muted">Need to correct something? Contact ${h(s.contact_email)} quoting this page's link before paying.</p></div>
      ${a.fee_is_paid ? `
      <div class="card"><h2 style="margin-top:0">Step 4 · Registration fee</h2>
        <div class="fee-box"><div>Total payable</div><div class="amt">${h(fmtINR(a.fee_paise))}</div>
          <div class="muted">Registration fee for “${h(j.title)}”. This is the complete amount — no hidden or additional convenience charges are added by us.
          Pay by ${h(fmtIST(a.fee_payment_deadline))}.</div></div>
        <h2>Refund policy</h2><div class="policy">${h(a.fee_refund_policy)}</div>
        ${a.fee_payment_instructions ? `<h2>Payment instructions</h2><div class="policy">${h(a.fee_payment_instructions)}</div>` : ''}
        <p class="methods"><span>UPI</span><span>Google Pay</span><span>PhonePe</span><span>Paytm</span><span>UPI QR code</span><span>Debit card</span><span>Credit card</span><span>Net banking</span><span>Wallets</span></p>
        <form method="post" action="/a/${h(a.token)}/pay" data-once>
          <input type="hidden" name="_csrf" value="${h(res.locals.csrfToken)}">
          <label class="check"><input type="checkbox" name="accept" value="1" required> <span>I have reviewed my details, I understand the registration fee of ${h(fmtINR(a.fee_paise))} and I accept the refund policy and <a href="/terms" target="_blank">terms</a>. I understand ${h(s.site_name)} is a private recruitment platform and paying the fee does not guarantee selection.</span></label>
          <p><button class="btn primary">Pay Now ${h(fmtINR(a.fee_paise))}</button></p>
        </form></div>` : `
      <div class="card"><h2 style="margin-top:0">No fee required</h2><p>This is a free application. Submit to receive your Application ID.</p>
        <form method="post" action="/a/${h(a.token)}/submit" data-once><input type="hidden" name="_csrf" value="${h(res.locals.csrfToken)}">
          <label class="check"><input type="checkbox" name="accept" value="1" required> <span>I confirm the details above are correct and accept the <a href="/terms" target="_blank">terms</a>.</span></label>
          <p><button class="btn primary">Submit application</button></p></form></div>`}`);
  }

  // Free application: no payment step.
  r.post('/a/:token/submit', form, csrf, (req, res) => {
    const a = appByToken(req.params.token);
    if (!a) return res.sendStatus(404);
    if (a.fee_is_paid) return res.redirect(303, `/a/${a.token}`);
    if (req.body.accept !== '1') return res.redirect(303, `/a/${a.token}?e=terms`);
    let first = false;
    try { db.tx(() => {
      const cur = db.get('SELECT * FROM applications WHERE id = ?', a.id);
      if (cur.stage === 'submitted') return;
      if (payments.seatsLeft(cur.job_id) <= 0) throw Object.assign(new Error('full'), { full: true });
      first = true;
      db.run("UPDATE applications SET stage='submitted', terms_accepted_at=?, submitted_at=?, updated_at=? WHERE id=?", now(), now(), now(), a.id);
      const no = payments.issueApplicationNo(cur);
      audit(db, { actor: 'candidate', action: 'FREE_APPLICATION_SUBMITTED', entity: 'application', entityId: a.id, details: { application_no: no }, ip: req.ip });
    }); } catch (e) { if (e.full) return res.redirect(303, `/a/${a.token}?e=full`); throw e; }
    if (first) notify('free_submitted', { appId: a.id });
    res.redirect(303, `/a/${a.token}`);
  });

  // Paid application: create (or reuse) the gateway order, then open the gateway checkout.
  r.post('/a/:token/pay', payLimiter, form, csrf, async (req, res) => {
    const a = appByToken(req.params.token);
    if (!a) return res.sendStatus(404);
    if (req.body.accept !== '1' && !a.terms_accepted_at) return res.redirect(303, `/a/${a.token}?e=terms`);
    if (!a.terms_accepted_at) {
      db.run('UPDATE applications SET terms_accepted_at = ? WHERE id = ? AND terms_accepted_at IS NULL', now(), a.id);
      audit(db, { actor: 'candidate', action: 'FEE_AND_REFUND_POLICY_ACCEPTED', entity: 'application', entityId: a.id, details: { fee_paise: a.fee_paise }, ip: req.ip });
    }
    let order;
    try { order = await payments.ensureOrder(a.id, { ip: req.ip }); } catch (e) {
      const code = e instanceof PaymentError ? e.code : 'GATEWAY';
      if (code === 'ALREADY_PAID' || code === 'EXPIRED') return res.redirect(303, `/a/${a.token}`);
      return res.redirect(303, `/a/${a.token}?e=${code === 'TERMS' ? 'terms' : code === 'FULL' ? 'full' : 'gateway'}`);
    }
    return res.redirect(303, `/a/${a.token}/checkout`);
  });

  r.get('/a/:token/checkout', (req, res) => {
    const a = appByToken(req.params.token);
    if (!a) return res.sendStatus(404);
    const order = db.get("SELECT * FROM payment_orders WHERE application_id = ? AND status = 'open'", a.id);
    if (!order || PAID_STATES.includes(a.payment_status)) return res.redirect(303, `/a/${a.token}`);
    const j = jobOf(a); const s = db.settings();
    const callback = `${cfg.baseUrl}/payments/callback`;
    let action;
    if (cfg.gateway === 'emulator') {
      const q = new URLSearchParams({ key: cfg.razorpay.keyId, order_id: order.gateway_order_id, callback_url: '/payments/callback', name: s.site_name });
      action = `<a class="btn primary" href="/sandbox-gateway/checkout?${h(q.toString())}">Proceed to secure payment (${h(fmtINR(order.amount_paise))})</a>`;
    } else {
      const opts = {
        key: cfg.razorpay.keyId, order_id: order.gateway_order_id, amount: order.amount_paise, currency: order.currency,
        name: s.site_name, description: `Registration fee – ${j.title}`.slice(0, 250), callback_url: callback, redirect: true,
        prefill: { name: a.full_name, email: a.email, contact: '+91' + a.phone }, notes: { application_ref: String(a.id) },
        theme: { color: '#0b3d91' }, retry: { enabled: true },
      };
      action = `<script type="application/json" id="rzp-options">${JSON.stringify(opts).replace(/</g, '\\u003c')}</script>
        <script src="${cfg.razorpay.checkoutJs}"></script>
        <button class="btn primary" id="rzp-open">Pay ${h(fmtINR(order.amount_paise))} securely</button>`;
    }
    render(req, res, 'Secure payment', `${steps(4)}<h1>Secure payment</h1>
      <div class="card"><div class="fee-box"><div>${h(j.title)}</div><div class="amt">${h(fmtINR(order.amount_paise))}</div>
        <div class="muted">Payment reference ${h(order.receipt)}. You will be taken to the Razorpay secure checkout. Your card, UPI PIN and bank details are entered only there — never on this website.</div></div>
        <p>${action}</p>
        <p class="muted">Do not pay twice. If money was debited but this page did not update, wait a few minutes and open your application link again — we confirm every payment directly with the gateway. Any accidental duplicate payment is refunded automatically.</p>
        <p><a href="/a/${h(a.token)}">Back to review</a></p></div>`);
  });

  // Browser return from the gateway. NEVER trusted as proof of payment: it only triggers a server-side check.
  r.post('/payments/callback', payLimiter, form, async (req, res) => {
    const a = await payments.handleCheckoutCallback(req.body || {}, { ip: req.ip });
    if (!a) return render(req, res, 'Payment', '<h1>We could not match this payment</h1><p>If money was debited, please contact support with your transaction ID.</p>', 400);
    res.redirect(303, `/a/${a.token}`);
  });

  // JSON status for polling; also re-checks with the gateway (rate-limited) while pending.
  r.get('/a/:token/status.json', payLimiter, async (req, res) => {
    const a = appByToken(req.params.token);
    if (!a) return res.sendStatus(404);
    if (['PENDING', 'FAILED'].includes(a.payment_status)) {
      const o = db.get("SELECT * FROM payment_orders WHERE application_id = ? AND status = 'open'", a.id);
      if (o && (!o.last_synced_at || Date.now() - new Date(o.last_synced_at) > 5000)) { try { await payments.syncOrder(o, 'status_poll'); } catch {} }
    }
    const cur = db.get('SELECT payment_status, application_no FROM applications WHERE id = ?', a.id);
    res.json({ payment_status: cur.payment_status, label: statusLabel(cur.payment_status), application_no: cur.application_no });
  });

  function statusPage(req, res, a, j) {
    const p = successPayment(a);
    const refunds = p ? db.all('SELECT * FROM refunds WHERE payment_id = ? ORDER BY id', p.id) : [];
    const ok = a.stage === 'submitted';
    render(req, res, 'Application status', `${steps(5)}<h1>${ok ? 'Application submitted' : 'Application status'}</h1>
      ${a.payment_status === 'SUCCESS' ? flash('Payment successful. Your payment was verified directly with the payment gateway.', 'ok') : ''}
      ${a.payment_status === 'EXPIRED' ? flash('The payment deadline passed before a successful payment was received. This application was not submitted.', 'error') : ''}
      <div class="card"><dl class="kv">
        <dt>Application ID</dt><dd><b>${h(a.application_no || 'Not issued')}</b></dd>
        <dt>Job</dt><dd>${h(j.title)} — ${h(j.organization)}</dd><dt>Candidate</dt><dd>${h(a.full_name)}</dd>
        <dt>Fee</dt><dd>${a.fee_is_paid ? h(fmtINR(a.fee_paise)) : 'Free'}</dd>
        <dt>Status</dt><dd>${badge(a.payment_status, statusLabel(a.payment_status))}</dd>
        ${p ? `<dt>Receipt number</dt><dd>${h(p.receipt_no)}</dd><dt>Transaction ID</dt><dd>${h(p.gateway_payment_id)}</dd>
               <dt>Paid on</dt><dd>${h(fmtIST(p.captured_at))}</dd><dt>Method</dt><dd>${h(methodLabel(p.method, p.method_detail))}</dd>` : ''}
        ${refunds.map((x) => `<dt>Refund</dt><dd>${h(fmtINR(x.amount_paise))} — ${badge(x.status, statusLabel(x.status))} ${h(fmtIST(x.updated_at))}</dd>`).join('')}
      </dl>
      <p>${ok ? `<a class="btn primary" href="/a/${h(a.token)}/acknowledgement.pdf">Download acknowledgement (PDF)</a> ` : ''}
         ${p ? `<a class="btn" href="/a/${h(a.token)}/receipt.pdf">Download payment receipt (PDF)</a>` : ''}</p></div>
      <p class="muted">Questions or a problem with your payment? <a href="/contact">Contact support / raise a grievance</a> quoting your Application ID.</p>`);
  }

  r.get('/a/:token/receipt.pdf', async (req, res) => {
    const a = appByToken(req.params.token); if (!a) return res.sendStatus(404);
    const p = successPayment(a); if (!p) return res.sendStatus(404);
    const pdf = await docs.receiptPdf({ settings: db.settings(), payment: p, application: a, job: jobOf(a), refunds: db.all('SELECT * FROM refunds WHERE payment_id = ?', p.id) });
    res.type('application/pdf').set('Content-Disposition', `attachment; filename="receipt-${p.receipt_no}.pdf"`).send(pdf);
  });
  r.get('/a/:token/acknowledgement.pdf', async (req, res) => {
    const a = appByToken(req.params.token); if (!a || a.stage !== 'submitted') return res.sendStatus(404);
    const pdf = await docs.acknowledgementPdf({ settings: db.settings(), application: a, job: jobOf(a), payment: successPayment(a) });
    res.type('application/pdf').set('Content-Disposition', `attachment; filename="acknowledgement-${a.application_no}.pdf"`).send(pdf);
  });

  // ------------------------------------------------------------------ tracking
  r.get('/track', (req, res) => render(req, res, 'Track application', trackForm(res)));
  const trackForm = (res, err = '') => `<h1>Track your application</h1>${flash(err, 'error')}
    <form method="post" action="/track" class="card" style="max-width:520px"><input type="hidden" name="_csrf" value="${h(res.locals.csrfToken)}">
      <label>Application ID</label><input type="text" name="application_no" required placeholder="APP-2026-001-000001">
      <label>Registered email</label><input type="email" name="email" required>
      <label>Registered mobile</label><input type="tel" name="phone" required pattern="[6-9][0-9]{9}">
      <p><button class="btn primary">Find application</button></p>
      <p class="muted">Started an application but don't have an Application ID yet? Use the private link from your review page or the email we sent.</p></form>`;
  r.post('/track', trackLimiter, form, csrf, (req, res) => {
    const a = db.get('SELECT * FROM applications WHERE application_no = ? AND email_norm = ? AND phone = ?',
      String(req.body.application_no || '').trim().toUpperCase(), String(req.body.email || '').trim().toLowerCase(), String(req.body.phone || '').replace(/\D/g, '').slice(-10));
    if (!a) return render(req, res, 'Track application', trackForm(res, 'No application matches those details.'), 404);
    res.redirect(303, `/a/${a.token}`);
  });

  // ------------------------------------------------------------------ policy & grievance pages
  r.get('/refund-policy', (req, res) => {
    const s = db.settings();
    const jobs = db.all("SELECT id, title, fee_paise, refund_policy FROM jobs WHERE status='published' AND is_paid=1");
    render(req, res, 'Refund policy', `<h1>Refund policy</h1><div class="card"><p>Each paid job has its own refund policy, shown on the job page and again on the review page <b>before</b> you pay. The policy shown when you paid is the one that applies to you and is printed on your receipt.</p>
      <ul><li>Failed payments: if money was debited for a failed transaction, the bank/gateway reverses it automatically, usually within 5–7 working days.</li>
      <li>Duplicate payments for the same application are detected and refunded automatically in full.</li>
      <li>Payments started after the payment deadline are refunded automatically in full.</li>
      <li>Approved refunds are returned to the original payment method through Razorpay; banks typically take 5–7 working days.</li>
      <li>To request a refund or report a problem, raise a grievance at <a href="/contact">Contact &amp; grievances</a>. We respond within ${h(s.grievance_sla_days)} working days.</li></ul></div>
      ${jobs.map((j) => `<div class="card"><h2 style="margin-top:0">${h(j.title)} — ${h(fmtINR(j.fee_paise))}</h2><div class="policy">${h(j.refund_policy)}</div></div>`).join('')}`);
  });
  r.get('/terms', (req, res) => {
    const s = db.settings();
    render(req, res, 'Terms', `<h1>Terms of use</h1><div class="card"><ol>
      <li>${h(s.site_name)} is a privately operated recruitment platform run by ${h(s.legal_entity)}. It is not a government agency and does not represent any government department. No job is government-authorised unless a formal authorisation reference is displayed on that job.</li>
      <li>Registration fees, where charged, are for processing applications on this platform. Paying a fee does not guarantee shortlisting, interview or employment.</li>
      <li>The fee shown on the review page is the total amount payable. The fee applicable to your application is fixed when you create it and is not affected by later changes.</li>
      <li>Payments are processed by Razorpay. We do not receive or store card numbers, CVV, UPI PIN or net-banking credentials.</li>
      <li>An application is confirmed only after the payment gateway confirms a successful payment to our servers. Screenshots or bank SMS are not accepted as proof of payment.</li>
      <li>One application per candidate per job. Duplicate applications are not accepted.</li>
      <li>Refunds follow the refund policy displayed before payment. Grievances: ${h(s.grievance_officer)}, ${h(s.grievance_email)}.</li></ol></div>`);
  });
  r.get('/privacy', (req, res) => {
    const s = db.settings();
    render(req, res, 'Privacy', `<h1>Privacy</h1><div class="card"><p>We collect the details you enter in the application form to process your application and share them with the hiring organisation for the job you apply to. Payment details are handled by Razorpay; we store only the transaction ID, amount, method type and status returned by the gateway. Contact ${h(s.contact_email)} to access or correct your data.</p></div>`);
  });

  const grievanceForm = (res, s, msg = '', kind = 'info') => `<h1>Contact &amp; grievances</h1>${flash(msg, kind)}
    <div class="grid g2"><div class="card"><h2 style="margin-top:0">Contact us</h2><dl class="kv">
      <dt>Operator</dt><dd>${h(s.legal_entity)}</dd><dt>Email</dt><dd>${h(s.contact_email)}</dd><dt>Phone</dt><dd>${h(s.contact_phone)}</dd>
      <dt>Hours</dt><dd>${h(s.support_hours)}</dd><dt>Address</dt><dd>${h(s.contact_address)}</dd></dl>
      <h2>Grievance process</h2><ol><li>Submit the form with your Application ID / transaction ID. You get a ticket number immediately.</li>
      <li>Our team responds within ${h(s.grievance_sla_days)} working days.</li><li>If unresolved, escalate to the Grievance Officer: ${h(s.grievance_officer)} — ${h(s.grievance_email)}.</li>
      <li>For payment disputes you may also contact your bank or Razorpay support quoting the transaction ID.</li></ol></div>
    <form method="post" action="/contact" class="card"><input type="hidden" name="_csrf" value="${h(res.locals.csrfToken)}"><h2 style="margin-top:0">Raise a grievance</h2>
      <label>Name</label><input type="text" name="name" required maxlength="100"><label>Email</label><input type="email" name="email" required maxlength="200">
      <label>Mobile</label><input type="tel" name="phone" maxlength="10"><label>Application ID / transaction ID (if any)</label><input type="text" name="application_no" maxlength="60">
      <label>Category</label><select name="category"><option>Payment debited but application not confirmed</option><option>Refund request</option><option>Refund status</option><option>Duplicate charge</option><option>Application correction</option><option>Other</option></select>
      <label>Message</label><textarea name="message" required maxlength="3000"></textarea><p><button class="btn primary">Submit grievance</button></p></form></div>`;
  r.get('/contact', (req, res) => render(req, res, 'Contact', grievanceForm(res, db.settings())));
  r.post('/contact', trackLimiter, form, csrf, (req, res) => {
    const s = db.settings(); const b = req.body;
    if (!b.name || !EMAIL_RE.test(String(b.email || '')) || !b.message) return render(req, res, 'Contact', grievanceForm(res, s, 'Please fill name, a valid email and message.', 'error'), 400);
    const ticket = 'GRV-' + Date.now().toString(36).toUpperCase() + '-' + randomToken(3).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
    db.run('INSERT INTO grievances(ticket_no, name, email, phone, application_no, category, message, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ticket, String(b.name).slice(0, 100), String(b.email).slice(0, 200), String(b.phone || '').slice(0, 15), String(b.application_no || '').slice(0, 60), String(b.category || 'Other').slice(0, 80), String(b.message).slice(0, 3000), now(), now());
    render(req, res, 'Contact', grievanceForm(res, s, `Grievance submitted. Your ticket number is ${ticket}. We will respond within ${s.grievance_sla_days} working days.`, 'ok'));
  });

  return r;
};
