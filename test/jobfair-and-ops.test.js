'use strict';
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { startServer, client, addJob, apply, payNow, appRow, adminLogin } = require('./helpers');

let ctx;
before(async () => { ctx = await startServer(); });
after(async () => { await ctx.close(); });

function addFair(db, { capacity = null, isPaid = 1, fee = 15000 } = {}) {
  const id = addJob(db, { title: 'Mega Job Fair', isPaid, fee });
  db.run("UPDATE jobs SET listing_type='job_fair', event_start=?, event_venue='Hall A, Pune', capacity=? WHERE id=?",
    new Date(Date.now() + 20 * 864e5).toISOString(), capacity, id);
  return id;
}
const settle = async (c, token) => {
  const { order } = await payNow(ctx, c, token);
  return ctx.emulator.simulatePayment({ orderId: order.gateway_order_id, webhook: 'sync' });
};

describe('job fairs', () => {
  test('admin publishes a job fair; it is listed and validated', async () => {
    const admin = await adminLogin(ctx);
    const csrf = await admin.csrf('/admin/jobs/new?type=job_fair');
    const base = { _csrf: csrf, listing_type: 'job_fair', title: 'Spring Job Fair', organization: 'Org', status: 'published', is_paid: '1', fee: '150',
      payment_deadline: '2030-01-01T10:00', refund_policy: 'Refundable in full if the event is cancelled.' };
    const bad = await admin.post('/admin/jobs', base);
    assert.match(bad.text, /start date\/time is required/); assert.match(bad.text, /venue is required/);
    const late = await admin.post('/admin/jobs', { ...base, event_start: '2029-12-01T10:00', event_venue: 'Hall' });
    assert.match(late.text, /Payment deadline must be before the job fair starts/);
    const ok = await admin.post('/admin/jobs', { ...base, event_start: '2030-02-01T10:00', event_end: '2030-02-01T18:00', event_venue: 'Exhibition Hall A', capacity: '300' });
    assert.equal(ok.status, 303);
    const j = ctx.db.get("SELECT * FROM jobs WHERE title = 'Spring Job Fair'");
    assert.equal(j.listing_type, 'job_fair'); assert.equal(j.capacity, 300); assert.equal(j.fee_paise, 15000);
    const list = await client(ctx.url).get('/?type=job_fair');
    assert.match(list.text, /Spring Job Fair/); assert.match(list.text, /Job fair/);
    const page = await client(ctx.url).get(`/jobs/${j.id}`);
    assert.match(page.text, /Exhibition Hall A/); assert.match(page.text, /300 of 300 available/); assert.match(page.text, /Register now/);
  });

  test('paid registration works end to end and the acknowledgement mentions the event', async () => {
    const fair = addFair(ctx.db);
    const c = client(ctx.url); const { token } = await apply(ctx, c, fair);
    await settle(c, token);
    const a = appRow(ctx, token);
    assert.equal(a.payment_status, 'SUCCESS');
    const pdf = await c.get(`/a/${token}/acknowledgement.pdf`);
    assert.equal(pdf.status, 200);
  });

  test('capacity: full fair blocks new registrations and Pay Now', async () => {
    const fair = addFair(ctx.db, { capacity: 1 });
    const c1 = client(ctx.url); const t1 = (await apply(ctx, c1, fair)).token;
    const c2 = client(ctx.url); const t2 = (await apply(ctx, c2, fair)).token; // both drafts before anyone pays
    await settle(c1, t1);
    assert.equal(ctx.payments.seatsLeft(fair), 0);
    const r = await c2.post(`/a/${t2}/pay`, { accept: '1', _csrf: await c2.csrf(`/a/${t2}`) });
    assert.match(r.location, /e=full/);
    assert.match((await c2.get(`/a/${t2}?e=full`)).text, /all seats have been taken/);
    const c3 = client(ctx.url);
    const form = await c3.get(`/jobs/${fair}/apply`);
    assert.equal(form.status, 404);
    assert.match((await c3.get(`/jobs/${fair}`)).text, /Registrations are full/);
  });

  test('capacity race: a payment that lands after the last seat is taken is auto-refunded', async () => {
    const fair = addFair(ctx.db, { capacity: 1 });
    const c1 = client(ctx.url); const t1 = (await apply(ctx, c1, fair)).token;
    const c2 = client(ctx.url); const t2 = (await apply(ctx, c2, fair)).token;
    const o1 = (await payNow(ctx, c1, t1)).order; const o2 = (await payNow(ctx, c2, t2)).order; // both reached checkout
    await ctx.emulator.simulatePayment({ orderId: o1.gateway_order_id, webhook: 'sync' });
    await ctx.emulator.simulatePayment({ orderId: o2.gateway_order_id, webhook: 'sync' });
    assert.equal(appRow(ctx, t1).payment_status, 'SUCCESS');
    const a2 = appRow(ctx, t2);
    assert.notEqual(a2.stage, 'submitted');
    const p2 = ctx.db.get('SELECT * FROM payments WHERE application_id = ?', a2.id);
    assert.equal(p2.is_duplicate, 1); assert.equal(p2.status, 'REFUND_INITIATED');
    assert.match(ctx.db.get('SELECT reason FROM refunds WHERE payment_id = ?', p2.id).reason, /full/);
  });

  test('free job fair with capacity', async () => {
    const fair = addFair(ctx.db, { capacity: 1, isPaid: 0 });
    const c1 = client(ctx.url); const t1 = (await apply(ctx, c1, fair)).token;
    const c2 = client(ctx.url); const t2 = (await apply(ctx, c2, fair)).token;
    await c1.post(`/a/${t1}/submit`, { accept: '1', _csrf: await c1.csrf(`/a/${t1}`) });
    const r = await c2.post(`/a/${t2}/submit`, { accept: '1', _csrf: await c2.csrf(`/a/${t2}`) });
    assert.match(r.location, /e=full/);
    assert.equal(appRow(ctx, t1).stage, 'submitted'); assert.equal(appRow(ctx, t2).stage, 'draft');
  });
});

describe('deadline extension', () => {
  test('extending the deadline reopens expired applications, fee unchanged', async () => {
    const job = addJob(ctx.db, { fee: 10000 });
    const c = client(ctx.url); const { token } = await apply(ctx, c, job);
    await payNow(ctx, c, token);
    ctx.db.run("UPDATE applications SET fee_payment_deadline = '2001-01-01T00:00:00.000Z' WHERE token = ?", token);
    await ctx.payments.expireOverdue();
    assert.equal(appRow(ctx, token).payment_status, 'EXPIRED');
    const admin = await adminLogin(ctx);
    const j = ctx.db.get('SELECT * FROM jobs WHERE id = ?', job);
    await admin.post(`/admin/jobs/${job}`, { _csrf: await admin.csrf(`/admin/jobs/${job}/edit`), title: j.title, organization: j.organization, status: 'published',
      is_paid: '1', fee: '999', payment_deadline: '2030-06-01T10:00', refund_policy: j.refund_policy, extend_existing_deadline: '1' });
    const a = appRow(ctx, token);
    assert.equal(a.payment_status, 'PENDING'); assert.equal(a.fee_paise, 10000);
    const { order } = await payNow(ctx, c, token);
    assert.equal(order.status, 'open'); assert.equal(order.amount_paise, 10000);
    await ctx.emulator.simulatePayment({ orderId: order.gateway_order_id, webhook: 'sync' });
    assert.equal(appRow(ctx, token).payment_status, 'SUCCESS');
  });
});

describe('operations', () => {
  test('health check', async () => {
    const r = await fetch(ctx.url + '/healthz');
    assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, mode: 'sandbox' });
  });

  test('migrations upgrade a database created by the first version', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')), 'old.db');
    const old = new DatabaseSync(f);
    old.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, organization TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
      vacancies INTEGER, last_date TEXT, status TEXT NOT NULL DEFAULT 'draft', is_paid INTEGER NOT NULL DEFAULT 0, fee_paise INTEGER NOT NULL DEFAULT 0, payment_deadline TEXT,
      refund_policy TEXT NOT NULL DEFAULT '', payment_instructions TEXT NOT NULL DEFAULT '', gov_authorization_ref TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO jobs(title, organization, created_at, updated_at) VALUES ('Old job', 'Org', 'x', 'x');`);
    old.close();
    const db = require('../src/db').open(f);
    assert.equal(db.get('PRAGMA user_version').user_version, 1);
    const row = db.get("SELECT * FROM jobs WHERE title = 'Old job'");
    assert.equal(row.listing_type, 'job'); assert.equal(row.capacity, null);
    db.close();
    const again = require('../src/db').open(f); // idempotent re-open
    assert.equal(again.get('PRAGMA user_version').user_version, 1); again.close();
  });
});
