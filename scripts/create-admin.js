'use strict';
// Usage: npm run create-admin -- admin@example.com "Admin Name"   (password is prompted, or ADMIN_PASSWORD env)
const readline = require('readline');
const cfg = require('../src/config').build();
const db = require('../src/db').open(cfg.dbFile);
const { hashPassword, now, audit } = require('../src/util');

const [email, name = 'Administrator'] = process.argv.slice(2);
if (!email) { console.error('Usage: npm run create-admin -- <email> [name]'); process.exit(1); }

async function getPassword() {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question('Password (min 12 chars): ', (a) => { rl.close(); r(a); }));
}
getPassword().then((pw) => {
  if (!pw || pw.length < 12) { console.error('Password must be at least 12 characters.'); process.exit(1); }
  db.run('INSERT INTO admins(email, name, password_hash, created_at) VALUES (?,?,?,?) ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash, name = excluded.name',
    email, name, hashPassword(pw), now());
  audit(db, { actor: 'cli', action: 'ADMIN_CREATED_OR_RESET', details: { email } });
  console.log(`Admin ${email} saved.`);
});
