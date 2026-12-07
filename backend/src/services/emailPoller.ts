/**
 * Optional IMAP email poller.
 *
 * Polls a mailbox every 2 minutes and creates tickets from unread emails.
 * Only starts if EMAIL_IMAP_HOST is set in .env.
 *
 * Required .env variables:
 *   EMAIL_IMAP_HOST     e.g. imap.gmail.com
 *   EMAIL_IMAP_PORT     e.g. 993
 *   EMAIL_IMAP_USER     e.g. helpdesk@yourcompany.com
 *   EMAIL_IMAP_PASS     App password (not your login password)
 *
 * For Gmail: enable "Less secure app access" or use an App Password.
 * For Outlook/365: use IMAP with OAuth2 or App Password.
 */
import cron from 'node-cron';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { createTicketFromEmail } from './emailService.ts';

let pollerStarted = false;

const newClient = () =>
  new ImapFlow({
    host: process.env.EMAIL_IMAP_HOST ?? '', // start() only schedules polling when this is set
    port: parseInt(process.env.EMAIL_IMAP_PORT || '993', 10),
    secure: true,
    auth: {
      user: process.env.EMAIL_IMAP_USER ?? '',
      pass: process.env.EMAIL_IMAP_PASS,
    },
    logger: false,
  });

// `client` is a parameter so the test can pass a fake mailbox.
async function pollOnce(client: ImapFlow = newClient()) {
  try {
    await client.connect();
    await client.mailboxOpen('INBOX');

    // Find unseen messages
    const messages = await client.search({ seen: false });
    if (messages === false) throw new Error('IMAP search failed'); // logged by the catch below
    if (messages.length === 0) {
      await client.logout();
      return;
    }

    let created = 0;
    const handled: number[] = [];
    for await (const msg of client.fetch(messages, { source: true })) {
      if (!msg.source) continue; // requested with { source: true }, so always present
      const parsed = await simpleParser(msg.source);
      const refs = parsed.references;
      const result = await createTicketFromEmail({
        from: parsed.from?.text ?? '',
        subject: parsed.subject ?? '',
        text: parsed.text ?? parsed.html ?? '',
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: Array.isArray(refs) ? refs.join(' ') : refs,
        cc: (Array.isArray(parsed.cc) ? parsed.cc : parsed.cc ? [parsed.cc] : []).flatMap((a) =>
          a.value.map((v) => v.address ?? '').filter(Boolean)
        ),
        attachments: parsed.attachments.map((a) => ({
          name: a.filename ?? 'attachment',
          mime: a.contentType,
          buffer: a.content,
        })),
      });
      if (result) created++;
      handled.push(msg.seq); // new or duplicate: either way it is done
    }
    // After the loop: imapflow runs one command at a time, so flagging inside fetch() deadlocks.
    if (handled.length) await client.messageFlagsAdd(handled, ['\\Seen']);

    if (created > 0) {
      console.log(`[EmailPoller] Created ${created} ticket(s) from email`);
    }

    await client.logout();
  } catch (err) {
    console.error('[EmailPoller] Error:', (err as Error).message);
    try {
      await client.logout();
    } catch {}
  }
}

function start() {
  if (pollerStarted) return;

  if (!process.env.EMAIL_IMAP_HOST) {
    console.log('[EmailPoller] EMAIL_IMAP_HOST not set — IMAP polling disabled');
    console.log('[EmailPoller] Use POST /api/email/inbound for webhook-based email-to-ticket');
    return;
  }

  pollerStarted = true;
  console.log(`[EmailPoller] Polling ${process.env.EMAIL_IMAP_HOST} every 2 minutes`);

  // Run immediately on startup, then every 2 minutes
  pollOnce();
  cron.schedule('*/2 * * * *', () => pollOnce()); // cron passes its own argument
}

export { start, pollOnce };
