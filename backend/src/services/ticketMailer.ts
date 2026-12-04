// Outbound ticket email that customers can reply to: the subject carries [DSP-#id] and every
// Message-ID is stored, so the reply threads back into the ticket (emailService.createTicketFromEmail).
import pool from '../db/pool.ts';
import { APP_URL, FROM, getTransporter } from './emailNotifier.ts';
import { normalizeAddress, ticketTag } from './emailThreading.ts';
import type { TicketRow } from '../types.ts';

type MailTicket = Pick<TicketRow, 'id' | 'title' | 'requester_email' | 'created_by_user_id'>;

/**
 * Send `body` to the requester and watchers, one message each (no one sees the others' addresses),
 * skipping `actorEmail`. Portal requesters (created_by_user_id set) already get notifier emails,
 * so only email-only requesters are included here. No-op without SMTP. Never call for internal notes.
 */
async function emailTicketUpdate(
  ticket: MailTicket,
  { body, kind, actorEmail }: { body: string; kind: 'reply' | 'status' | 'created'; actorEmail?: string | null }
) {
  const transporter = getTransporter();
  if (!transporter) return;

  const { rows } = await pool.query<{ email: string }>('SELECT email FROM ticket_watchers WHERE ticket_id = $1', [
    ticket.id,
  ]);
  const requester = ticket.created_by_user_id ? [] : [ticket.requester_email];
  const skip = actorEmail ? normalizeAddress(actorEmail) : null;
  const to = [...new Set([...requester, ...rows.map((r) => r.email)].filter((e): e is string => !!e).map(normalizeAddress))].filter(
    (a) => a !== skip
  );
  if (to.length === 0) return;

  const intro = kind === 'created' ? 'We received your request. Reply to this email to add to it.\n\n' : '';
  const text = `${intro}${body}\n\n—\nReply to this email to add a comment. View the ticket: ${APP_URL}/tickets/${ticket.id}`;
  for (const addr of to) {
    try {
      const info = await transporter.sendMail({
        from: FROM,
        to: addr,
        replyTo: process.env.SUPPORT_EMAIL || undefined,
        subject: `${ticketTag(ticket.id)} ${ticket.title}`,
        text,
      });
      if (info?.messageId) {
        await pool.query(
          `INSERT INTO email_messages (message_id, ticket_id, direction) VALUES ($1, $2, 'out') ON CONFLICT DO NOTHING`,
          [info.messageId, ticket.id]
        );
      }
    } catch (err) {
      // Non-fatal; no address in the log (personal data).
      console.error(`[TicketMailer] ${kind} email for ticket ${ticket.id} failed:`, (err as Error).message);
    }
  }
}

export { emailTicketUpdate };
