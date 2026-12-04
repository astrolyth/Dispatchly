import { timingSafeEqual } from 'node:crypto';
import { createTicketFromEmail } from '../services/emailService.ts';
import type { Response } from 'express';
import type { Req } from '../types.ts';

// Constant-time compare; never throws on non-strings. Length is allowed to leak.
function secretsMatch(provided: unknown, secret: unknown) {
  if (typeof provided !== 'string' || typeof secret !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * POST /api/email/inbound
 *
 * Webhook endpoint compatible with:
 *   - SendGrid Inbound Parse
 *   - Mailgun Routes
 *   - Postmark Inbound
 *   - Any custom relay that POSTs JSON
 *
 * Expected body (JSON):
 *   { from, subject, text, messageId, inReplyTo?, references?, cc?: string[] }
 * Attachments are not accepted here (the JSON body limit is 100 KB); the IMAP poller takes them.
 * A reply from the requester or a watcher threads into its ticket; anything else opens a ticket.
 *
 * The endpoint is secured by a shared secret in EMAIL_WEBHOOK_SECRET.
 * If not set, the endpoint is open (useful for dev/testing).
 */
async function inboundEmail(req: Req, res: Response) {
  // Unauthenticated public endpoint: refuse to run without a shared secret
  const secret = process.env.EMAIL_WEBHOOK_SECRET;
  if (!secret) {
    return res
      .status(503)
      .json({ error: 'Inbound email webhook is disabled (EMAIL_WEBHOOK_SECRET not set)' });
  }
  const provided = req.headers['x-webhook-secret'] || req.body.secret;
  if (!secretsMatch(provided, secret)) {
    return res.status(401).json({ error: 'Invalid webhook secret' });
  }

  // JSON webhook payload (shape documented above). Strings only; anything else is ignored.
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const b = req.body as Record<string, unknown>;
  const [from, subject, text, messageId] = [str(b.from), str(b.subject), str(b.text), str(b.messageId)];
  const cc = Array.isArray(b.cc) ? b.cc.filter((x): x is string => typeof x === 'string') : undefined;

  if (!from && !subject) {
    return res.status(400).json({ error: 'from or subject is required' });
  }

  const result = await createTicketFromEmail({
    from,
    subject,
    text,
    messageId,
    inReplyTo: str(b.inReplyTo),
    references: str(b.references),
    cc,
  });

  if (!result) {
    // Deduplicated — this messageId was already processed
    return res.json({ ok: true, duplicate: true });
  }

  res.status(result.threaded ? 200 : 201).json({ ok: true, ticketId: result.ticket.id, threaded: result.threaded });
}

export { inboundEmail, secretsMatch };
