'use strict';
// Candidate notifications. If SMTP is configured, mails are sent; otherwise they are kept in the outbox
// table (visible to the admin) so nothing is lost during sandbox testing.
const { now, fmtINR, statusLabel } = require('../util');
const docs = require('./documents');

function createNotifier({ db, cfg, log = console }) {
  let transport = null;
  if (cfg.smtp) transport = require('nodemailer').createTransport(cfg.smtp);

  async function send(to, subject, body, attachments = []) {
    const id = db.run('INSERT INTO outbox(to_addr, subject, body, attachments, status, created_at) VALUES (?,?,?,?,?,?)',
      to, subject, body, JSON.stringify(attachments.map((a) => a.filename)), transport ? 'queued' : 'not_sent_no_smtp', now()).lastInsertRowid;
    if (!transport) return;
    try {
      await transport.sendMail({ from: cfg.smtp.from, to, subject, text: body, attachments });
      db.run("UPDATE outbox SET status='sent', sent_at=? WHERE id=?", now(), id);
    } catch (e) {
      db.run("UPDATE outbox SET status='failed', error=? WHERE id=?", e.message, id);
      log.error?.('mail failed', e.message);
    }
  }

  function load(appId) {
    const application = db.get('SELECT * FROM applications WHERE id = ?', appId);
    const job = db.get('SELECT * FROM jobs WHERE id = ?', application.job_id);
    return { application, job, settings: db.settings() };
  }
  const link = (a) => `${cfg.baseUrl}/a/${a.token}`;

  const handlers = {
    async payment_success({ paymentId }) {
      const payment = db.get('SELECT * FROM payments WHERE id = ?', paymentId);
      const ctx = load(payment.application_id);
      const { application: a, job, settings: s } = ctx;
      const receipt = await docs.receiptPdf({ ...ctx, payment });
      const ack = await docs.acknowledgementPdf({ ...ctx, payment });
      await send(a.email, `Payment successful – Application ${a.application_no}`,
        `Dear ${a.full_name},\n\nWe have received your registration fee of ${fmtINR(payment.amount_paise)} for "${job.title}".\n\n` +
        `Application ID: ${a.application_no}\nReceipt no.: ${payment.receipt_no}\nTransaction ID: ${payment.gateway_payment_id}\n\n` +
        `Your payment receipt and application acknowledgement are attached. You can also download them at:\n${link(a)}\n\n` +
        `${s.site_name} is a privately operated recruitment platform.\nGrievances: ${s.grievance_email}\n`,
        [{ filename: `receipt-${payment.receipt_no}.pdf`, content: receipt }, { filename: `acknowledgement-${a.application_no}.pdf`, content: ack }]);
    },
    async free_submitted({ appId }) {
      const ctx = load(appId); const { application: a, job, settings: s } = ctx;
      const ack = await docs.acknowledgementPdf(ctx);
      await send(a.email, `Application received – ${a.application_no}`,
        `Dear ${a.full_name},\n\nYour application for "${job.title}" has been received. No fee was required.\n\nApplication ID: ${a.application_no}\n` +
        `Download: ${link(a)}\n\n${s.site_name} is a privately operated recruitment platform.\n`, [{ filename: `acknowledgement-${a.application_no}.pdf`, content: ack }]);
    },
    async refund_update({ refundId }) {
      const r = db.get('SELECT * FROM refunds WHERE id = ?', refundId);
      const p = db.get('SELECT * FROM payments WHERE id = ?', r.payment_id);
      const { application: a, settings: s } = load(p.application_id);
      await send(a.email, `${statusLabel(r.status)} – ${fmtINR(r.amount_paise)}`,
        `Dear ${a.full_name},\n\nRefund of ${fmtINR(r.amount_paise)} against transaction ${p.gateway_payment_id}: ${statusLabel(r.status)}.\n` +
        (r.status === 'REFUND_COMPLETED' ? 'Refunds usually reach your account within 5–7 working days depending on your bank.\n' : `Please contact ${s.contact_email} for help.\n`) +
        `Refund reference: ${r.gateway_refund_id || '—'}\n`);
    },
    async resume_link({ appId }) {
      const { application: a, job } = load(appId);
      await send(a.email, `Continue your application – ${job.title}`,
        `Someone (hopefully you) tried to start a new application for "${job.title}" with this email/mobile.\n` +
        `You already have an application. Continue it here:\n${link(a)}\n\nIf this was not you, you can ignore this email.\n`);
    },
  };

  return async function notify(kind, data) {
    try { await handlers[kind]?.(data); } catch (e) { log.error?.('notify', kind, e.message); }
  };
}

module.exports = { createNotifier };
