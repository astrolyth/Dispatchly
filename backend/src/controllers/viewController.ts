import pool from '../db/pool.ts';
import { TICKET_VIEW_KEYS } from '../config/constants.ts';
import { authed, type Handler } from '../types.ts';

const MAX_FILTERS_BYTES = 2048;
const canShare = (role: string) => role === 'admin' || role === 'manager';

/** GET /api/views — the caller's own views and every shared one. */
const getViews: Handler = async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, user_id, name, filters, is_shared, created_at FROM saved_views
       WHERE user_id = $1 OR is_shared ORDER BY is_shared, lower(name)`,
      [authed(req).userId]
    );
    res.json({ views: rows });
  } catch (err) {
    next(err);
  }
};

/** POST /api/views { name, filters, is_shared? } — filters keep only GET /api/tickets keys with string values. */
const createView: Handler = async (req, res, next) => {
  try {
    const { userId, role } = authed(req);
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 1 || name.length > 60) return res.status(400).json({ error: 'name must be 1–60 characters' });
    const isShared = req.body.is_shared === true;
    if (isShared && !canShare(role)) return res.status(403).json({ error: 'Only managers can share views' });

    const f: unknown = req.body.filters;
    const raw = (f && typeof f === 'object' && !Array.isArray(f) ? f : {}) as Record<string, unknown>;
    const filters = Object.fromEntries(
      TICKET_VIEW_KEYS.filter((k) => typeof raw[k] === 'string' && raw[k] !== '').map((k) => [k, raw[k]])
    );
    if (JSON.stringify(filters).length > MAX_FILTERS_BYTES) {
      return res.status(400).json({ error: 'filters are too large' });
    }

    const {
      rows: [view],
    } = await pool.query(
      `INSERT INTO saved_views (user_id, name, filters, is_shared) VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, name, filters, is_shared, created_at`,
      [userId, name, filters, isShared]
    );
    res.status(201).json({ view });
  } catch (err) {
    next(err);
  }
};

/** DELETE /api/views/:id — the owner; an admin may also remove a shared view. */
const deleteView: Handler = async (req, res, next) => {
  try {
    const { userId, role } = authed(req);
    const {
      rows: [view],
    } = await pool.query('SELECT user_id, is_shared FROM saved_views WHERE id = $1', [req.params.id]);
    if (!view) return res.status(404).json({ error: 'View not found' });
    if (view.user_id !== userId && !(view.is_shared && role === 'admin')) {
      return res.status(403).json({ error: 'You can only delete your own views' });
    }
    await pool.query('DELETE FROM saved_views WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

export { getViews, createView, deleteView };
