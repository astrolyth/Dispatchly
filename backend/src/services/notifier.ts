/**
 * Unified Notifier
 *
 * Single source of truth for all notifications in Dispatchly.
 * Each call:
 *   1. Inserts an in-app notification row (notifications table)
 *   2. Looks up the user's email and sends an SMTP email (if SMTP configured)
 *
 * Usage — replace all direct pool.query('INSERT INTO notifications…') calls:
 *
 *   import { notify, notifyMany } from '../services/notifier.ts';
 *   await notify(userId, ticketId, 'ticket_updated', 'Your ticket was resolved');
 *   await notifyMany([uid1, uid2], ticketId, 'sla_breached', 'SLA breached!');
 */

import pool from '../db/pool.ts';
import { sendNotificationEmail } from './emailNotifier.ts';

/**
 * Notify a single user — in-app + email.
 *
 * @param {number|null} userId
 * @param {number|null} ticketId  (null for non-ticket notifications like changes)
 * @param {string}      type      Notification type key
 * @param {string}      message   Human-readable message
 */
async function notify(
  userId: number | null | undefined,
  ticketId: number | null,
  type: string,
  message: string
) {
  if (!userId) return;

  try {
    // 1 ── In-app notification
    await pool.query(
      `INSERT INTO notifications (user_id, ticket_id, type, message)
       VALUES ($1, $2, $3, $4)`,
      [userId, ticketId, type, message]
    );

    // 2 ── Email notification (non-blocking lookup)
    const { rows } = await pool.query<{ email: string; name: string }>(
      `SELECT email, name FROM users WHERE id = $1 AND is_active = TRUE`,
      [userId]
    );
    if (!rows.length) return;

    const { email, name } = rows[0];

    // Look up ticket title for richer email subject/body
    let ticketTitle: string | null = null;
    if (ticketId) {
      const { rows: tRows } = await pool.query<{ title: string }>(
        'SELECT title FROM tickets WHERE id = $1',
        [ticketId]
      );
      ticketTitle = tRows[0]?.title ?? null;
    }

    // Fire-and-forget email (errors are caught inside sendNotificationEmail)
    sendNotificationEmail({ toEmail: email, toName: name, type, message, ticketId, ticketTitle });
  } catch (err) {
    // In-app notification failure is non-fatal
    console.error('[Notifier] Error:', (err as Error).message);
  }
}

/**
 * Notify multiple users at once.
 */
async function notifyMany(
  userIds: (number | null)[] | null | undefined,
  ticketId: number | null,
  type: string,
  message: string
) {
  if (!userIds?.length) return;
  await Promise.all(userIds.map((uid) => notify(uid, ticketId, type, message)));
}

/** Ids of active admins and managers: the default audience for approvals and escalations. */
async function managerIds() {
  const { rows } = await pool.query<{ id: number }>(
    `SELECT id FROM users WHERE role IN ('admin','manager') AND is_active = TRUE`
  );
  return rows.map((r) => r.id);
}

/** A title cut to `max` characters for notification text. */
const shortTitle = (title: string, max = 60) => title.slice(0, max) + (title.length > max ? '…' : '');

export { notify, notifyMany, managerIds, shortTitle };
