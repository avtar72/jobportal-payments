'use strict';
// PDF generation: payment receipts and application acknowledgements.
const path = require('path');
const PDFDocument = require('pdfkit');
const { fmtINR, fmtIST, statusLabel, methodLabel } = require('../util');

const FONT = path.join(__dirname, '..', '..', 'assets', 'fonts', 'DejaVuSans.ttf');
const FONT_B = path.join(__dirname, '..', '..', 'assets', 'fonts', 'DejaVuSans-Bold.ttf');

function render(build) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Producer: 'jobportal-payments' } });
    doc.registerFont('R', FONT); doc.registerFont('B', FONT_B); doc.font('R');
    const chunks = []; doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    build(doc); doc.end();
  });
}

function header(doc, s, title) {
  doc.font('B').fontSize(18).fillColor('#0b3d91').text(s.site_name);
  doc.font('R').fontSize(9).fillColor('#444').text(s.legal_entity).text(s.contact_address)
    .text(`Support: ${s.contact_email} · ${s.contact_phone}`);
  doc.moveDown(0.6).moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#0b3d91').lineWidth(1.2).stroke();
  doc.moveDown(0.8).font('B').fontSize(15).fillColor('#000').text(title, { align: 'center' }).moveDown(0.8);
}

function table(doc, rows) {
  const x = 50; const w1 = 170; const w2 = 325;
  for (const [k, v] of rows) {
    const y = doc.y;
    const hgt = Math.max(doc.font('B').fontSize(10).heightOfString(k, { width: w1 - 10 }), doc.font('R').heightOfString(String(v ?? ''), { width: w2 - 10 })) + 10;
    if (y + hgt > 760) doc.addPage();
    const yy = doc.y;
    doc.rect(x, yy, w1, hgt).fillAndStroke('#f1f4fa', '#c9d2e3');
    doc.rect(x + w1, yy, w2, hgt).strokeColor('#c9d2e3').stroke();
    doc.fillColor('#222').font('B').fontSize(10).text(k, x + 5, yy + 5, { width: w1 - 10 });
    doc.font('R').text(String(v ?? ''), x + w1 + 5, yy + 5, { width: w2 - 10 });
    doc.x = x; doc.y = yy + hgt;
  }
  doc.moveDown(1);
}

function footer(doc, s) {
  doc.font('R').fontSize(8.5).fillColor('#555').text(
    `${s.site_name} is a privately operated recruitment platform run by ${s.legal_entity}. It is not a government body and is not ` +
    'affiliated with or authorised by any government department unless explicitly stated against a specific job. ' +
    `Grievances: ${s.grievance_officer}, ${s.grievance_email} (response within ${s.grievance_sla_days} working days).`, 50, doc.y, { width: 495 });
  doc.moveDown(0.5).text('This is a computer-generated document and does not require a signature.', { width: 495 });
}

function receiptPdf({ settings: s, payment, application, job, refunds = [] }) {
  return render((doc) => {
    header(doc, s, 'PAYMENT RECEIPT');
    const refunded = refunds.filter((r) => r.status === 'REFUND_COMPLETED').reduce((a, r) => a + r.amount_paise, 0);
    const rows = [
      ['Website', s.site_name],
      ['Receipt number', payment.receipt_no],
      ['Candidate name', application.full_name],
      ['Application ID', application.application_no || '—'],
      ['Job title', `${job.title} — ${job.organization}`],
      ['Registration fee', fmtINR(payment.amount_paise) + ' (total paid, no additional charges)'],
      ['Payment date', fmtIST(payment.captured_at)],
      ['Payment method', methodLabel(payment.method, payment.method_detail)],
      ['Gateway transaction ID', payment.gateway_payment_id],
      ['Payment status', statusLabel(payment.status)],
    ];
    if (payment.is_duplicate) rows.push(['Note', 'Duplicate / late payment — automatically refunded. It does not count towards the application.']);
    if (refunds.length) rows.push(['Refunds', refunds.map((r) => `${fmtINR(r.amount_paise)} — ${statusLabel(r.status)} (${fmtIST(r.updated_at)})${r.gateway_refund_id ? ' ref ' + r.gateway_refund_id : ''}`).join('\n')]);
    if (refunded) rows.push(['Net amount retained', fmtINR(payment.amount_paise - refunded)]);
    table(doc, rows);
    doc.font('B').fontSize(10).fillColor('#000').text('Refund policy (as accepted at the time of payment)');
    doc.font('R').fontSize(9).fillColor('#333').text(application.fee_refund_policy || '—', { width: 495 }).moveDown(1);
    footer(doc, s);
  });
}

function acknowledgementPdf({ settings: s, application, job, payment }) {
  return render((doc) => {
    header(doc, s, job.listing_type === 'job_fair' ? 'JOB FAIR REGISTRATION ACKNOWLEDGEMENT' : 'APPLICATION ACKNOWLEDGEMENT');
    table(doc, [
      ['Application ID', application.application_no],
      [job.listing_type === 'job_fair' ? 'Job fair' : 'Job title', job.title],
      [job.listing_type === 'job_fair' ? 'Organiser' : 'Hiring organisation', job.organization],
      ...(job.listing_type === 'job_fair'
        ? [['Event date', fmtIST(job.event_start) + (job.event_end ? ' – ' + fmtIST(job.event_end) : '')], ['Venue', job.event_venue]]
        : [['Location', job.location]]),
      ['Submitted on', fmtIST(application.submitted_at)],
      ['Candidate name', application.full_name],
      ['Email', application.email],
      ['Mobile', application.phone],
      ['Date of birth', application.dob],
      ['Gender', application.gender || '—'],
      ['Qualification', application.qualification],
      ['Experience', `${application.experience_years} year(s)`],
      ['Address', application.address],
      ['Registration fee', application.fee_is_paid ? fmtINR(application.fee_paise) : 'Free (no fee)'],
      ['Fee status', statusLabel(application.payment_status)],
      ...(payment ? [['Payment receipt no.', payment.receipt_no], ['Gateway transaction ID', payment.gateway_payment_id]] : []),
    ]);
    doc.font('R').fontSize(9.5).fillColor('#222').text(
      'Please keep this acknowledgement for your records and quote your Application ID in all communication. ' +
      'Submitting an application does not guarantee selection. Selection is made solely by the hiring organisation.', { width: 495 }).moveDown(1);
    footer(doc, s);
  });
}

module.exports = { receiptPdf, acknowledgementPdf };
