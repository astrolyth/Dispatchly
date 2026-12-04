import 'dotenv/config';
import pool from './db/pool.ts';
import { createApp } from './app.ts';
import * as emailPoller     from './services/emailPoller.ts';
import * as slaMonitor      from './services/slaMonitor.ts';
import * as scheduleManager from './services/scheduleManager.ts';
import * as autoClose       from './services/autoClose.ts';

const PORT = process.env.PORT || 3001;

// ─── Start ────────────────────────────────────────────────────────────────────

createApp().listen(PORT, async () => {
  try {
    await pool.query('SELECT 1');
    console.log(`✓ Database connected`);
  } catch (err) {
    console.error(`✗ Database connection failed: ${(err as Error).message}`);
  }
  console.log(`✓ Dispatchly API → http://localhost:${PORT}`);

  // Start background services
  slaMonitor.start();
  emailPoller.start();
  scheduleManager.start(); // auto status transitions every minute
  autoClose.start();       // hourly: close stale Resolved tickets
});
