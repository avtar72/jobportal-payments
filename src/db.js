'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// Money is always stored as integer paise. Timestamps are ISO-8601 UTC strings.
const SCHEMA = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
  password_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, ip TEXT
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL, organization TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '', vacancies INTEGER, last_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','closed')),
  is_paid INTEGER NOT NULL DEFAULT 0 CHECK (is_paid IN (0,1)),
  fee_paise INTEGER NOT NULL DEFAULT 0 CHECK (fee_paise >= 0),
  payment_deadline TEXT,
  refund_policy TEXT NOT NULL DEFAULT '',
  payment_instructions TEXT NOT NULL DEFAULT '',
  gov_authorization_ref TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK ((is_paid = 0 AND fee_paise = 0) OR (is_paid = 1 AND fee_paise >= 100))
);

-- Every fee configuration a job has ever had (for audit and for explaining old applications).
CREATE TABLE IF NOT EXISTS job_fee_history (
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id),
  is_paid INTEGER NOT NULL, fee_paise INTEGER NOT NULL, payment_deadline TEXT,
  refund_policy TEXT NOT NULL, changed_by TEXT NOT NULL, changed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,              -- unguessable capability token for the candidate's links
  application_no TEXT UNIQUE,              -- public Application ID, issued only after payment success / free submit
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  full_name TEXT NOT NULL, email TEXT NOT NULL, email_norm TEXT NOT NULL, phone TEXT NOT NULL,
  dob TEXT NOT NULL, gender TEXT, address TEXT NOT NULL, qualification TEXT NOT NULL,
  experience_years REAL NOT NULL DEFAULT 0,
  -- Fee snapshot taken when the application was created. Later fee changes never alter these.
  fee_is_paid INTEGER NOT NULL, fee_paise INTEGER NOT NULL, fee_currency TEXT NOT NULL DEFAULT 'INR',
  fee_payment_deadline TEXT, fee_refund_policy TEXT NOT NULL DEFAULT '', fee_payment_instructions TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'draft' CHECK (stage IN ('draft','submitted')),
  payment_status TEXT NOT NULL CHECK (payment_status IN
    ('NOT_REQUIRED','PENDING','SUCCESS','FAILED','EXPIRED','REFUND_INITIATED','REFUND_COMPLETED','REFUND_FAILED')),
  terms_accepted_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, submitted_at TEXT,
  UNIQUE (job_id, email_norm),
  UNIQUE (job_id, phone)
);

CREATE TABLE IF NOT EXISTS payment_orders (
  id INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id),
  gateway TEXT NOT NULL, gateway_order_id TEXT NOT NULL UNIQUE,
  receipt TEXT NOT NULL UNIQUE,          -- our unique order reference sent to the gateway
  amount_paise INTEGER NOT NULL, currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','paid','expired')),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_synced_at TEXT
);
-- At most one open order per application: prevents parallel orders => duplicate charges.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_order_per_app ON payment_orders(application_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id),
  order_id INTEGER NOT NULL REFERENCES payment_orders(id),
  gateway_payment_id TEXT NOT NULL UNIQUE,   -- idempotency: one row per gateway transaction
  amount_paise INTEGER NOT NULL, currency TEXT NOT NULL,
  method TEXT, method_detail TEXT,           -- e.g. upi / "google_pay"; never card numbers
  status TEXT NOT NULL CHECK (status IN ('PENDING','SUCCESS','FAILED','REFUND_INITIATED','REFUND_COMPLETED','REFUND_FAILED')),
  is_duplicate INTEGER NOT NULL DEFAULT 0,
  error_description TEXT,
  receipt_no TEXT UNIQUE,
  gateway_created_at TEXT, captured_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- Only one successful (non-duplicate) payment per application.
CREATE UNIQUE INDEX IF NOT EXISTS one_success_per_app ON payments(application_id) WHERE is_duplicate = 0 AND status <> 'FAILED' AND status <> 'PENDING';

CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  gateway_refund_id TEXT UNIQUE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  status TEXT NOT NULL CHECK (status IN ('REQUESTING','REFUND_INITIATED','REFUND_COMPLETED','REFUND_FAILED')),
  reason TEXT NOT NULL, initiated_by TEXT NOT NULL, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY, event_id TEXT UNIQUE, event TEXT, signature_valid INTEGER NOT NULL,
  payload TEXT NOT NULL, received_at TEXT NOT NULL, processed_at TEXT, result TEXT
);

-- Append-only audit trail of every payment state change and admin action.
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  entity TEXT, entity_id TEXT, details TEXT, ip TEXT
);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY, to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
  attachments TEXT, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, sent_at TEXT
);

CREATE TABLE IF NOT EXISTS grievances (
  id INTEGER PRIMARY KEY, ticket_no TEXT NOT NULL UNIQUE, name TEXT NOT NULL, email TEXT NOT NULL,
  phone TEXT, application_no TEXT, category TEXT NOT NULL, message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
  admin_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payments_captured ON payments(captured_at);
CREATE INDEX IF NOT EXISTS idx_apps_job ON applications(job_id);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs(entity, entity_id);
`;

const DEFAULT_SETTINGS = {
  site_name: 'CareerBridge Jobs',
  legal_entity: 'CareerBridge Recruitment Services (Private)',
  contact_email: 'support@example.com',
  contact_phone: '+91-00000-00000',
  contact_address: 'Registered office address, City, State, PIN',
  grievance_officer: 'Grievance Officer Name',
  grievance_email: 'grievance@example.com',
  grievance_sla_days: '7',
  support_hours: 'Mon–Sat, 10:00–18:00 IST',
};

// Ordered, append-only schema migrations. PRAGMA user_version records how many have run.
// Never edit a shipped migration: add a new one.
const MIGRATIONS = [
  // 1: job fairs — a listing is either a job vacancy or a job fair (event) registration.
  (db) => {
    const cols = db.all('PRAGMA table_info(jobs)').map((c) => c.name);
    if (!cols.includes('listing_type')) db.exec("ALTER TABLE jobs ADD COLUMN listing_type TEXT NOT NULL DEFAULT 'job' CHECK (listing_type IN ('job','job_fair'))");
    if (!cols.includes('event_start')) db.exec('ALTER TABLE jobs ADD COLUMN event_start TEXT');
    if (!cols.includes('event_end')) db.exec('ALTER TABLE jobs ADD COLUMN event_end TEXT');
    if (!cols.includes('event_venue')) db.exec("ALTER TABLE jobs ADD COLUMN event_venue TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('capacity')) db.exec('ALTER TABLE jobs ADD COLUMN capacity INTEGER CHECK (capacity IS NULL OR capacity > 0)');
  },
];

function migrate(db) {
  const v = db.get('PRAGMA user_version').user_version;
  for (let i = v; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN IMMEDIATE');
    try { MIGRATIONS[i](db); db.exec(`PRAGMA user_version = ${i + 1}`); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw new Error(`Migration ${i + 1} failed: ${e.message}`); }
  }
}

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.exec('PRAGMA busy_timeout = 5000');
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);

  // Small helpers around node:sqlite.
  db.get = (sql, ...p) => db.prepare(sql).get(...p);
  db.all = (sql, ...p) => db.prepare(sql).all(...p);
  db.run = (sql, ...p) => db.prepare(sql).run(...p);
  let depth = 0;
  db.tx = (fn) => {
    // Re-entrant transaction (nested calls use savepoints). Synchronous only: no awaits inside.
    const sp = `sp${depth}`;
    db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    depth++;
    try {
      const r = fn();
      depth--;
      db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
      return r;
    } catch (e) {
      depth--;
      db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  };
  migrate(db);
  db.settings = () => Object.fromEntries(db.all('SELECT key, value FROM settings').map((r) => [r.key, r.value]));
  return db;
}

module.exports = { open };
