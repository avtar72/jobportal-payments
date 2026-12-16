'use strict';
const ExcelJS = require('exceljs');
const { istDayStartIso, istToday, istMonthStart, addDays, neutralizeFormula, statusLabel, methodLabel, fmtIST, paiseToRupeesStr } = require('../util');

const PAID = "('SUCCESS','REFUND_INITIATED','REFUND_COMPLETED','REFUND_FAILED')";

function dashboardStats(db) {
  const today = istDayStartIso(istToday());
  const month = istDayStartIso(istMonthStart());
  const sum = (where, ...p) => db.get(`SELECT COALESCE(SUM(amount_paise),0) s, COUNT(*) n FROM payments WHERE status IN ${PAID} ${where}`, ...p);
  const refundAgg = db.all('SELECT status, COUNT(*) n, COALESCE(SUM(amount_paise),0) s FROM refunds GROUP BY status');
  const r = Object.fromEntries(refundAgg.map((x) => [x.status, x]));
  const refundedDone = r.REFUND_COMPLETED?.s || 0;
  const appCount = (st) => db.get('SELECT COUNT(*) n FROM applications WHERE payment_status = ?', st).n;
  return {
    gross: sum('').s,
    refunded: refundedDone,
    net: sum('').s - refundedDone,
    today: sum('AND captured_at >= ?', today),
    month: sum('AND captured_at >= ?', month),
    successful: db.get(`SELECT COUNT(*) n FROM payments WHERE status IN ${PAID} AND is_duplicate = 0`).n,
    duplicates: db.get(`SELECT COUNT(*) n FROM payments WHERE is_duplicate = 1`).n,
    pending: appCount('PENDING'),
    failedApps: appCount('FAILED'),
    failedAttempts: db.get("SELECT COUNT(*) n FROM payments WHERE status = 'FAILED'").n,
    expired: appCount('EXPIRED'),
    free: appCount('NOT_REQUIRED'),
    refunds: {
      initiated: (r.REQUESTING?.n || 0) + (r.REFUND_INITIATED?.n || 0), initiatedAmt: (r.REQUESTING?.s || 0) + (r.REFUND_INITIATED?.s || 0),
      completed: r.REFUND_COMPLETED?.n || 0, completedAmt: refundedDone,
      failed: r.REFUND_FAILED?.n || 0, failedAmt: r.REFUND_FAILED?.s || 0,
    },
  };
}

function jobRevenue(db) {
  return db.all(`
    SELECT j.id, j.title, j.organization, j.is_paid, j.fee_paise, j.status,
      (SELECT COUNT(*) FROM applications a WHERE a.job_id = j.id) AS applications,
      (SELECT COUNT(*) FROM applications a WHERE a.job_id = j.id AND a.stage = 'submitted') AS submitted,
      (SELECT COUNT(*) FROM payments p JOIN applications a ON a.id = p.application_id WHERE a.job_id = j.id AND p.status IN ${PAID} AND p.is_duplicate = 0) AS paid_count,
      (SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p JOIN applications a ON a.id = p.application_id WHERE a.job_id = j.id AND p.status IN ${PAID}) AS gross,
      (SELECT COALESCE(SUM(r.amount_paise),0) FROM refunds r JOIN payments p ON p.id = r.payment_id JOIN applications a ON a.id = p.application_id WHERE a.job_id = j.id AND r.status = 'REFUND_COMPLETED') AS refunded
    FROM jobs j ORDER BY gross DESC, j.id DESC`).map((x) => ({ ...x, net: x.gross - x.refunded }));
}

// Unified transaction history: every payment attempt, plus orders that never received an attempt.
const TXN_SQL = `
  SELECT * FROM (
    SELECT 'payment' AS kind, p.id AS id, p.gateway_payment_id AS txn_id, o.gateway_order_id AS order_id, o.receipt AS order_ref,
      a.id AS app_pk, a.token AS app_token, a.application_no, a.full_name, a.email, a.phone, j.id AS job_id, j.title AS job_title,
      p.amount_paise, p.method, p.method_detail, p.status, p.is_duplicate, p.receipt_no, p.error_description,
      COALESCE(p.captured_at, p.created_at) AS at,
      (SELECT COALESCE(SUM(r.amount_paise),0) FROM refunds r WHERE r.payment_id = p.id AND r.status = 'REFUND_COMPLETED') AS refunded
    FROM payments p JOIN applications a ON a.id = p.application_id JOIN jobs j ON j.id = a.job_id JOIN payment_orders o ON o.id = p.order_id
    UNION ALL
    SELECT 'order', o.id, NULL, o.gateway_order_id, o.receipt, a.id, a.token, a.application_no, a.full_name, a.email, a.phone, j.id, j.title,
      o.amount_paise, NULL, NULL, CASE WHEN o.status = 'open' THEN 'PENDING' ELSE 'EXPIRED' END, 0, NULL, NULL, o.created_at, 0
    FROM payment_orders o JOIN applications a ON a.id = o.application_id JOIN jobs j ON j.id = a.job_id
    WHERE NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id)
  ) t`;

function txnFilter(f) {
  const w = []; const p = [];
  if (f.q) {
    const q = String(f.q).trim().slice(0, 100);
    w.push('(txn_id = ? OR order_id = ? OR application_no = ? OR receipt_no = ? OR full_name LIKE ? OR email LIKE ?)');
    p.push(q, q, q.toUpperCase(), q.toUpperCase(), `%${q}%`, `%${q}%`);
  }
  if (f.txn) { w.push('txn_id = ?'); p.push(String(f.txn).trim()); }
  if (f.name) { w.push('full_name LIKE ?'); p.push(`%${String(f.name).trim()}%`); }
  if (f.app) { w.push('application_no = ?'); p.push(String(f.app).trim().toUpperCase()); }
  if (f.job) { w.push('job_id = ?'); p.push(Number(f.job)); }
  if (f.status) { w.push('status = ?'); p.push(String(f.status)); }
  if (f.from && /^\d{4}-\d{2}-\d{2}$/.test(f.from)) { w.push('at >= ?'); p.push(istDayStartIso(f.from)); }
  if (f.to && /^\d{4}-\d{2}-\d{2}$/.test(f.to)) { w.push('at < ?'); p.push(istDayStartIso(addDays(f.to, 1))); }
  return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', params: p };
}

function transactions(db, f = {}, { limit = 50, offset = 0 } = {}) {
  const { where, params } = txnFilter(f);
  const total = db.get(`SELECT COUNT(*) n FROM (${TXN_SQL} ${where})`, ...params).n;
  const rows = db.all(`${TXN_SQL} ${where} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`, ...params, limit, offset);
  return { total, rows };
}

const COLUMNS = [
  ['Date (IST)', (r) => fmtIST(r.at)], ['Transaction ID', (r) => r.txn_id || ''], ['Order ID', (r) => r.order_id], ['Receipt No', (r) => r.receipt_no || ''],
  ['Application ID', (r) => r.application_no || ''], ['Candidate', (r) => r.full_name], ['Email', (r) => r.email], ['Mobile', (r) => r.phone],
  ['Job', (r) => r.job_title], ['Amount (INR)', (r) => Number(paiseToRupeesStr(r.amount_paise))], ['Refunded (INR)', (r) => Number(paiseToRupeesStr(r.refunded))],
  ['Method', (r) => methodLabel(r.method, r.method_detail)], ['Status', (r) => statusLabel(r.status) + (r.is_duplicate ? ' (duplicate – auto refund)' : '')],
  ['Failure reason', (r) => r.error_description || ''],
];

function exportRows(db, f) { return transactions(db, f, { limit: 100000, offset: 0 }).rows; }

function toCsv(rows) {
  const esc = (v) => { const s = String(neutralizeFormula(v ?? '')); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [COLUMNS.map((c) => esc(c[0])).join(',')];
  for (const r of rows) lines.push(COLUMNS.map((c) => esc(c[1](r))).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

async function toXlsx(rows, stats, jobs) {
  const wb = new ExcelJS.Workbook(); wb.creator = 'jobportal-payments'; wb.created = new Date();
  const ws = wb.addWorksheet('Transactions');
  ws.columns = COLUMNS.map(([header]) => ({ header, width: Math.max(14, header.length + 4) }));
  for (const r of rows) ws.addRow(COLUMNS.map((c) => neutralizeFormula(c[1](r))));
  ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: 'A1', to: { row: 1, column: COLUMNS.length } };
  const s = wb.addWorksheet('Summary');
  s.addRows([['Metric', 'Value'], ['Gross collections (INR)', stats.gross / 100], ['Refunds completed (INR)', stats.refunded / 100], ['Net collections (INR)', stats.net / 100],
    ['Today (INR)', stats.today.s / 100], ['This month (INR)', stats.month.s / 100], ['Successful payments', stats.successful], ['Pending', stats.pending],
    ['Failed attempts', stats.failedAttempts], ['Expired', stats.expired], ['Generated at', fmtIST(new Date().toISOString())]]);
  s.getRow(1).font = { bold: true }; s.getColumn(1).width = 28; s.getColumn(2).width = 22;
  const jw = wb.addWorksheet('Job-wise revenue');
  jw.addRow(['Job', 'Organisation', 'Current fee (INR)', 'Applications', 'Paid', 'Gross (INR)', 'Refunded (INR)', 'Net (INR)']);
  for (const j of jobs) jw.addRow([neutralizeFormula(j.title), neutralizeFormula(j.organization), j.is_paid ? j.fee_paise / 100 : 0, j.applications, j.paid_count, j.gross / 100, j.refunded / 100, j.net / 100]);
  jw.getRow(1).font = { bold: true }; jw.columns.forEach((c) => (c.width = 18));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { dashboardStats, jobRevenue, transactions, exportRows, toCsv, toXlsx };
