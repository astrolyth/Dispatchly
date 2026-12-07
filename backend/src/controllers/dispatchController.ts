import type { PoolClient } from 'pg';
import { authed, type DispatchRow, type Handler, type StampRow, type TicketRow } from '../types.ts';
import { CAN_FIELD_WORK, REQUESTER_ROLES, DISPATCH_LOOKBACK_HOURS } from '../config/constants.ts';
import { enrich } from '../utils/sla.ts';
import { notify, notifyMany } from '../services/notifier.ts';
import { findBestAgent } from '../services/skillsRouter.ts';
import { withTransaction } from '../db/tx.ts';
import { assertTransition, ticketStatusFor } from '../services/dispatchState.ts';
import { validateStamp } from '../utils/coords.ts';
import { removeKey } from '../services/attachmentStore.ts';
import { haversineKm, pickPreviousStamp, roadDistanceKm } from '../services/distance.ts';
import pool from '../db/pool.ts';

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

// ─── Dispatcher endpoints ─────────────────────────────────────────────────────

/**
 * GET /api/dispatch
 * Query: state, technician_id, priority
 */
const getBoard: Handler = async (req, res, next) => {
  try {
    const { state, technician_id, priority } = req.query;
    const conditions = ['t.requires_onsite = TRUE', "t.status NOT IN ('Closed')"];
    const values: unknown[] = [];
    if (state) {
      values.push(state);
      conditions.push(`d.state = $${values.length}`);
    }
    if (technician_id !== undefined) {
      if (!/^\d+$/.test(String(technician_id))) {
        return res.status(400).json({ error: 'technician_id must be an integer' });
      }
      values.push(Number(technician_id));
      conditions.push(`d.technician_user_id = $${values.length}`);
    }
    if (priority) {
      values.push(priority);
      conditions.push(`t.priority = $${values.length}`);
    }

    const { rows } = await pool.query<TicketRow>(
      `SELECT t.*,
              d.state AS dispatch_state,
              d.technician_user_id,
              tu.name AS technician_name,
              d.scheduled_for,
              d.dispatched_at,
              d.en_route_at,
              d.on_site_at,
              d.work_complete_at
       FROM tickets t
       LEFT JOIN ticket_dispatch d ON d.ticket_id = t.id
       LEFT JOIN users tu ON tu.id = d.technician_user_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY t.priority ASC, t.created_at ASC`,
      values
    );
    res.json(rows.map(enrich));
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/dispatch/technicians
 */
const getTechnicians: Handler = async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.role, u.current_status, u.current_status_since,
              (
                SELECT COUNT(*)::int
                FROM tickets t2
                WHERE t2.assigned_to_user_id = u.id
                  AND t2.status NOT IN ('Resolved','Closed','Pending Approval')
              ) AS open_tickets,
              cd.ticket_id AS current_ticket_id,
              cd.state AS current_dispatch_state,
              cd.scheduled_for AS current_scheduled_for,
              ls.lat AS last_lat,
              ls.lng AS last_lng,
              ls.captured_at AS last_seen_at
       FROM users u
       LEFT JOIN LATERAL (
         SELECT d.ticket_id, d.state, d.scheduled_for
         FROM ticket_dispatch d
         WHERE d.technician_user_id = u.id AND d.state NOT IN ('closed','cancelled')
         ORDER BY d.dispatched_at DESC
         LIMIT 1
       ) cd ON TRUE
       LEFT JOIN LATERAL (
         SELECT s.lat, s.lng, s.captured_at
         FROM dispatch_stamps s
         WHERE s.user_id = u.id
         ORDER BY s.captured_at DESC
         LIMIT 1
       ) ls ON TRUE
       WHERE u.is_active = TRUE AND u.role = ANY($1)
       ORDER BY u.name ASC`,
      [CAN_FIELD_WORK]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/dispatch/suggest/:ticketId
 */
const suggestTechnician: Handler = async (req, res, next) => {
  try {
    const {
      rows: [ticket],
    } = await pool.query<TicketRow>('SELECT * FROM tickets WHERE id = $1', [req.params.ticketId]);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    const suggested = await findBestAgent(ticket);
    res.json({ suggested: suggested ?? null });
  } catch (err) {
    next(err);
  }
};

// Per-visit parts and attachments die with the visit. Returns the attachment storage keys so the
// caller can unlink the files AFTER the commit (unlinking inside the tx would survive no rollback).
const clearVisitFiles = async (client: PoolClient, ticketId: number) => {
  const { rows } = await client.query<{ storage_key: string }>(
    'SELECT storage_key FROM dispatch_attachments WHERE ticket_id = $1',
    [ticketId]
  );
  await client.query('DELETE FROM dispatch_parts WHERE ticket_id = $1', [ticketId]);
  await client.query('DELETE FROM dispatch_attachments WHERE ticket_id = $1', [ticketId]);
  return rows.map((r) => r.storage_key);
};

// Best-effort, each file on its own: a missing or stuck file must never fail the request.
const unlinkAll = async (keys: string[]) => {
  for (const key of keys) {
    try {
      await removeKey(key);
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT') console.error('Could not remove attachment file', key, message);
    }
  }
};

/**
 * POST /api/tickets/:id/dispatch
 * Body: { technician_user_id?, scheduled_for? }
 */
const createDispatch: Handler = async (req, res, next) => {
  try {
    const ticketId = Number(req.params.id);
    const { technician_user_id, scheduled_for } = req.body;
    const techId = technician_user_id == null ? null : Number(technician_user_id);

    if (techId !== null && !Number.isInteger(techId)) {
      return res.status(400).json({ error: 'technician_user_id must be an integer' });
    }
    if (scheduled_for != null && Number.isNaN(Date.parse(String(scheduled_for)))) {
      return res.status(400).json({ error: 'scheduled_for must be a valid date' });
    }
    if (techId !== null) {
      const {
        rows: [tech],
      } = await pool.query(
        'SELECT id FROM users WHERE id = $1 AND is_active = TRUE AND role = ANY($2)',
        [techId, CAN_FIELD_WORK]
      );
      if (!tech) {
        return res
          .status(400)
          .json({ error: 'technician_user_id must be an active field technician' });
      }
    }

    const { dispatch, ticket, staleFiles } = await withTransaction(async (client) => {
      const {
        rows: [existing],
      } = await client.query(
        'SELECT state, technician_user_id FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE',
        [ticketId]
      );
      // Only a not-yet-started or cancelled dispatch can be (re)issued
      if (existing && !['scheduled', 'cancelled'].includes(existing.state)) {
        throw httpError(409, `Ticket is already dispatched (${existing.state})`);
      }
      // Revive is a clean slate: a cancelled visit never produces a mileage claim, so its stamps go
      // (deliberate, narrow exception to append-only stamps; never delete stamps anywhere else).
      // Stale stamps would make Task 6's ON CONFLICT DO NOTHING drop the new depart stamp.
      // The exception covers all three per-visit tables (stamps, parts, attachments): a revived
      // visit must not inherit the old parts or the customer's signature for work never signed off.
      let staleFiles: string[] = [];
      if (existing) {
        await client.query('DELETE FROM dispatch_stamps WHERE ticket_id = $1', [ticketId]);
        staleFiles = await clearVisitFiles(client, ticketId);
      }
      // A cancelled dispatch has no technician; a scheduled one keeps its own unless replaced
      const keepTech = existing?.state === 'scheduled' ? existing.technician_user_id : null;

      const {
        rows: [t],
      } = await client.query(
        `UPDATE tickets SET requires_onsite = TRUE, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [ticketId]
      );
      const {
        rows: [d],
      } = await client.query(
        `INSERT INTO ticket_dispatch (ticket_id, dispatched_by_user_id, scheduled_for, technician_user_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (ticket_id) DO UPDATE
           SET scheduled_for = EXCLUDED.scheduled_for,
               technician_user_id = EXCLUDED.technician_user_id,
               dispatched_by_user_id = EXCLUDED.dispatched_by_user_id,
               state = 'scheduled',
               dispatched_at = NOW(),
               en_route_at = NULL, on_site_at = NULL, work_complete_at = NULL, closed_at = NULL,
               travel_km = NULL, travel_minutes = NULL, prev_ticket_id = NULL, chain_km = NULL,
               straight_km = NULL, travel_method = NULL, chain_method = NULL,
               travel_route_minutes = NULL, chain_straight_km = NULL, road_distance_attempts = 0,
               road_distance_tried_at = NULL, distance_verified = TRUE,
               work_performed = NULL, root_cause = NULL, recommendations = NULL,
               follow_up_required = FALSE, follow_up_notes = NULL, customer_name = NULL,
               customer_signed_at = NULL, closeout_by_user_id = NULL,
               updated_at = NOW()
         RETURNING *`,
        [ticketId, authed(req).userId, scheduled_for ?? null, techId ?? keepTech]
      );
      if (techId !== null) {
        await client.query(
          `UPDATE tickets
             SET assigned_to_user_id = $1, assignment_status = 'pending_acceptance', updated_at = NOW()
           WHERE id = $2`,
          [techId, ticketId]
        );
      }
      return { dispatch: d, ticket: t, staleFiles };
    });

    // After commit, so a rolled-back dispatch never notifies or loses files
    await unlinkAll(staleFiles);
    if (techId !== null) {
      await notify(
        techId,
        ticketId,
        'ticket_assigned',
        `You have been dispatched to ticket #${ticketId}: "${ticket.title.slice(0, 60)}"`
      );
    }

    res.status(201).json(dispatch);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/dispatch/cancel
 * Body: { reason }
 */
const cancelDispatch: Handler = async (req, res, next) => {
  try {
    const ticketId = Number(req.params.id);
    const { reason } = req.body;

    const { dispatch, technicianId, staleFiles } = await withTransaction(async (client) => {
      const {
        rows: [current],
      } = await client.query<DispatchRow>('SELECT * FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE', [
        ticketId,
      ]);
      if (!current) throw httpError(404, 'Dispatch not found');

      const toState = assertTransition(current.state, 'cancel', { isDispatcher: true });
      const {
        rows: [d],
      } = await client.query(
        // A cancelled visit makes no mileage claim: the distances go, the timestamps stay as a record.
        `UPDATE ticket_dispatch SET state = $1,
           travel_km = NULL, travel_minutes = NULL, prev_ticket_id = NULL, chain_km = NULL,
           straight_km = NULL, travel_method = NULL, chain_method = NULL,
           travel_route_minutes = NULL, chain_straight_km = NULL, road_distance_attempts = 0,
           road_distance_tried_at = NULL, distance_verified = TRUE,
           work_performed = NULL, root_cause = NULL, recommendations = NULL,
           follow_up_required = FALSE, follow_up_notes = NULL, customer_name = NULL,
           customer_signed_at = NULL, closeout_by_user_id = NULL,
           updated_at = NOW()
         WHERE ticket_id = $2 RETURNING *`,
        [toState, ticketId]
      );
      // A cancelled row can be a signed closeout (cancel is allowed from work_complete): drop it all
      const staleFiles = await clearVisitFiles(client, ticketId);
      // Only clear the assignment if this dispatch owns it
      await client.query(
        `UPDATE tickets
           SET assigned_to_user_id = NULL, assignment_status = 'unassigned', updated_at = NOW()
         WHERE id = $1 AND assigned_to_user_id = $2`,
        [ticketId, current.technician_user_id]
      );
      return { dispatch: d, technicianId: current.technician_user_id, staleFiles };
    });

    await unlinkAll(staleFiles); // after commit, never inside the transaction

    if (technicianId) {
      await notify(
        technicianId,
        ticketId,
        'ticket_updated',
        `Dispatch for ticket #${ticketId} was cancelled${reason ? `: ${reason}` : ''}`
      );
    }

    res.json(dispatch);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/tickets/:id/dispatch
 */
const getDispatch: Handler = async (req, res, next) => {
  try {
    const {
      rows: [dispatch],
    } = await pool.query(
      `SELECT d.*, tu.name AS technician_name
       FROM ticket_dispatch d LEFT JOIN users tu ON tu.id = d.technician_user_id
       WHERE d.ticket_id = $1`,
      [req.params.id]
    );
    if (!dispatch) return res.status(404).json({ error: 'Dispatch not found' });

    // Requesters get status only: no GPS trail, distances or closeout details
    if (REQUESTER_ROLES.includes(authed(req).role)) {
      const { state, scheduled_for, dispatched_at, en_route_at, on_site_at } = dispatch;
      const { work_complete_at, closed_at, technician_name } = dispatch;
      return res.json({
        state,
        scheduled_for,
        dispatched_at,
        en_route_at,
        on_site_at,
        work_complete_at,
        closed_at,
        technician_name,
      });
    }

    const { rows: stamps } = await pool.query(
      `SELECT kind, lat, lng, accuracy_m, source, captured_at
       FROM dispatch_stamps WHERE ticket_id = $1 ORDER BY captured_at ASC`,
      [req.params.id]
    );
    const { rows: parts } = await pool.query(
      `SELECT id, part_name, part_number, quantity, unit, notes
       FROM dispatch_parts WHERE ticket_id = $1 ORDER BY id`,
      [req.params.id]
    );
    // storage_key stays server-side; the client fetches files by id
    const { rows: attachments } = await pool.query(
      `SELECT id, kind, mime, caption, created_at
       FROM dispatch_attachments WHERE ticket_id = $1 ORDER BY id`,
      [req.params.id]
    );
    res.json({ ...dispatch, stamps, parts, attachments });
  } catch (err) {
    next(err);
  }
};

// ─── Technician endpoints ─────────────────────────────────────────────────────

/**
 * GET /api/dispatch/mine
 */
const getMyJobs: Handler = async (req, res, next) => {
  try {
    const { rows } = await pool.query<TicketRow>(
      `SELECT t.*,
              d.state AS dispatch_state,
              d.scheduled_for,
              d.dispatched_at,
              d.en_route_at,
              d.on_site_at,
              d.work_complete_at
       FROM tickets t
       JOIN ticket_dispatch d ON d.ticket_id = t.id
       WHERE t.assigned_to_user_id = $1
         AND t.requires_onsite = TRUE
         AND t.status <> 'Closed'
       ORDER BY t.priority ASC, COALESCE(d.scheduled_for, d.dispatched_at) ASC`,
      [authed(req).userId]
    );
    res.json(rows.map(enrich));
  } catch (err) {
    next(err);
  }
};

const ACTION_STAMP = {
  en_route: { kind: 'depart', state: 'en_route' },
  on_site: { kind: 'arrive', state: 'on_site' },
};

/**
 * POST /api/tickets/:id/dispatch/en-route | on-site
 * Body: { lat, lng, accuracy_m, source, device_captured_at } (see utils/coords)
 */
const transition =
  (action: keyof typeof ACTION_STAMP): Handler =>
  async (req, res, next) => {
  try {
    const ticketId = Number(req.params.id);
    if (!Number.isInteger(ticketId) || ticketId <= 0) {
      return res.status(400).json({ error: 'Invalid ticket id' });
    }
    const { kind, state: toState } = ACTION_STAMP[action];
    const userId = Number(authed(req).userId);

    const result = await withTransaction(async (client) => {
      // The row lock serialises concurrent requests for the same ticket
      const {
        rows: [dispatch],
      } = await client.query<DispatchRow>('SELECT * FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE', [
        ticketId,
      ]);
      if (!dispatch) throw httpError(404, 'Dispatch not found');

      const {
        rows: [ticket],
      } = await client.query(
        // Locked too: a concurrent accept/decline or reassignment must not interleave with a transition.
        `SELECT assigned_to_user_id, assignment_status, status, created_by_user_id
         FROM tickets WHERE id = $1 FOR UPDATE`,
        [ticketId]
      );
      if (!ticket) throw httpError(404, 'Ticket not found');

      const stamp = validateStamp(req.body);
      if (!stamp.ok) throw httpError(400, stamp.error);
      const pos = stamp.value;

      // Actor check precedes the idempotency short-circuit: a retry must not be a way past authorisation.
      if (ticket.assigned_to_user_id !== userId) {
        return { status: 403, body: { error: `Only the technician may perform ${action}` } };
      }
      // The dispatch row owns the visit's mileage: a takeover mid-visit would attribute A's leg to B.
      // Before the first transition nothing is attributed yet, so a reassignment is free to proceed.
      if (dispatch.en_route_at != null && Number(dispatch.technician_user_id) !== userId) {
        return {
          status: 409,
          body: { error: 'Another technician is already on this visit; re-dispatch it first' },
        };
      }
      if (['Resolved', 'Closed'].includes(ticket.status)) {
        return { status: 409, body: { error: `Ticket is ${ticket.status}` } };
      }
      // Retry of a request that already worked: must precede assertTransition (which would 409 it)
      if (dispatch.state === toState) return { status: 200, body: dispatch };

      try {
        assertTransition(dispatch.state, action, {
          assignmentStatus: ticket.assignment_status,
          isAssignedTechnician: ticket.assigned_to_user_id === userId,
          isDispatcher: false,
        });
      } catch (err) {
        const { status, message } = err as Error & { status?: number };
        if (!status) throw err;
        return { status, body: { error: message, state: dispatch.state } };
      }

      let mine: Pick<StampRow, 'lat' | 'lng' | 'captured_at'> | null = null;
      if (pos.source !== 'unavailable') {
        await client.query(
          `INSERT INTO dispatch_stamps
             (ticket_id, user_id, kind, lat, lng, accuracy_m, source, device_captured_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (ticket_id, kind) DO NOTHING`,
          [
            ticketId,
            userId,
            kind,
            pos.lat,
            pos.lng,
            pos.accuracy_m,
            pos.source,
            pos.device_captured_at,
          ]
        );
        ({
          rows: [mine],
        } = await client.query(
          'SELECT lat, lng, captured_at FROM dispatch_stamps WHERE ticket_id = $1 AND kind = $2',
          [ticketId, kind]
        ));
      }

      let travelKm: number | null = null;
      let travelMinutes: number | null = null;
      let method: string | null = null;
      let straightKm: number | null = null;
      let prevTicketId: number | null = null;
      let chainKm: number | null = null;
      let chainStraightKm: number | null = null;
      let chainMethod: string | null = null;

      if (action === 'on_site' && mine) {
        const {
          rows: [depart],
        } = await client.query(
          `SELECT lat, lng, captured_at FROM dispatch_stamps WHERE ticket_id = $1 AND kind = 'depart'`,
          [ticketId]
        );
        // No depart stamp (GPS refused en route): leave NULL, never invent a zero
        if (depart) {
          const road = await roadDistanceKm(depart, mine);
          travelKm = road.km;
          method = road.method;
          straightKm = haversineKm(depart, mine);
          travelMinutes = Math.round(
            (new Date(mine.captured_at).getTime() - new Date(depart.captured_at).getTime()) / 60000
          );
        }
      }

      if (action === 'en_route' && mine) {
        const { rows: recent } = await client.query<StampRow>(
          // No kind filter: pickPreviousStamp must see a `depart` that is more recent than the
          // last arrive, because that unaccounted stop is what makes chain_km unknowable.
          `SELECT ticket_id, user_id, kind, lat, lng, captured_at FROM dispatch_stamps
           WHERE user_id = $1 AND captured_at > NOW() - make_interval(hours => $2)`,
          [userId, DISPATCH_LOOKBACK_HOURS]
        );
        const prev = pickPreviousStamp(recent, {
          userId,
          ticketId,
          before: mine.captured_at,
        });
        if (prev) {
          prevTicketId = Number(prev.ticket_id);
          chainKm = haversineKm(prev, mine);
          chainStraightKm = chainKm; // baseline the backfill checks an upgraded figure against
          chainMethod = 'haversine';
        }
      }

      const tsCol = action === 'en_route' ? 'en_route_at' : 'on_site_at';
      const verified = dispatch.distance_verified && pos.verified;
      const {
        rows: [updated],
      } = await client.query(
        `UPDATE ticket_dispatch SET
           state = $1, ${tsCol} = NOW(),
           technician_user_id = $10,
           travel_km = COALESCE($2, travel_km),
           travel_minutes = COALESCE($3, travel_minutes),
           travel_method = COALESCE($4, travel_method),
           chain_method = COALESCE($11, chain_method),
           chain_straight_km = COALESCE($12, chain_straight_km),
           straight_km = COALESCE($5, straight_km),
           prev_ticket_id = COALESCE($6, prev_ticket_id),
           chain_km = COALESCE($7, chain_km),
           distance_verified = $8,
           updated_at = NOW()
         WHERE ticket_id = $9 RETURNING *`,
        [
          toState,
          travelKm,
          travelMinutes,
          method,
          straightKm,
          prevTicketId,
          chainKm,
          verified,
          ticketId,
          userId,
          chainMethod,
          chainStraightKm,
        ]
      );

      const ticketStatus = ticketStatusFor(action);
      if (ticketStatus && ticket.status === 'New') {
        await client.query('UPDATE tickets SET status = $1, updated_at = NOW() WHERE id = $2', [
          ticketStatus,
          ticketId,
        ]);
      }
      return {
        status: 200,
        body: updated,
        notify: [dispatch.dispatched_by_user_id, ticket.created_by_user_id],
      };
    });

    // After commit, so a rolled-back transition never notifies
    if (result.notify) {
      const label = action === 'en_route' ? 'is en route to' : 'has arrived at';
      const who = [...new Set(result.notify.filter((id): id is number => id != null && id !== userId))];
      await notifyMany(
        who,
        ticketId,
        `dispatch_${action}`,
        `Technician ${label} ticket #${ticketId}`
      );
    }
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
};

export {
  getBoard,
  getTechnicians,
  suggestTechnician,
  createDispatch,
  cancelDispatch,
  getDispatch,
  getMyJobs,
  transition,
};
