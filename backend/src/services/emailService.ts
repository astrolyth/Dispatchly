/**
 * Shared logic for turning an inbound email into a Dispatchly ticket.
 * Used by both the webhook endpoint and the IMAP poller.
 */
import pool from '../db/pool.ts';
import { SLA_MINUTES } from '../config/constants.ts';
import type { TicketRow } from '../types.ts';
import { spawnTicketSlas } from '../controllers/ticketController.ts';
import { autoAssign } from './skillsRouter.ts';
import { recordAudit } from './audit.ts';
import { withTransaction } from '../db/tx.ts';
import { notify } from './notifier.ts';
import { normalizeAddress, parseTicketRef, stripQuotedReply } from './emailThreading.ts';
import { emailTicketUpdate } from './ticketMailer.ts';
import { notifyTicketChanges, updateTicketFields, type Actor } from './ticketUpdates.ts';
import { insertTicketFiles, maxBytes, MAX_FILES, type IncomingFile } from '../controllers/attachmentController.ts';
import { removeKey } from './attachmentStore.ts';


/**
 * Parse the requester name from an email address string.
 * "Jane Smith <jane@hospital.org>" → "Jane Smith"
 * "jane@hospital.org"             → "jane"
 */
function parseDisplayName(from?: string) {
  if (!from) return 'Unknown';
  const match = from.match(/^"?([^"<]+)"?\s*</);
  if (match) return match[1].trim();
  // Just an email address — use the local part
  return from
    .split('@')[0]
    .replace(/[._-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function parseEmailAddress(from?: string) {
  if (!from) return null;
  const match = from.match(/<([^>]+)>/);
  return match ? match[1] : from.trim();
}

// What both inbound paths (webhook, IMAP poller) pass in.
interface InboundEmail {
  from?: string;
  subject?: string;
  text?: string | false; // mailparser types a missing HTML body as false
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  cc?: string[];
  attachments?: IncomingFile[];
}

// Email-sourced changes run with field rights; the audit row says who.
const EMAIL_ACTOR: Actor = { userId: null, name: 'Email', role: 'admin' };
const MAX_CC_WATCHERS = 20;

// Inbound files under the same limits as uploads; anything else is dropped, not fatal.
const acceptedFiles = (files: IncomingFile[] = []) =>
  files.filter((f) => f.buffer.length > 0 && f.buffer.length <= maxBytes()).slice(0, MAX_FILES);

/** The open ticket this email replies to, or null. Only the requester or a watcher may thread (anti-spoofing). */
async function findThread(email: InboundEmail) {
  const ref = parseTicketRef(email);
  let ticketId = ref.ticketId;
  if (ticketId === null && ref.messageIds.length) {
    const { rows } = await pool.query<{ ticket_id: number }>(
      'SELECT ticket_id FROM email_messages WHERE message_id = ANY($1) LIMIT 1',
      [ref.messageIds]
    );
    ticketId = rows[0]?.ticket_id ?? null;
  }
  if (ticketId === null || !email.from) return null;
  const sender = normalizeAddress(email.from);
  const { rows } = await pool.query<TicketRow>(
    `SELECT t.* FROM tickets t
     WHERE t.id = $1 AND t.status <> 'Closed'
       AND (lower(t.requester_email) = $2
            OR EXISTS (SELECT 1 FROM ticket_watchers w WHERE w.ticket_id = t.id AND w.email = $2))`,
    [ticketId, sender]
  );
  return rows[0] ?? null;
}

/**
 * Turn an inbound email into a comment on the ticket it replies to, or into a new ticket.
 * Returns null when this Message-ID was already processed.
 */
async function createTicketFromEmail(email: InboundEmail): Promise<{ ticket: TicketRow; threaded: boolean } | null> {
  const { messageId } = email;
  // Dedup — ignore emails we've already processed
  if (messageId) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM tickets WHERE email_message_id = $1
       UNION ALL SELECT 1 FROM email_messages WHERE message_id = $1`,
      [messageId]
    );
    if (rowCount) return null;
  }

  const thread = await findThread(email);
  if (thread) return { ticket: await addEmailReply(thread, email), threaded: true };
  return { ticket: await newTicketFromEmail(email), threaded: false };
}

async function addEmailReply(ticket: TicketRow, email: InboundEmail) {
  const author = parseDisplayName(email.from);
  const body = stripQuotedReply(email.text || '(No body)');
  const written: string[] = [];
  const result = await withTransaction(async (client) => {
    const {
      rows: [comment],
    } = await client.query<{ id: number }>(
      `INSERT INTO ticket_comments (ticket_id, author, body, is_internal, source) VALUES ($1, $2, $3, FALSE, 'email') RETURNING id`,
      [ticket.id, author, body]
    );
    const files = acceptedFiles(email.attachments);
    if (files.length) {
      await insertTicketFiles(client, {
        ticketId: ticket.id,
        files,
        uploader: { userId: null, name: author },
        internal: false,
        commentId: comment.id,
        written,
      });
    }
    if (email.messageId) {
      await client.query(`INSERT INTO email_messages (message_id, ticket_id, direction) VALUES ($1, $2, 'in')`, [
        email.messageId,
        ticket.id,
      ]);
    }
    await recordAudit(client, {
      entityType: 'ticket',
      entityId: ticket.id,
      action: 'commented',
      actor: { name: author },
      changes: [{ field: 'comment', old: null, new: 'public' }],
    });
    // The customer answered: waiting or resolved tickets go back to work (the SLA clock resumes).
    if (ticket.status === 'Pending Customer' || ticket.status === 'Resolved') {
      return updateTicketFields(client, EMAIL_ACTOR, ticket.id, { status: 'In Progress', resolved_at: null, closed_at: null });
    }
    return null;
  }).catch(async (err) => {
    for (const key of written) await removeKey(key).catch(() => {});
    throw err;
  });

  // After commit
  if (result) await notifyTicketChanges(result.before, result.after, EMAIL_ACTOR);
  if (ticket.assigned_to_user_id) {
    await notify(ticket.assigned_to_user_id, ticket.id, 'ticket_replied', `${author} replied by email on ticket #${ticket.id}`);
  }
  await emailTicketUpdate(ticket, { body, kind: 'reply', actorEmail: email.from });
  return result?.after ?? ticket;
}

async function newTicketFromEmail(email: InboundEmail) {
  const { from, subject, text, messageId } = email;
  const requesterName = parseDisplayName(from);
  const requesterEmail = parseEmailAddress(from);
  const title = (subject || 'No subject').slice(0, 200).trim();
  const description = (text || '(No body)').trim();
  const sender = from ? normalizeAddress(from) : null;
  const support = process.env.SUPPORT_EMAIL ? normalizeAddress(process.env.SUPPORT_EMAIL) : null;
  const ccs = [...new Set((email.cc ?? []).map(normalizeAddress))]
    .filter((a) => a.includes('@') && a !== sender && a !== support)
    .slice(0, MAX_CC_WATCHERS);
  const written: string[] = [];

  const ticket = await withTransaction(async (client) => {
    const {
      rows: [t],
    } = await client.query<TicketRow>(
      `INSERT INTO tickets
         (requester_name, requester_email, title, description,
          type, priority, sla_minutes,
          source, email_message_id, email_from,
          status)
       VALUES ($1,$2,$3,$4,'Incident','P3',$5,'email',$6,$7,'New')
       RETURNING *`,
      [requesterName, requesterEmail, title, description, SLA_MINUTES.P3, messageId || null, from || null]
    );
    for (const cc of ccs) {
      await client.query(
        `INSERT INTO ticket_watchers (ticket_id, email, user_id)
         VALUES ($1, $2, (SELECT id FROM users WHERE lower(email) = $2 AND is_active))
         ON CONFLICT DO NOTHING`,
        [t.id, cc]
      );
    }
    const files = acceptedFiles(email.attachments);
    if (files.length) {
      await insertTicketFiles(client, {
        ticketId: t.id,
        files,
        uploader: { userId: null, name: requesterName },
        internal: false,
        commentId: null,
        written,
      });
    }
    if (messageId) {
      await client.query(`INSERT INTO email_messages (message_id, ticket_id, direction) VALUES ($1, $2, 'in')`, [
        messageId,
        t.id,
      ]);
    }
    await recordAudit(client, { entityType: 'ticket', entityId: t.id, action: 'created', actor: { name: 'System (email)' } });
    return t;
  }).catch(async (err) => {
    for (const key of written) await removeKey(key).catch(() => {});
    throw err;
  });

  // Same follow-up as POST /api/tickets: SLA definitions and skills-based assignment (both non-fatal).
  await spawnTicketSlas(ticket.id, ticket.priority, ticket.category);
  await autoAssign(ticket).catch((err) => console.error('[emailService] autoAssign:', err.message));
  // The confirmation carries the [DSP-#id] tag the requester replies to.
  await emailTicketUpdate(ticket, { body: `Ticket #${ticket.id}: ${ticket.title}`, kind: 'created' });
  return ticket;
}

export { createTicketFromEmail, parseDisplayName, parseEmailAddress };
