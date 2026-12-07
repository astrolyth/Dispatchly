import pool from '../db/pool.ts';
import { SLA_MINUTES, ESCALATION_TEAMS, REQUESTER_ROLES, STAFF_ROLES } from '../config/constants.ts';
import { autoCloseDays } from '../services/autoClose.ts';
import { enrich } from '../utils/sla.ts';
import { getCurrentOncallUser } from './oncallController.ts';
import { managerIds, notify, notifyMany, shortTitle } from '../services/notifier.ts';
import { autoAssign } from '../services/skillsRouter.ts';
import {
  canViewTicket,
  ticketVisibilityFilter,
  formFlag,
} from '../utils/ticketAccess.ts';
import { withTransaction } from '../db/tx.ts';
import { recordAudit } from '../services/audit.ts';
import { notifyTicketChanges, updateTicketFields } from '../services/ticketUpdates.ts';
import { emailTicketUpdate } from '../services/ticketMailer.ts';
import { watchingUserIds } from './watcherController.ts';
import { authed, type AuthUser, type Body, type Handler, type TicketPriority, type TicketRow } from '../types.ts';

/**
 * Route guard for /api/tickets/:id/* sub-resources: 404 if missing, 403 if not visible.
 */
const requireTicketAccess: Handler = async (req, res, next) => {
  try {
    const {
      rows: [ticket],
    } = await pool.query<Pick<TicketRow, 'id' | 'created_by_user_id' | 'assigned_to_user_id'>>(
      'SELECT id, created_by_user_id, assigned_to_user_id FROM tickets WHERE id = $1',
      [req.params.id]
    );
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    // Watchers are looked up only when the plain rule says no.
    if (!canViewTicket(authed(req), ticket) && !canViewTicket(authed(req), ticket, await watchingUserIds(ticket.id)))
      return res.status(403).json({ error: 'Access denied' });
    next();
  } catch (err) {
    next(err);
  }
};

// ─── Spawn ticket_slas for a newly created ticket ────────────────────────────

async function spawnTicketSlas(
  ticketId: number,
  priority: TicketPriority,
  category: string | null
) {
  try {
    // Find all active SLA definitions that match this ticket's priority/category
    const { rows: defs } = await pool.query(
      `
      SELECT id FROM sla_definitions
      WHERE is_active = TRUE
        AND (priority_filter IS NULL OR $1 = ANY(priority_filter))
        AND (category_filter IS NULL OR $2 = ANY(category_filter))
    `,
      [priority, category]
    );

    if (!defs.length) return;

    // Insert a ticket_sla record for each matching definition (ignore conflicts)
    await Promise.all(
      defs.map((d) =>
        pool.query(
          `INSERT INTO ticket_slas (ticket_id, definition_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [ticketId, d.id]
        )
      )
    );
  } catch (err) {
    console.error('[ticketController] spawnTicketSlas error:', (err as Error).message);
  }
}

// ─── Query helpers ────────────────────────────────────────────────────────────

const SORTS: Record<string, string> = {
  created_desc: 't.created_at DESC, t.id DESC',
  created_asc: 't.created_at ASC, t.id ASC',
  updated_desc: 't.updated_at DESC, t.id DESC',
  priority: 't.priority ASC, t.created_at DESC', // 'P1' sorts before 'P2' as text
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v: string) => DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
// One non-empty string, else undefined (a repeated ?key=a&key=b arrives as an array: ignored).
const one = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/**
 * WHERE clause for GET /api/tickets from the query string, plus a rank expression when searching text.
 * Visibility always applies: requesters see own + watched tickets, technicians assigned + watched.
 */
function buildWhere(user: AuthUser, q: Record<string, unknown>) {
  const conditions: string[] = [];
  const values: unknown[] = [];
  // `?` in sql becomes this value's placeholder (every `?` the same one).
  const add = (sql: string, v: unknown) => {
    values.push(v);
    conditions.push(sql.replaceAll('?', `$${values.length}`));
  };

  for (const col of ['status', 'priority', 'type', 'category'] as const) {
    const v = one(q[col]);
    if (v) add(`t.${col} = ?`, v);
  }

  const vis = ticketVisibilityFilter(user);
  if (vis) {
    add(`(t.${vis.column} = ? OR t.id IN (SELECT ticket_id FROM ticket_watchers WHERE user_id = ?))`, vis.value);
  }

  const assigned = one(q.assigned);
  if (assigned && !REQUESTER_ROLES.includes(user.role)) {
    if (assigned === 'me') add('t.assigned_to_user_id = ?', user.userId);
    else if (assigned === 'unassigned') conditions.push('t.assigned_to_user_id IS NULL');
    else if (/^\d{1,9}$/.test(assigned)) add('t.assigned_to_user_id = ?', Number(assigned));
    else return { error: "assigned must be 'me', 'unassigned' or a user id" };
  }

  for (const [key, sql] of [
    ['created_from', 't.created_at >= ?::date'],
    ['created_to', 't.created_at < ?::date + 1'], // the whole `to` day (UTC)
  ] as const) {
    const v = one(q[key]);
    if (v === undefined) continue;
    if (!isDay(v)) return { error: `${key} must be a YYYY-MM-DD date` };
    add(sql, v);
  }

  let rank: string | null = null;
  const search = one(q.search);
  if (search) {
    const id = search.match(/^#?(\d{1,9})$/);
    if (id) add('t.id = ?', Number(id[1]));
    else {
      add(`t.search_vector @@ websearch_to_tsquery('english', ?)`, search);
      rank = `ts_rank(t.search_vector, websearch_to_tsquery('english', $${values.length}))`;
    }
  }

  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', values, rank };
}

// ─── Controllers ─────────────────────────────────────────────────────────────

/**
 * GET /api/tickets
 * Query: status, priority, type, category, search (text or #id), assigned (me|unassigned|id),
 *        created_from, created_to (YYYY-MM-DD), sort (created_desc|created_asc|updated_desc|priority), page, limit
 */
const getTickets: Handler = async (req, res, next) => {
  try {
    // Bad or missing values fall back to page 1 / 25 rows; at most 100 rows per page.
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit), 10) || 25));
    const offset = (page - 1) * limit;

    const built = buildWhere(authed(req), req.query);
    if ('error' in built) return res.status(400).json({ error: built.error });
    const { where, values, rank } = built;
    // Text search orders by relevance; otherwise by the chosen sort.
    const order = rank ? `${rank} DESC, t.created_at DESC` : (SORTS[one(req.query.sort) ?? ''] ?? SORTS.created_desc);

    const countRes = await pool.query(`SELECT COUNT(*) FROM tickets t ${where}`, values);
    const total = parseInt(countRes.rows[0].count, 10);

    const n = values.length + 1;
    const ticketsRes = await pool.query(
      `SELECT t.*,
              au.name AS assigned_to_name,
              cu.name AS created_by_name
       FROM tickets t
       LEFT JOIN users au ON t.assigned_to_user_id = au.id
       LEFT JOIN users cu ON t.created_by_user_id  = cu.id
       ${where}
       ORDER BY ${order}
       LIMIT $${n} OFFSET $${n + 1}`,
      [...values, limit, offset]
    );

    res.json({
      tickets: ticketsRes.rows.map(enrich),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/tickets/:id
 */
const getTicket: Handler = async (req, res, next) => {
  try {
    const {
      rows: [ticket],
    } = await pool.query<
      TicketRow & { assigned_to_name: string | null; created_by_name: string | null }
    >(
      `SELECT t.*,
              au.name AS assigned_to_name,
              cu.name AS created_by_name
       FROM tickets t
       LEFT JOIN users au ON t.assigned_to_user_id = au.id
       LEFT JOIN users cu ON t.created_by_user_id  = cu.id
       WHERE t.id = $1`,
      [req.params.id]
    );
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    if (!canViewTicket(authed(req), ticket) && !canViewTicket(authed(req), ticket, await watchingUserIds(ticket.id))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Requesters never see internal staff notes
    const isRequester = REQUESTER_ROLES.includes(authed(req).role);
    const [commentsRes, escalationsRes] = await Promise.all([
      pool.query(
        `SELECT * FROM ticket_comments
         WHERE ticket_id = $1 AND ($2::boolean OR is_internal = FALSE)
         ORDER BY created_at ASC`,
        [ticket.id, !isRequester]
      ),
      pool.query('SELECT * FROM escalations WHERE ticket_id = $1 ORDER BY escalated_at ASC', [
        ticket.id,
      ]),
    ]);

    let kbArticle = null;
    if (ticket.kb_article_id) {
      const {
        rows: [art],
      } = await pool.query('SELECT * FROM kb_articles WHERE id = $1', [ticket.kb_article_id]);
      kbArticle = art ?? null;
    }

    res.json({
      ...enrich(ticket),
      comments: commentsRes.rows,
      escalations: escalationsRes.rows,
      kbArticle,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets
 */
const createTicket: Handler = async (req, res, next) => {
  try {
    const { role, userId, name: userName, email: userEmail, department: userDept } = authed(req);
    const isRequester = REQUESTER_ROLES.includes(role);

    const {
      requester_name = isRequester ? userName : undefined,
      requester_email = isRequester ? userEmail : undefined,
      department = isRequester ? userDept : undefined,
      location,
      type = 'Incident',
      category,
      title,
      description,
    } = req.body;
    // Staff only; requesters cannot flag a site visit
    const requires_onsite = !isRequester && formFlag(req.body.requires_onsite);

    // Requester roles cannot set priority — fixed to P3
    const priority = isRequester ? 'P3' : (req.body.priority ?? 'P3');
    // JSON body: an unknown priority falls back to P3's SLA (the INSERT's CHECK then rejects it), as before.
    const sla_minutes = SLA_MINUTES[priority as TicketPriority] ?? SLA_MINUTES.P3;

    if (!requester_name) {
      return res.status(400).json({ error: 'requester_name is required' });
    }

    const {
      rows: [ticket],
    } = await pool.query(
      `INSERT INTO tickets
         (requester_name, requester_email, department, location,
          type, priority, category, title, description, sla_minutes,
          created_by_user_id, requires_onsite)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [
        requester_name,
        requester_email,
        department,
        location,
        type,
        priority,
        category,
        title,
        description,
        sla_minutes,
        userId,
        requires_onsite,
      ]
    );

    const short = shortTitle(ticket.title);

    // P1 auto-assign to on-call technician
    if (priority === 'P1') {
      try {
        const oncallUser = await getCurrentOncallUser();
        if (oncallUser) {
          await pool.query(
            `UPDATE tickets
               SET assigned_to_user_id = $1, assignment_status = 'pending_acceptance', updated_at = NOW()
             WHERE id = $2`,
            [oncallUser.id, ticket.id]
          );
          ticket.assigned_to_user_id = oncallUser.id;
          ticket.assignment_status = 'pending_acceptance';

          // Page the on-call user
          await notify(
            oncallUser.id,
            ticket.id,
            'sla_breached',
            `🚨 P1 AUTO-ASSIGNED: "${short}" — you are on call. Please respond immediately.`
          );

          // Also notify managers
          const managers = await managerIds();
          await Promise.all(
            managers.map((m) =>
              notify(
                m,
                ticket.id,
                'ticket_assigned',
                `P1 ticket auto-assigned to ${oncallUser.name}: "${short}"`
              )
            )
          );
        }
      } catch {
        // Non-fatal — ticket still created, just not auto-assigned
      }
    }

    // Notify managers + admins when a requester opens a new ticket
    if (isRequester) {
      const staff = await managerIds();
      const msg = `New ticket from ${requester_name}: "${short}"`;
      await Promise.all(staff.map((s) => notify(s, ticket.id, 'new_ticket', msg)));
    }

    // Spawn SLA definition instances for this ticket (non-blocking)
    spawnTicketSlas(ticket.id, ticket.priority, ticket.category);

    // Skills-based auto-assignment (non-blocking, only if ticket is unassigned)
    if (!ticket.assigned_to_user_id) {
      autoAssign(ticket)
        .then((agent) => {
          if (agent) {
            notify(
              ticket.created_by_user_id,
              ticket.id,
              'ticket_assigned',
              `Ticket #${ticket.id} was auto-assigned to ${agent.name} based on skills and availability.`
            );
          }
        })
        .catch(() => {});
    }

    await recordAudit(pool, { entityType: 'ticket', entityId: ticket.id, action: 'created', actor: { userId, name: userName } });

    res.status(201).json(enrich(ticket));
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/tickets/:id
 */
const updateTicket: Handler = async (req, res, next) => {
  try {
    const { userId, name, role } = authed(req);
    const actor = { userId, name, role };
    const { before, after } = await withTransaction((client) =>
      updateTicketFields(client, actor, Number(req.params.id), req.body)
    );
    await notifyTicketChanges(before, after, actor);
    res.json(enrich(after));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/bulk { ticket_ids: number[] (1–100), changes: { status?, priority?, assigned_to_user_id? } }
 * Each ticket goes through updateTicketFields in its own transaction, so one bad ticket never blocks the rest.
 */
const BULK_FIELDS = ['status', 'priority', 'assigned_to_user_id'];

const bulkUpdateTickets: Handler = async (req, res, next) => {
  try {
    const { ticket_ids, changes } = (req.body ?? {}) as { ticket_ids?: unknown; changes?: Record<string, unknown> };
    const ids = Array.isArray(ticket_ids) ? [...new Set(ticket_ids)] : [];
    if (
      ids.length < 1 ||
      ids.length > 100 ||
      (Array.isArray(ticket_ids) && ticket_ids.length > 100) ||
      !ids.every((id) => Number.isInteger(id) && (id as number) > 0 && (id as number) <= 2147483647)
    ) {
      return res.status(400).json({ error: 'ticket_ids must be 1–100 positive ticket ids' });
    }
    const set = Object.fromEntries(BULK_FIELDS.filter((k) => changes?.[k] !== undefined).map((k) => [k, changes?.[k]]));
    if (Object.keys(set).length === 0) {
      return res.status(400).json({ error: 'changes must set status, priority or assigned_to_user_id' });
    }

    const { userId, name, role } = authed(req);
    const actor = { userId, name, role };
    const updated: number[] = [];
    const skipped: { id: number; reason: string }[] = [];
    for (const id of ids as number[]) {
      const {
        rows: [t],
      } = await pool.query<Pick<TicketRow, 'created_by_user_id' | 'assigned_to_user_id'>>(
        'SELECT created_by_user_id, assigned_to_user_id FROM tickets WHERE id = $1',
        [id]
      );
      if (!t) {
        skipped.push({ id, reason: 'not_found' });
        continue;
      }
      if (!canViewTicket(authed(req), t)) {
        skipped.push({ id, reason: 'forbidden' });
        continue;
      }
      try {
        const { before, after } = await withTransaction((client) => updateTicketFields(client, actor, id, set));
        updated.push(id);
        await notifyTicketChanges(before, after, actor).catch((err) =>
          console.error(`[bulk] notify for ticket ${id} failed:`, err.message)
        );
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (!status || status >= 500) throw err;
        skipped.push({ id, reason: (err as Error).message }); // validation (400) or conflict (409)
      }
    }
    res.json({ updated, skipped });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/reopen { reason } (after requireTicketAccess)
 * Resolved: anyone who can see the ticket. Closed: staff only, within AUTO_CLOSE_DAYS of resolution.
 * The SLA clock resumes from where resolving paused it.
 */
const reopenTicket: Handler = async (req, res, next) => {
  try {
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason || reason.length > 1000) {
      return res.status(400).json({ error: 'reason is required (1–1000 characters)' });
    }
    const { userId, name, role } = authed(req);
    const ticketId = Number(req.params.id);
    const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

    const { before, after } = await withTransaction(async (client) => {
      const {
        rows: [t],
      } = await client.query<Pick<TicketRow, 'status' | 'resolved_at'>>(
        'SELECT status, resolved_at FROM tickets WHERE id = $1 FOR UPDATE',
        [ticketId]
      );
      const recentlyClosed =
        t.status === 'Closed' &&
        STAFF_ROLES.includes(role) &&
        t.resolved_at !== null &&
        Date.now() - new Date(t.resolved_at).getTime() < autoCloseDays() * 86400000;
      if (t.status !== 'Resolved' && !recentlyClosed) {
        throw httpError(400, `A ${t.status} ticket cannot be reopened`);
      }
      // Requesters may not PATCH status, so the change runs with field rights; the audit row keeps the real actor.
      const result = await updateTicketFields(
        client,
        { userId, name, role: 'admin' },
        ticketId,
        { status: 'In Progress', resolved_at: null, closed_at: null }
      );
      await client.query(
        `INSERT INTO ticket_comments (ticket_id, author, body, is_internal) VALUES ($1, $2, $3, FALSE)`,
        [ticketId, name, `Reopened: ${reason}`]
      );
      return result;
    });
    await notifyTicketChanges(before, after, { userId });
    res.json(enrich(after));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/escalate
 */
const escalateTicket: Handler = async (req, res, next) => {
  try {
    const { reason, escalated_to_team } = req.body;
    if (!reason) return res.status(400).json({ error: 'Escalation reason is required' });

    const {
      rows: [ticket],
    } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    if (['Resolved', 'Closed'].includes(ticket.status)) {
      return res.status(400).json({ error: 'Cannot escalate a resolved or closed ticket' });
    }

    const team = escalated_to_team || ESCALATION_TEAMS[ticket.category] || 'Tier 2 Support';

    const { escalation, updated } = await withTransaction(async (client) => {
      const {
        rows: [esc],
      } = await client.query(
        `INSERT INTO escalations (ticket_id, reason, escalated_to_team, escalated_by)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [ticket.id, reason, team, authed(req).name]
      );
      const {
        rows: [t],
      } = await client.query(
        `UPDATE tickets SET status = 'Escalated', updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [ticket.id]
      );
      await recordAudit(client, {
        entityType: 'ticket',
        entityId: ticket.id,
        action: 'escalated',
        actor: { userId: authed(req).userId, name: authed(req).name },
        changes: [{ field: 'status', old: ticket.status, new: 'Escalated' }],
      });
      return { escalation: esc, updated: t };
    });

    // Notify requester + previously assigned agent
    const short = shortTitle(ticket.title);
    const actorId = authed(req).userId;
    const escMsg = `Your ticket "${short}" has been escalated to ${team} for priority handling`;
    const recipients = new Set<number>();
    if (ticket.created_by_user_id && ticket.created_by_user_id !== actorId) {
      recipients.add(ticket.created_by_user_id);
    }
    if (ticket.assigned_to_user_id && ticket.assigned_to_user_id !== actorId) {
      recipients.add(ticket.assigned_to_user_id);
    }
    await notifyMany([...recipients], ticket.id, 'ticket_escalated', escMsg);

    res.json({ ticket: enrich(updated), escalation });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/comments
 */
const addComment: Handler = async (req, res, next) => {
  try {
    const { body, is_internal = false } = req.body;
    if (!body) return res.status(400).json({ error: 'Comment body is required' });

    const { role, userId, name: userName } = authed(req);

    // Requester roles cannot post internal notes
    const internal = REQUESTER_ROLES.includes(role) ? false : Boolean(is_internal);

    const {
      rows: [ticket],
    } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    // Visibility (owner, assignee, watcher, staff) is checked by requireTicketAccess on the route.

    const [
      {
        rows: [comment],
      },
    ] = await Promise.all([
      pool.query(
        `INSERT INTO ticket_comments (ticket_id, author, body, is_internal)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [ticket.id, userName, body, internal]
      ),
      // Auto-advance New → In Progress on first staff comment
      ticket.status === 'New' && !REQUESTER_ROLES.includes(role)
        ? pool.query(
            `UPDATE tickets SET status = 'In Progress', updated_at = NOW() WHERE id = $1`,
            [ticket.id]
          )
        : Promise.resolve(),
    ]);
    await recordAudit(pool, {
      entityType: 'ticket',
      entityId: ticket.id,
      action: 'commented',
      actor: { userId, name: userName },
      changes: [{ field: 'comment', old: null, new: internal ? 'internal' : 'public' }],
    });

    // ── Notifications ───────────────────────────────────────────────────────
    const short = shortTitle(ticket.title);

    if (!internal) {
      if (REQUESTER_ROLES.includes(role)) {
        // Client/requester replied → notify assigned agent
        if (ticket.assigned_to_user_id && ticket.assigned_to_user_id !== userId) {
          await notify(
            ticket.assigned_to_user_id,
            ticket.id,
            'ticket_replied',
            `${userName} replied on ticket "${short}"`
          );
        }
      } else {
        // Staff replied → notify requester
        if (ticket.created_by_user_id && ticket.created_by_user_id !== userId) {
          await notify(
            ticket.created_by_user_id,
            ticket.id,
            'ticket_replied',
            `${userName} replied on your ticket "${short}"`
          );
        }
      }
    }

    // Public comments go out by email too (requester if email-only, and watchers); internal notes never do.
    if (!internal) {
      await emailTicketUpdate(ticket, { body: `${userName} wrote:\n\n${body}`, kind: 'reply', actorEmail: authed(req).email });
    }

    // If ticket auto-advanced to In Progress, also notify the requester
    if (ticket.status === 'New' && !REQUESTER_ROLES.includes(role)) {
      if (ticket.created_by_user_id && ticket.created_by_user_id !== userId) {
        await notify(
          ticket.created_by_user_id,
          ticket.id,
          'ticket_updated',
          `Work has started on your ticket "${short}"`
        );
      }
    }
    // ── End notifications ────────────────────────────────────────────────────

    res.status(201).json(comment);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/convert-to-kb
 */
const convertToKb: Handler = async (req, res, next) => {
  try {
    const {
      rows: [ticket],
    } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    if (!['Resolved', 'Closed'].includes(ticket.status)) {
      return res
        .status(400)
        .json({ error: 'Only resolved tickets can be converted to KB articles' });
    }

    // JSON body: tags is a list of strings, used without a check as before.
    const { title, symptoms, resolution_steps, tags = [] } = req.body as Body & { tags?: string[] };

    // Article, tags and the ticket link land together or not at all
    const article = await withTransaction(async (client) => {
      const {
        rows: [a],
      } = await client.query(
        `INSERT INTO kb_articles
           (title, symptoms, resolution_steps, category, author, is_published, source_ticket_id)
         VALUES ($1,$2,$3,$4,$5,TRUE,$6)
         RETURNING *`,
        [
          title || ticket.title,
          symptoms || ticket.description,
          resolution_steps || ticket.resolution_notes || '',
          ticket.category,
          authed(req).name,
          ticket.id,
        ]
      );

      if (tags.length > 0) {
        const tagValues = tags.map((_, i) => `($1, $${i + 2})`).join(', ');
        await client.query(`INSERT INTO kb_tags (article_id, tag) VALUES ${tagValues}`, [
          a.id,
          ...tags.map((t) => t.trim()),
        ]);
      }

      await client.query(
        'UPDATE tickets SET kb_article_id = $1, updated_at = NOW() WHERE id = $2',
        [a.id, ticket.id]
      );
      await recordAudit(client, {
        entityType: 'ticket',
        entityId: ticket.id,
        action: 'updated',
        actor: { userId: authed(req).userId, name: authed(req).name },
        changes: [{ field: 'kb_article_id', old: ticket.kb_article_id == null ? null : String(ticket.kb_article_id), new: String(a.id) }],
      });
      return a;
    });

    res.status(201).json({ ...article, tags: tags.map((t) => t.trim()) });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/accept — technician accepts their assignment
 */
const acceptAssignment: Handler = async (req, res, next) => {
  try {
    const { userId, name: actorName } = authed(req);
    const {
      rows: [ticket],
    } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    if (ticket.assigned_to_user_id !== userId) {
      return res.status(403).json({ error: 'This ticket is not assigned to you' });
    }
    if (ticket.assignment_status !== 'pending_acceptance') {
      return res.status(400).json({ error: 'Assignment is not pending acceptance' });
    }

    await pool.query(
      `UPDATE tickets SET assignment_status = 'accepted', updated_at = NOW() WHERE id = $1`,
      [ticket.id]
    );
    await recordAudit(pool, {
      entityType: 'ticket',
      entityId: ticket.id,
      action: 'updated',
      actor: { userId, name: actorName },
      changes: [{ field: 'assignment_status', old: ticket.assignment_status, new: 'accepted' }],
    });

    // Notify admin/manager
    const short = shortTitle(ticket.title);
    const managers = await managerIds();
    await Promise.all(
      managers.map((m) =>
        notify(
          m,
          ticket.id,
          'ticket_assigned',
          `${actorName} accepted assignment of ticket "${short}"`
        )
      )
    );

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/decline — technician declines their assignment
 */
const declineAssignment: Handler = async (req, res, next) => {
  try {
    const { userId, name: actorName } = authed(req);
    const { reason } = req.body;

    const {
      rows: [ticket],
    } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    if (ticket.assigned_to_user_id !== userId) {
      return res.status(403).json({ error: 'This ticket is not assigned to you' });
    }
    if (ticket.assignment_status !== 'pending_acceptance') {
      return res.status(400).json({ error: 'Assignment is not pending acceptance' });
    }

    // Clear assignment — including the dispatch row, or the board shows the decliner's name
    // against an unassigned ticket and a re-dispatch would keep that stale id.
    await pool.query(
      `UPDATE tickets
         SET assigned_to_user_id = NULL, assignment_status = 'unassigned', updated_at = NOW()
       WHERE id = $1`,
      [ticket.id]
    );
    await pool.query(
      `UPDATE ticket_dispatch SET technician_user_id = NULL, updated_at = NOW()
       WHERE ticket_id = $1 AND technician_user_id = $2`,
      [ticket.id, userId]
    );
    await recordAudit(pool, {
      entityType: 'ticket',
      entityId: ticket.id,
      action: 'updated',
      actor: { userId, name: actorName },
      changes: [
        { field: 'assigned_to_user_id', old: String(userId), new: null },
        { field: 'assignment_status', old: ticket.assignment_status, new: 'unassigned' },
      ],
    });

    // Notify admin/manager
    const short = shortTitle(ticket.title);
    const msg = reason
      ? `${actorName} declined ticket "${short}": ${reason}`
      : `${actorName} declined ticket "${short}" — needs reassignment`;
    const managers = await managerIds();
    await Promise.all(managers.map((m) => notify(m, ticket.id, 'ticket_assigned', msg)));

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

export {
  getTickets,
  getTicket,
  createTicket,
  updateTicket,
  escalateTicket,
  addComment,
  convertToKb,
  acceptAssignment,
  declineAssignment,
  requireTicketAccess,
  spawnTicketSlas,
  reopenTicket,
  bulkUpdateTickets,
};
