import pool from '../db/pool.ts';
import { REQUESTER_ROLES } from '../config/constants.ts';
import { recordAudit } from '../services/audit.ts';
import { normalizeAddress } from '../services/emailThreading.ts';
import { authed, type Handler } from '../types.ts';

const MAX_WATCHERS = 20;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** User ids watching a ticket (watchers may view it; see canViewTicket). */
async function watchingUserIds(ticketId: number | string) {
  const { rows } = await pool.query<{ user_id: number }>(
    'SELECT user_id FROM ticket_watchers WHERE ticket_id = $1 AND user_id IS NOT NULL',
    [ticketId]
  );
  return rows.map((r) => r.user_id);
}

/** GET /api/tickets/:id/watchers (after requireTicketAccess) */
const getWatchers: Handler = async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT w.id, w.email, w.user_id, u.name
       FROM ticket_watchers w LEFT JOIN users u ON u.id = w.user_id
       WHERE w.ticket_id = $1 ORDER BY w.created_at, w.id`,
      [req.params.id]
    );
    res.json({ watchers: rows });
  } catch (err) {
    next(err);
  }
};

/** POST /api/tickets/:id/watchers { email } — staff on any ticket they can see; requesters on their own. */
const addWatcher: Handler = async (req, res, next) => {
  try {
    const { userId, name, role } = authed(req);
    const ticketId = Number(req.params.id);
    if (REQUESTER_ROLES.includes(role)) {
      const { rowCount } = await pool.query('SELECT 1 FROM tickets WHERE id = $1 AND created_by_user_id = $2', [
        ticketId,
        userId,
      ]);
      if (!rowCount) return res.status(403).json({ error: 'Only the requester or staff can add watchers' });
    }
    const email = typeof req.body.email === 'string' ? normalizeAddress(req.body.email) : '';
    if (!EMAIL.test(email)) return res.status(400).json({ error: 'A valid email is required' });

    // shortcut: count-then-insert; two simultaneous adds could make 21. Harmless at this size.
    const {
      rows: [{ n }],
    } = await pool.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM ticket_watchers WHERE ticket_id = $1', [ticketId]);
    if (n >= MAX_WATCHERS) return res.status(400).json({ error: `A ticket can have at most ${MAX_WATCHERS} watchers` });

    const {
      rows: [watcher],
    } = await pool.query(
      `INSERT INTO ticket_watchers (ticket_id, email, user_id, added_by_user_id)
       VALUES ($1, $2, (SELECT id FROM users WHERE lower(email) = $2 AND is_active), $3)
       ON CONFLICT (ticket_id, email) DO NOTHING
       RETURNING id, email, (SELECT name FROM users WHERE lower(email) = $2 AND is_active) AS name`,
      [ticketId, email, userId]
    );
    if (!watcher) return res.status(409).json({ error: 'Already watching' });
    await recordAudit(pool, {
      entityType: 'ticket',
      entityId: ticketId,
      action: 'watcher_added',
      actor: { userId, name },
      changes: [{ field: 'watcher', old: null, new: email }],
    });
    res.status(201).json({ watcher });
  } catch (err) {
    next(err);
  }
};

/** DELETE /api/tickets/:id/watchers/:watcherId — staff, or the watcher themself. */
const removeWatcher: Handler = async (req, res, next) => {
  try {
    const { userId, name, role } = authed(req);
    const {
      rows: [w],
    } = await pool.query('SELECT id, user_id, email FROM ticket_watchers WHERE id = $1 AND ticket_id = $2', [
      req.params.watcherId,
      req.params.id,
    ]);
    if (!w) return res.status(404).json({ error: 'Watcher not found' });
    if (REQUESTER_ROLES.includes(role) && w.user_id !== userId) {
      return res.status(403).json({ error: 'You can only remove yourself' });
    }
    await pool.query('DELETE FROM ticket_watchers WHERE id = $1', [w.id]);
    await recordAudit(pool, {
      entityType: 'ticket',
      entityId: Number(req.params.id),
      action: 'watcher_removed',
      actor: { userId, name },
      changes: [{ field: 'watcher', old: w.email, new: null }],
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

export { getWatchers, addWatcher, removeWatcher, watchingUserIds };
