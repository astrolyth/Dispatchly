const pool = require('../db/pool');
const {
  SLA_MINUTES,
  ESCALATION_TEAMS,
  REQUESTER_ROLES,
  CAN_DISPATCH,
} = require('../config/constants');
const { enrich } = require('../utils/sla');
const { getCurrentOncallUser } = require('./oncallController');
const { notify, notifyMany } = require('../services/notifier');
const { autoAssign } = require('../services/skillsRouter');
const { onTicketResolved } = require('../services/scheduleManager');
const { canViewTicket } = require('../utils/ticketAccess');
const { withTransaction } = require('../db/tx');

/**
 * Route guard for /api/tickets/:id/* sub-resources: 404 if missing, 403 if not visible.
 */
const requireTicketAccess = async (req, res, next) => {
  try {
    const {
      rows: [ticket],
    } = await pool.query(
      'SELECT id, created_by_user_id, assigned_to_user_id FROM tickets WHERE id = $1',
      [req.params.id]
    );
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    if (!canViewTicket(req.user, ticket)) return res.status(403).json({ error: 'Access denied' });
    next();
  } catch (err) {
    next(err);
  }
};

// ─── Notification helpers (thin wrappers kept for backward compat) ────────────

async function notifyUser(userId, ticketId, type, message) {
  return notify(userId, ticketId, type, message);
}

async function notifyUsers(userIds, ticketId, type, message) {
  return notifyMany(userIds, ticketId, type, message);
}

// ─── Spawn ticket_slas for a newly created ticket ────────────────────────────

async function spawnTicketSlas(ticketId, priority, category) {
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
    console.error('[ticketController] spawnTicketSlas error:', err.message);
  }
}

function statusMessage(status, title) {
  const map = {
    'In Progress': `Work has started on your ticket "${title}"`,
    Resolved: `Your ticket "${title}" has been resolved`,
    Closed: `Your ticket "${title}" has been closed`,
    Escalated: `Your ticket "${title}" has been escalated for priority handling`,
  };
  return map[status] ?? `Your ticket "${title}" status updated to ${status}`;
}

// ─── Query helpers ────────────────────────────────────────────────────────────

/**
 * Build a dynamic WHERE clause from optional filter values.
 * Supports role-based visibility filters (created_by_user_id, assigned_to_user_id).
 */
function buildWhere(filters) {
  const conditions = [];
  const values = [];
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
const getTickets = async (req, res, next) => {
  try {
    const { status, priority, type, category, search, page = 1, limit = 25 } = req.query;
    const { role, userId } = req.user;
    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);

    // Role-based visibility
    const roleFilters = {};
    if (REQUESTER_ROLES.includes(role)) {
      roleFilters.created_by_user_id = userId;
    } else if (role === 'technician') {
      roleFilters.assigned_to_user_id = userId;
    }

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
      [...values, parseInt(limit, 10), offset]
    );

    res.json({
      tickets: ticketsRes.rows.map(enrich),
      total,
      page: parseInt(page, 10),
      totalPages: Math.ceil(total / parseInt(limit, 10)),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/tickets/:id
 */
const getTicket = async (req, res, next) => {
  try {
    const {
      rows: [ticket],
    } = await pool.query(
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

    if (!canViewTicket(req.user, ticket)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Requesters never see internal staff notes
    const isRequester = REQUESTER_ROLES.includes(req.user.role);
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
const createTicket = async (req, res, next) => {
  try {
    const { role, userId, name: userName, email: userEmail, department: userDept } = req.user;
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
    const requires_onsite =
      !isRequester && [true, 'true', 'on', '1', 1].includes(req.body.requires_onsite);

    // Requester roles cannot set priority — fixed to P3
    const priority = isRequester ? 'P3' : (req.body.priority ?? 'P3');
    const sla_minutes = SLA_MINUTES[priority] ?? SLA_MINUTES.P3;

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

    const shortTitle = ticket.title.slice(0, 60) + (ticket.title.length > 60 ? '…' : '');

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
          await notifyUser(
            oncallUser.id,
            ticket.id,
            'sla_breached',
            `🚨 P1 AUTO-ASSIGNED: "${shortTitle}" — you are on call. Please respond immediately.`
          );

          // Also notify managers
          const { rows: managers } = await pool.query(
            `SELECT id FROM users WHERE role IN ('admin','manager') AND is_active = TRUE`
          );
          await Promise.all(
            managers.map((m) =>
              notifyUser(
                m.id,
                ticket.id,
                'ticket_assigned',
                `P1 ticket auto-assigned to ${oncallUser.name}: "${shortTitle}"`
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
      const { rows: staff } = await pool.query(
        `SELECT id FROM users WHERE role IN ('admin','manager') AND is_active = TRUE`
      );
      const msg = `New ticket from ${requester_name}: "${shortTitle}"`;
      await Promise.all(staff.map((s) => notifyUser(s.id, ticket.id, 'new_ticket', msg)));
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

    res.status(201).json(enrich(ticket));
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/tickets/:id
 */
const updateTicket = async (req, res, next) => {
  try {
    const { role, userId: actorId } = req.user;
    const ALLOWED = [
      'status',
      'priority',
      'category',
      'title',
      'description',
      'resolution_notes',
      'resolved_at',
      'closed_at',
      'kb_article_id',
    ];
    // Only admin/manager can reassign tickets
    if (['admin', 'manager'].includes(role)) ALLOWED.push('assigned_to_user_id');
    // Dispatchers already set this flag via POST /dispatch and the board, so agents get the toggle too
    if (CAN_DISPATCH.includes(role)) ALLOWED.push('requires_onsite');
    // Form posts can send the string "false", which is truthy: coerce explicitly
    if (req.body.requires_onsite !== undefined) {
      req.body.requires_onsite = [true, 'true', 'on', '1', 1].includes(req.body.requires_onsite);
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

    // ── Notifications ───────────────────────────────────────────────────────
    const shortTitle = ticket.title.slice(0, 60) + (ticket.title.length > 60 ? '…' : '');

    // Status changed
    if (req.body.status && req.body.status !== oldTicket.status) {
      const msg = statusMessage(req.body.status, shortTitle);
      const recipients = new Set();
      if (ticket.created_by_user_id && ticket.created_by_user_id !== actorId) {
        recipients.add(ticket.created_by_user_id);
      }
      if (ticket.assigned_to_user_id && ticket.assigned_to_user_id !== actorId) {
        recipients.add(ticket.assigned_to_user_id);
      }
      await notifyUsers([...recipients], ticket.id, 'ticket_updated', msg);
    }

    // Assignment changed — notify new assignee
    if (
      req.body.assigned_to_user_id !== undefined &&
      req.body.assigned_to_user_id !== oldTicket.assigned_to_user_id &&
      ticket.assigned_to_user_id &&
      ticket.assigned_to_user_id !== actorId
    ) {
      await notifyUser(
        ticket.assigned_to_user_id,
        ticket.id,
        'ticket_assigned',
        `You have been assigned ticket #${ticket.id}: "${shortTitle}"`
      );
    }
    // ── End notifications ────────────────────────────────────────────────────

    // Mark all active ticket_slas as 'met' when ticket is resolved/closed
    if (['Resolved', 'Closed'].includes(req.body.status)) {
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
const escalateTicket = async (req, res, next) => {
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
        [ticket.id, reason, team, req.user.name]
      );
      const {
        rows: [t],
      } = await client.query(
        `UPDATE tickets SET status = 'Escalated', updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [ticket.id]
      );
      return { escalation: esc, updated: t };
    });

    // Notify requester + previously assigned agent
    const shortTitle = ticket.title.slice(0, 60) + (ticket.title.length > 60 ? '…' : '');
    const actorId = req.user.userId;
    const escMsg = `Your ticket "${shortTitle}" has been escalated to ${team} for priority handling`;
    const recipients = new Set();
    if (ticket.created_by_user_id && ticket.created_by_user_id !== actorId) {
      recipients.add(ticket.created_by_user_id);
    }
    if (ticket.assigned_to_user_id && ticket.assigned_to_user_id !== actorId) {
      recipients.add(ticket.assigned_to_user_id);
    }
    await notifyUsers([...recipients], ticket.id, 'ticket_escalated', escMsg);

    res.json({ ticket: enrich(updated), escalation });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/comments
 */
const addComment = async (req, res, next) => {
  try {
    const { body, is_internal = false } = req.body;
    if (!body) return res.status(400).json({ error: 'Comment body is required' });

    const { role, userId, name: userName } = req.user;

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

    // ── Notifications ───────────────────────────────────────────────────────
    const shortTitle = ticket.title.slice(0, 60) + (ticket.title.length > 60 ? '…' : '');

    if (!internal) {
      if (REQUESTER_ROLES.includes(role)) {
        // Client/requester replied → notify assigned agent
        if (ticket.assigned_to_user_id && ticket.assigned_to_user_id !== userId) {
          await notifyUser(
            ticket.assigned_to_user_id,
            ticket.id,
            'ticket_replied',
            `${userName} replied on ticket "${shortTitle}"`
          );
        }
      } else {
        // Staff replied → notify requester
        if (ticket.created_by_user_id && ticket.created_by_user_id !== userId) {
          await notifyUser(
            ticket.created_by_user_id,
            ticket.id,
            'ticket_replied',
            `${userName} replied on your ticket "${shortTitle}"`
          );
        }
      }
    }

    // If ticket auto-advanced to In Progress, also notify the requester
    if (ticket.status === 'New' && !REQUESTER_ROLES.includes(role)) {
      if (ticket.created_by_user_id && ticket.created_by_user_id !== userId) {
        await notifyUser(
          ticket.created_by_user_id,
          ticket.id,
          'ticket_updated',
          `Work has started on your ticket "${shortTitle}"`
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
const convertToKb = async (req, res, next) => {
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

    const { title, symptoms, resolution_steps, tags = [] } = req.body;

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
          req.user.name,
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
const acceptAssignment = async (req, res, next) => {
  try {
    const { userId, name: actorName } = req.user;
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

    // Notify admin/manager
    const shortTitle = ticket.title.slice(0, 60) + (ticket.title.length > 60 ? '…' : '');
    const { rows: managers } = await pool.query(
      `SELECT id FROM users WHERE role IN ('admin','manager') AND is_active = TRUE`
    );
    await Promise.all(
      managers.map((m) =>
        notifyUser(
          m.id,
          ticket.id,
          'ticket_assigned',
          `${actorName} accepted assignment of ticket "${shortTitle}"`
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
const declineAssignment = async (req, res, next) => {
  try {
    const { userId, name: actorName } = req.user;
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

    // Notify admin/manager
    const shortTitle = ticket.title.slice(0, 60) + (ticket.title.length > 60 ? '…' : '');
    const msg = reason
      ? `${actorName} declined ticket "${shortTitle}": ${reason}`
      : `${actorName} declined ticket "${shortTitle}" — needs reassignment`;
    const { rows: managers } = await pool.query(
      `SELECT id FROM users WHERE role IN ('admin','manager') AND is_active = TRUE`
    );
    await Promise.all(managers.map((m) => notifyUser(m.id, ticket.id, 'ticket_assigned', msg)));

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

module.exports = {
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
};
