'use strict';
// Consistent online backup of the SQLite database (safe while the server is running).
// Usage: npm run backup [-- <dir>]   Keeps the newest BACKUP_KEEP (default 30) files.
const fs = require('fs');
const path = require('path');
const cfg = require('../src/config').build();
const { DatabaseSync } = require('node:sqlite');

const dir = process.argv[2] || path.join(path.dirname(cfg.dbFile), 'backups');
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
const out = path.join(dir, `app-${stamp}.db`);
if (fs.existsSync(out)) fs.unlinkSync(out);
const db = new DatabaseSync(cfg.dbFile);
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
db.close();
const check = new DatabaseSync(out, { readOnly: true });
const ok = check.prepare('PRAGMA integrity_check').get().integrity_check;
check.close();
if (ok !== 'ok') { console.error('Backup integrity check FAILED:', ok); process.exit(1); }
const keep = Number(process.env.BACKUP_KEEP || 30);
const files = fs.readdirSync(dir).filter((f) => /^app-.*\.db$/.test(f)).sort();
for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.unlinkSync(path.join(dir, f));
console.log(`Backup written: ${out}`);
