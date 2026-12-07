import pool from '../db/pool.ts';
import { REQUESTER_ROLES } from '../config/constants.ts';
import { authed, type Handler } from '../types.ts';

// What a requester may see of their own ticket's history: no internal notes, no internal fields.
const REQUESTER_ACTIONS = ['created', 'updated', 'commented', 'approved', 'rejected', 'auto_closed'];
const REQUESTER_FIELDS = ['status', 'priority', 'assigned_to_user_id'];

/** GET /api/tickets/:id/history (after requireTicketAccess) — oldest first. */
const getTicketHistory: Handler = async (req, res, next) => {
  try {
    const requester = REQUESTER_ROLES.includes(authed(req).role);
    const { rows } = await pool.query(
      `SELECT id, action, field, old_value, new_value, actor_user_id, actor_name, created_at
       FROM audit_events
       WHERE entity_type = 'ticket' AND entity_id = $1
         AND (NOT $2::boolean OR (
           action = ANY($3)
           AND (action <> 'updated' OR field = ANY($4))
           AND NOT (action = 'commented' AND new_value = 'internal')))
       ORDER BY created_at, id`,
      [req.params.id, requester, REQUESTER_ACTIONS, REQUESTER_FIELDS]
    );
    res.json({ events: rows });
  } catch (err) {
    next(err);
  }
};

const int = (v: unknown) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);
const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null);

/** GET /api/audit?entity_type&entity_id&actor_user_id&action&from&to&page&limit (admin) — newest first. */
const getAuditLog: Handler = async (req, res, next) => {
  try {
    const q = req.query;
    const where: string[] = [];
    const values: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      values.push(v);
      where.push(sql.replace('?', `$${values.length}`));
    };
    for (const [key, parse] of [
      ['entity_id', int],
      ['actor_user_id', int],
      ['from', day],
      ['to', day],
    ] as const) {
      if (q[key] !== undefined && parse(q[key]) === null) {
        return res.status(400).json({ error: `Invalid ${key}` });
      }
    }
    if (q.entity_type) add('entity_type = ?', String(q.entity_type));
    if (q.entity_id) add('entity_id = ?', int(q.entity_id));
    if (q.actor_user_id) add('actor_user_id = ?', int(q.actor_user_id));
    if (q.action) add('action = ?', String(q.action));
    if (q.from) add('created_at >= ?::date', day(q.from));
    if (q.to) add('created_at < ?::date + 1', day(q.to)); // `to` includes the whole day (UTC)

    const page = Math.max(1, int(q.page) || 1);
    const limit = Math.min(200, Math.max(1, int(q.limit) || 50));
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [{ rows }, count] = await Promise.all([
      pool.query(
        `SELECT * FROM audit_events ${filter}
         ORDER BY created_at DESC, id DESC
         LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, (page - 1) * limit]
      ),
      pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM audit_events ${filter}`, values),
    ]);
    res.json({ events: rows, total: count.rows[0].n, page });
  } catch (err) {
    next(err);
  }
};

export { getTicketHistory, getAuditLog };
