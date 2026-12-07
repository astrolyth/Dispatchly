// Hourly: close Resolved tickets nobody reopened within AUTO_CLOSE_DAYS (default 7).
import cron from 'node-cron';
import pool from '../db/pool.ts';
import { withTransaction } from '../db/tx.ts';
import { notifyTicketChanges, updateTicketFields, type Actor } from './ticketUpdates.ts';

// Admin role only so the service accepts the status field; the audit row says 'System'.
const SYSTEM: Actor = { userId: null, name: 'System', role: 'admin' };

const autoCloseDays = () => Number(process.env.AUTO_CLOSE_DAYS) || 7;
const STALE = `status = 'Resolved' AND resolved_at < $1::timestamptz - make_interval(days => $2)`;

/** Returns how many tickets were closed. */
async function runAutoClose(now = new Date()) {
  const days = autoCloseDays();
  const { rows } = await pool.query<{ id: number }>(`SELECT id FROM tickets WHERE ${STALE}`, [now, days]);
  let closed = 0;
  for (const { id } of rows) {
    const result = await withTransaction(async (client) => {
      // Re-check under the row lock: a reopen (or another process) may have got there first.
      const { rowCount } = await client.query(`SELECT 1 FROM tickets WHERE id = $3 AND ${STALE} FOR UPDATE`, [
        now,
        days,
        id,
      ]);
      return rowCount ? updateTicketFields(client, SYSTEM, id, { status: 'Closed' }, 'auto_closed') : null;
    });
    if (result) {
      closed++;
      await notifyTicketChanges(result.before, result.after, SYSTEM).catch((err) =>
        console.error('[AutoClose] notify failed:', err.message)
      );
    }
  }
  return closed;
}

function start() {
  cron.schedule('0 * * * *', () => {
    runAutoClose()
      .then((n) => n && console.log(`[AutoClose] Closed ${n} resolved ticket(s)`))
      .catch((err) => console.error('[AutoClose] error:', err.message));
  });
}

export { runAutoClose, start, autoCloseDays };
