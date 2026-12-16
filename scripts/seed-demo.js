'use strict';
// Seeds four example jobs (Free, ₹100, ₹200, ₹500). These are configurable examples, not fixed fees.
const cfg = require('../src/config').build();
const db = require('../src/db').open(cfg.dbFile);
const { now } = require('../src/util');

if (db.get('SELECT 1 FROM jobs LIMIT 1')) { console.log('Jobs already exist; nothing seeded.'); process.exit(0); }
const inDays = (d) => new Date(Date.now() + d * 864e5).toISOString();
const policy = 'The registration fee is refundable in full if (a) the job posting is cancelled by us or the employer, or (b) you were charged more than once. ' +
  'Requests made within 7 days of payment and before the application deadline are refunded in full on request. Otherwise the fee is non-refundable. Refunds go back to the original payment method within 5–7 working days.';
const jobs = [
  ['Customer Support Associate', 'Acme Services Pvt Ltd', 'Bengaluru', 0, 0],
  ['Data Entry Operator', 'Bright Data Solutions LLP', 'Pune', 1, 10000],
  ['Junior Accountant', 'Ledger & Co. Chartered Accountants', 'Chennai', 1, 20000],
  ['Software Engineer – Backend', 'Nimbus Technologies Pvt Ltd', 'Hyderabad (Hybrid)', 1, 50000],
];
for (const [title, org, loc, paid, fee] of jobs) {
  const t = now();
  const id = db.run(`INSERT INTO jobs(title, organization, location, description, vacancies, last_date, status, is_paid, fee_paise, payment_deadline, refund_policy, payment_instructions, created_at, updated_at)
    VALUES (?,?,?,?,?,?,'published',?,?,?,?,?,?,?)`, title, org, loc,
  `${title} at ${org}, ${loc}. This is a private-sector vacancy listed on behalf of the employer.\n\nResponsibilities and eligibility are described by the employer.`,
  5, inDays(30), paid, fee, paid ? inDays(30) : null, paid ? policy : '',
  paid ? 'Pay online via UPI (Google Pay, PhonePe, Paytm, any UPI app or QR code), debit/credit card, net banking or wallet. Do not pay anyone by cash or personal UPI ID. Your application is confirmed only after the gateway confirms payment.' : '', t, t).lastInsertRowid;
  db.run('INSERT INTO job_fee_history(job_id, is_paid, fee_paise, payment_deadline, refund_policy, changed_by, changed_at) VALUES (?,?,?,?,?,?,?)', id, paid, fee, paid ? inDays(30) : null, paid ? policy : '', 'seed', t);
}
{
  const t = now(); const start = inDays(21);
  const id = db.run(`INSERT INTO jobs(title, organization, location, description, last_date, status, is_paid, fee_paise, payment_deadline, refund_policy, payment_instructions,
      listing_type, event_start, event_end, event_venue, capacity, created_at, updated_at)
    VALUES (?,?,?,?,?,'published',1,?,?,?,?,'job_fair',?,?,?,?,?,?)`,
  'Pune Mega Job Fair 2027', 'CareerBridge Jobs (organiser)', 'Pune',
  'One-day walk-in job fair with 40+ private-sector employers. Bring 3 copies of your CV and a photo ID. Registration confirms your entry slot.',
  inDays(19), 15000, inDays(19), policy, 'Pay online only. Your registration is confirmed after the gateway confirms payment; show your acknowledgement PDF at the venue.',
  start, new Date(new Date(start).getTime() + 8 * 3600e3).toISOString(), 'Exhibition Hall A, Shivajinagar, Pune 411005', 500, t, t).lastInsertRowid;
  db.run('INSERT INTO job_fee_history(job_id, is_paid, fee_paise, payment_deadline, refund_policy, changed_by, changed_at) VALUES (?,?,?,?,?,?,?)', id, 1, 15000, inDays(19), policy, 'seed', t);
}
console.log('Seeded 4 example jobs and 1 job fair.');
