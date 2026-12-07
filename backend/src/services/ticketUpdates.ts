// The one path for ticket field and status changes: validation, derived fields, SLA side effects, audit.
import type { PoolClient } from 'pg';
import { PAUSED_STATUSES, SLA_MINUTES, TICKET_PRIORITIES, TICKET_STATUSES } from '../config/constants.ts';
import { businessMinutesElapsed, slaClockMinutes } from '../utils/sla.ts';
import { allowedTicketFields, formFlag } from '../utils/ticketAccess.ts';
import { diffFields, recordAudit } from './audit.ts';
import { notify, notifyMany, shortTitle } from './notifier.ts';
import { onTicketResolved } from './scheduleManager.ts';
import { emailTicketUpdate } from './ticketMailer.ts';
import type { Role, TicketPriority, TicketRow } from '../types.ts';

// userId null = a background job ('System').
export type Actor = { userId: number | null; name: string; role: Role };

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
const isOneOf = (list: readonly string[], v: unknown) => typeof v === 'string' && list.includes(v);

// Ticket fields whose old and new values go into the audit log.
const AUDITED_FIELDS = ['status', 'priority', 'category', 'title', 'assigned_to_user_id', 'kb_article_id'];
const DONE = ['Resolved', 'Closed'];
// Waiting on someone else: these also pause the ticket's OLA/UC rows (Resolved marks those met instead).
const WAITING = ['Pending Customer', 'On Hold'];

/**
 * Apply `input` (only the fields the actor's role may set) to ticket `ticketId` inside the caller's
 * transaction. Throws { status: 400 | 404 | 409 }. Send notifications after commit (notifyTicketChanges).
 */
async function updateTicketFields(
  client: PoolClient,
  actor: Actor,
  ticketId: number,
  input: Record<string, unknown>,
  auditAction = 'updated'
) {
  const {
    rows: [before],
  } = await client.query<TicketRow>('SELECT * FROM tickets WHERE id = $1 FOR UPDATE', [ticketId]);
  if (!before) throw httpError(404, 'Ticket not found');

  const set: Record<string, unknown> = {};
  for (const key of allowedTicketFields(actor.role)) if (input[key] !== undefined) set[key] = input[key];
  if (Object.keys(set).length === 0) throw httpError(400, 'No valid fields to update');

  if (set.status !== undefined && !isOneOf(TICKET_STATUSES, set.status)) {
    throw httpError(400, `Invalid status. Must be one of: ${TICKET_STATUSES.join(', ')}`);
  }
  if (set.priority !== undefined && !isOneOf(TICKET_PRIORITIES, set.priority)) {
    throw httpError(400, `Invalid priority. Must be one of: ${TICKET_PRIORITIES.join(', ')}`);
  }

  if (set.requires_onsite !== undefined) {
    // Form posts can send the string "false", which is truthy: coerce explicitly
    set.requires_onsite = formFlag(set.requires_onsite);
    // Clearing the flag hides the ticket from the board and /field: an in-flight visit would be stranded.
    if (set.requires_onsite === false) {
      const {
        rows: [live],
      } = await client.query(
        `SELECT state FROM ticket_dispatch WHERE ticket_id = $1 AND state NOT IN ('closed','cancelled')`,
        [ticketId]
      );
      if (live) throw httpError(409, `Visit is ${live.state}; cancel the dispatch before clearing this flag`);
    }
  }

  if (set.status === 'Resolved' && set.resolved_at === undefined) set.resolved_at = new Date();
  if (set.status === 'Closed' && set.closed_at === undefined) set.closed_at = new Date();
  // The SLA target follows the priority.
  if (set.priority !== undefined) set.sla_minutes = SLA_MINUTES[set.priority as TicketPriority];
  if (set.assigned_to_user_id === '') set.assigned_to_user_id = null; // form "Unassigned"
  if (
    set.assigned_to_user_id !== undefined &&
    String(set.assigned_to_user_id ?? '') !== String(before.assigned_to_user_id ?? '')
  ) {
    set.assignment_status = set.assigned_to_user_id ? 'pending_acceptance' : 'unassigned';
  }

  // SLA pause: entering a paused status stops the clock; leaving one banks the paused clock minutes.
  const now = new Date();
  const pausing = PAUSED_STATUSES.includes(String(set.status ?? before.status));
  if (pausing && !before.sla_paused_at) set.sla_paused_at = now;
  if (!pausing && before.sla_paused_at) {
    set.sla_paused_minutes =
      before.sla_paused_minutes + Math.round(slaClockMinutes(before, before.sla_paused_at, now));
    set.sla_paused_at = null;
  }

  // Column names come from allowedTicketFields or this function, never from the request.
  const keys = Object.keys(set);
  const {
    rows: [after],
  } = await client.query<TicketRow>(
    `UPDATE tickets SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = NOW()
     WHERE id = $${keys.length + 1} RETURNING *`,
    [...Object.values(set), ticketId]
  );

  if (WAITING.includes(after.status) && !WAITING.includes(before.status)) {
    await client.query(
      `UPDATE ticket_slas SET status = 'paused', paused_at = $2 WHERE ticket_id = $1 AND status = 'active'`,
      [ticketId, now]
    );
  }
  if (WAITING.includes(before.status) && !WAITING.includes(after.status)) {
    // Resume before any "met" below, so the paused minutes are banked first.
    const { rows } = await client.query<{ id: number; paused_at: Date; applies_business_hours: boolean }>(
      `SELECT ts.id, ts.paused_at, sd.applies_business_hours
       FROM ticket_slas ts JOIN sla_definitions sd ON sd.id = ts.definition_id
       WHERE ts.ticket_id = $1 AND ts.status = 'paused'`,
      [ticketId]
    );
    for (const r of rows) {
      const mins = r.applies_business_hours
        ? businessMinutesElapsed(r.paused_at, now)
        : (now.getTime() - r.paused_at.getTime()) / 60000;
      await client.query(
        `UPDATE ticket_slas SET status = 'active', paused_at = NULL, paused_minutes = paused_minutes + $2 WHERE id = $1`,
        [r.id, Math.round(mins)]
      );
    }
  }
  if (after.status !== before.status && DONE.includes(after.status)) {
    await client.query(
      `UPDATE ticket_slas SET status = 'met', met_at = NOW() WHERE ticket_id = $1 AND status = 'active'`,
      [ticketId]
    );
  }

  // Long text fields are recorded by name only, so the log never copies their content.
  const changes = [
    ...diffFields(before, after, AUDITED_FIELDS),
    ...diffFields(before, after, ['description', 'resolution_notes']).map((c) => ({ ...c, old: null, new: null })),
  ];
  if (changes.length) {
    await recordAudit(client, {
      entityType: 'ticket',
      entityId: ticketId,
      action: auditAction,
      actor: { userId: actor.userId, name: actor.name },
      changes,
    });
  }
  return { before, after };
}

function statusMessage(status: string, title: string) {
  const map: Partial<Record<string, string>> = {
    'In Progress': `Work has started on your ticket "${title}"`,
    Resolved: `Your ticket "${title}" has been resolved`,
    Closed: `Your ticket "${title}" has been closed`,
    Escalated: `Your ticket "${title}" has been escalated for priority handling`,
  };
  return map[status] ?? `Your ticket "${title}" status updated to ${status}`;
}

/** After commit: tell the requester and assignee about a status change, and a new assignee about the assignment. */
async function notifyTicketChanges(before: TicketRow, after: TicketRow, actor: Pick<Actor, 'userId'>) {
  const short = shortTitle(after.title);
  if (after.status !== before.status) {
    const recipients = new Set<number>();
    for (const id of [after.created_by_user_id, after.assigned_to_user_id]) {
      if (id && id !== actor.userId) recipients.add(id);
    }
    await notifyMany([...recipients], after.id, 'ticket_updated', statusMessage(after.status, short));
    await emailTicketUpdate(after, { body: `Status: ${before.status} → ${after.status}`, kind: 'status' });
    // Transition the assigned agent from busy → available/on_duty
    if (DONE.includes(after.status)) onTicketResolved(after.assigned_to_user_id).catch(() => {});
  }
  if (
    after.assigned_to_user_id &&
    after.assigned_to_user_id !== before.assigned_to_user_id &&
    after.assigned_to_user_id !== actor.userId
  ) {
    await notify(after.assigned_to_user_id, after.id, 'ticket_assigned', `You have been assigned ticket #${after.id}: "${short}"`);
  }
}

export { updateTicketFields, notifyTicketChanges };
