'use strict';
const { createApp } = require('./app');

const ctx = createApp();
const { app, cfg, db } = ctx;
if (cfg.schedulerEnabled) ctx.startScheduler(60000);

const server = app.listen(cfg.port, () => {
  console.log(`Listening on ${cfg.baseUrl}  (payment mode: ${cfg.paymentMode.toUpperCase()}, gateway: ${cfg.gateway})`);
  if (cfg.paymentMode !== 'live') console.log('SANDBOX: no real money will be charged.');
  if (!db.get('SELECT 1 FROM admins LIMIT 1')) console.log('No admin exists yet. Run: npm run create-admin -- <email> <name>');
});
server.headersTimeout = 30000;
server.requestTimeout = 60000;

// Graceful shutdown: stop taking requests, let in-flight payment calls finish, then close the DB cleanly.
let stopping = false;
function shutdown(sig) {
  if (stopping) return; stopping = true;
  console.log(`${sig} received, shutting down…`);
  ctx.stop();
  server.close(() => { try { db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(1), 15000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
