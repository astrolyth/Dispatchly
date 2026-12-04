import pool from '../db/pool.ts';
import { SLA_MINUTES, ESCALATION_TEAMS, REQUESTER_ROLES } from '../config/constants.ts';
import { enrich } from '../utils/sla.ts';
import { getCurrentOncallUser } from './oncallController.ts';
import { managerIds, notify, notifyMany, shortTitle } from '../services/notifier.ts';
import { autoAssign } from '../services/skillsRouter.ts';
import { onTicketResolved } from '../services/scheduleManager.ts';
import {
  canViewTicket,
  ticketVisibilityFilter,
  allowedTicketFields,
  formFlag,
} from '../utils/ticketAccess.ts';
import { withTransaction } from '../db/tx.ts';
import { diffFields, recordAudit } from '../services/audit.ts';
import { authed, type Body, type Handler, type TicketPriority, type TicketRow } from '../types.ts';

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
    if (!canViewTicket(authed(req), ticket))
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

function statusMessage(status: unknown, title: string) {
  const map: Partial<Record<string, string>> = {
    'In Progress': `Work has started on your ticket "${title}"`,
    Resolved: `Your ticket "${title}" has been resolved`,
    Closed: `Your ticket "${title}" has been closed`,
    Escalated: `Your ticket "${title}" has been escalated for priority handling`,
  };
  return map[String(status)] ?? `Your ticket "${title}" status updated to ${status}`;
}

// ─── Query helpers ────────────────────────────────────────────────────────────

/**
 * Build a dynamic WHERE clause from optional filter values.
 * Supports role-based visibility filters (created_by_user_id, assigned_to_user_id).
 */
interface TicketFilters {
  status?: unknown;
  priority?: unknown;
  type?: unknown;
  category?: unknown;
  search?: unknown;
  created_by_user_id?: number;
  assigned_to_user_id?: number;
}

function buildWhere(filters: TicketFilters) {
  const conditions = [];
  const values: unknown[] = [];
  let n = 1;
  const p = () => n++;

  if (filters.status) {
    conditions.push(`t.status = $${p()}`);
    values.push(filters.status);
  }
  if (filters.priority) {
    conditions.push(`t.priority = $${p()}`);
    values.push(filters.priority);
  }
  if (filters.type) {
    conditions.push(`t.type = $${p()}`);
    values.push(filters.type);
  }
  if (filters.category) {
    conditions.push(`t.category = $${p()}`);
    values.push(filters.category);
  }
  if (filters.created_by_user_id != null) {
    conditions.push(`t.created_by_user_id = $${p()}`);
    values.push(filters.created_by_user_id);
  }
  if (filters.assigned_to_user_id != null) {
    conditions.push(`t.assigned_to_user_id = $${p()}`);
    values.push(filters.assigned_to_user_id);
  }
  if (filters.search) {
    const i = p();
    conditions.push(
      `(t.title ILIKE $${i} OR t.requester_name ILIKE $${i} OR t.description ILIKE $${i})`
    );
    values.push(`%${filters.search}%`);
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    values,
    nextN: () => n,
  };
}

// ─── Controllers ─────────────────────────────────────────────────────────────

/**
 * GET /api/tickets
 * Query: status, priority, type, category, search, page, limit
 */
const getTickets: Handler = async (req, res, next) => {
  try {
    const { status, priority, type, category, search } = req.query;
    // Bad or missing values fall back to page 1 / 25 rows; at most 100 rows per page.
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit), 10) || 25));
    const offset = (page - 1) * limit;

    // Role-based visibility
    const vis = ticketVisibilityFilter(authed(req));
    const roleFilters: Pick<TicketFilters, 'created_by_user_id' | 'assigned_to_user_id'> = vis ? { [vis.column]: vis.value } : {};

    const { where, values, nextN } = buildWhere({
      status,
      priority,
      type,
      category,
      search,
      ...roleFilters,
    });

    const countRes = await pool.query(`SELECT COUNT(*) FROM tickets t ${where}`, values);
    const total = parseInt(countRes.rows[0].count, 10);

    const n = nextN();
    const ticketsRes = await pool.query(
      `SELECT t.*,
              au.name AS assigned_to_name,
              cu.name AS created_by_name
       FROM tickets t
       LEFT JOIN users au ON t.assigned_to_user_id = au.id
       LEFT JOIN users cu ON t.created_by_user_id  = cu.id
       ${where}
       ORDER BY t.created_at DESC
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

    if (!canViewTicket(authed(req), ticket)) {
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
// Ticket fields whose old and new values go into the audit log.
const AUDITED_FIELDS = ['status', 'priority', 'category', 'title', 'assigned_to_user_id', 'kb_article_id'];

const updateTicket: Handler = async (req, res, next) => {
  try {
    const { role, userId: actorId } = authed(req);
    const ALLOWED = allowedTicketFields(role);
    // Form posts can send the string "false", which is truthy: coerce explicitly
    if (req.body.requires_onsite !== undefined) {
      req.body.requires_onsite = formFlag(req.body.requires_onsite);
    }
    // Clearing the flag hides the ticket from the board and /field — an in-flight visit would be
    // stranded with no legal next action anywhere. Cancel the dispatch first.
    if (req.body.requires_onsite === false && ALLOWED.includes('requires_onsite')) {
      const {
        rows: [live],
      } = await pool.query(
        `SELECT state FROM ticket_dispatch
         WHERE ticket_id = $1 AND state NOT IN ('closed','cancelled')`,
        [req.params.id]
      );
      if (live) {
        return res
          .status(409)
          .json({ error: `Visit is ${live.state}; cancel the dispatch before clearing this flag` });
      }
    }

    const sets = [];
    const values = [];

    // Auto-timestamps for status transitions
    if (req.body.status === 'Resolved' && req.body.resolved_at === undefined) {
      req.body.resolved_at = new Date();
    }
    if (req.body.status === 'Closed' && req.body.closed_at === undefined) {
      req.body.closed_at = new Date();
    }

    ALLOWED.forEach((key) => {
      if (req.body[key] !== undefined) {
        sets.push(`${key} = $${values.length + 1}`);
        values.push(req.body[key]);
      }
    });
    // The SLA target follows the priority; an unknown priority is rejected by the column CHECK.
    if (req.body.priority !== undefined && ALLOWED.includes('priority')) {
      sets.push(`sla_minutes = $${values.length + 1}`);
      values.push(SLA_MINUTES[req.body.priority as TicketPriority] ?? SLA_MINUTES.P3);
    }

    if (sets.length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    // Fetch current state before update so we can diff what changed
    const {
      rows: [oldTicket],
    } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    if (!oldTicket) return res.status(404).json({ error: 'Ticket not found' });

    sets.push(`updated_at = $${values.length + 1}`);
    values.push(new Date());
    values.push(req.params.id); // for WHERE

    const {
      rows: [ticket],
    } = await pool.query(
      `UPDATE tickets SET ${sets.join(', ')}
       WHERE id = $${values.length}
       RETURNING *`,
      values
    );

    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    // ── Auto-set assignment_status when assigned_to_user_id changes ─────────
    if (
      req.body.assigned_to_user_id !== undefined &&
      req.body.assigned_to_user_id !== oldTicket.assigned_to_user_id
    ) {
      const newStatus = req.body.assigned_to_user_id ? 'pending_acceptance' : 'unassigned';
      await pool.query('UPDATE tickets SET assignment_status = $1 WHERE id = $2', [
        newStatus,
        req.params.id,
      ]);
      // Update local copy so notification logic below sees correct state
      ticket.assignment_status = newStatus;
    }

    // Long text fields are recorded by name only, so the log never copies their content.
    const changes = [
      ...diffFields(oldTicket, ticket, AUDITED_FIELDS),
      ...diffFields(oldTicket, ticket, ['description', 'resolution_notes']).map((c) => ({ ...c, old: null, new: null })),
    ];
    if (changes.length) {
      await recordAudit(pool, { entityType: 'ticket', entityId: ticket.id, action: 'updated', actor: { userId: actorId, name: authed(req).name }, changes });
    }

    // ── Notifications ───────────────────────────────────────────────────────
    const short = shortTitle(ticket.title);

    // Status changed
    if (req.body.status && req.body.status !== oldTicket.status) {
      const msg = statusMessage(req.body.status, short);
      const recipients = new Set<number>();
      if (ticket.created_by_user_id && ticket.created_by_user_id !== actorId) {
        recipients.add(ticket.created_by_user_id);
      }
      if (ticket.assigned_to_user_id && ticket.assigned_to_user_id !== actorId) {
        recipients.add(ticket.assigned_to_user_id);
      }
      await notifyMany([...recipients], ticket.id, 'ticket_updated', msg);
    }

    // Assignment changed — notify new assignee
    if (
      req.body.assigned_to_user_id !== undefined &&
      req.body.assigned_to_user_id !== oldTicket.assigned_to_user_id &&
      ticket.assigned_to_user_id &&
      ticket.assigned_to_user_id !== actorId
    ) {
      await notify(
        ticket.assigned_to_user_id,
        ticket.id,
        'ticket_assigned',
        `You have been assigned ticket #${ticket.id}: "${short}"`
      );
    }
    // ── End notifications ────────────────────────────────────────────────────

    // Mark all active ticket_slas as 'met' when ticket is resolved/closed
    if (typeof req.body.status === 'string' && ['Resolved', 'Closed'].includes(req.body.status)) {
      pool
        .query(
          `UPDATE ticket_slas SET status = 'met', met_at = NOW()
         WHERE ticket_id = $1 AND status = 'active'`,
          [ticket.id]
        )
        .catch(() => {});
      // Transition assigned agent from busy → available/on_duty
      if (ticket.assigned_to_user_id) {
        onTicketResolved(ticket.assigned_to_user_id).catch(() => {});
      }
    }

    res.json(enrich(ticket));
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

    // Requesters can only comment on their own tickets
    if (REQUESTER_ROLES.includes(role) && ticket.created_by_user_id !== userId) {
      return res.status(403).json({ error: 'Access denied' });
    }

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
};
