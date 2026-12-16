'use strict';
const { h } = require('../util');

function page({ title, body, s, cfg, admin = null, nonce = '', head = '' }) {
  const sandbox = cfg.paymentMode !== 'live';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(title)} · ${h(s.site_name)}</title><link rel="stylesheet" href="/static/style.css">${head}</head><body>
${sandbox ? `<div class="sandbox-strip">SANDBOX MODE — payments are simulated (${cfg.gateway === 'emulator' ? 'local gateway emulator' : 'Razorpay test mode'}). No real money is charged.</div>` : ''}
<header class="top"><div class="wrap">
  <a class="brand" href="${admin ? '/admin' : '/'}">${h(s.site_name)}${admin ? ' <span class="tag">Admin</span>' : ''}</a>
  <nav>${admin ? `
    <a href="/admin/payments">Payments</a><a href="/admin/jobs">Jobs</a><a href="/admin/applications">Applications</a>
    <a href="/admin/refunds">Refunds</a><a href="/admin/grievances">Grievances</a><a href="/admin/audit">Audit log</a>
    <a href="/admin/settings">Settings</a>
    <form method="post" action="/admin/logout" class="inline"><input type="hidden" name="_csrf" value="${h(admin.csrf)}"><button class="linkbtn">Log out</button></form>` : `
    <a href="/">Jobs</a><a href="/track">Track application</a><a href="/refund-policy">Refund policy</a><a href="/contact">Contact &amp; grievances</a>`}
  </nav></div></header>
<main class="wrap">${body}</main>
<footer class="foot"><div class="wrap">
  <p><b>Disclosure:</b> ${h(s.site_name)} is a <b>privately operated recruitment platform</b> run by ${h(s.legal_entity)}.
  It is not a government website, and no job listed here is government-authorised unless a formal authorisation reference is shown on that job.
  Registration fees are collected by us for processing applications; paying a fee does not guarantee selection.</p>
  <p>Contact: ${h(s.contact_email)} · ${h(s.contact_phone)} · ${h(s.support_hours)} ·
  Grievance officer: ${h(s.grievance_officer)} (${h(s.grievance_email)}) ·
  <a href="/refund-policy">Refund policy</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/contact">Grievances</a></p>
  <p class="muted">Payments are processed by Razorpay, an RBI-authorised payment aggregator. We never see or store your card number, CVV, UPI PIN or net-banking credentials.</p>
</div></footer>
${nonce ? `<script nonce="${h(nonce)}" src="/static/app.js"></script>` : ''}
</body></html>`;
}

const flash = (msg, kind = 'info') => (msg ? `<div class="flash ${kind}">${h(msg)}</div>` : '');
const badge = (status, label) => `<span class="badge st-${h(status)}">${h(label)}</span>`;

module.exports = { page, flash, badge };
