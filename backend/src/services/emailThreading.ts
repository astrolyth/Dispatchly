// Pure helpers that tie emails to tickets: the subject tag, Message-ID headers, quoted-reply stripping.

const TAG = /\[DSP-#(\d{1,10})\]/;

/** The tag put in every outbound subject, e.g. [DSP-#42]. */
const ticketTag = (id: number) => `[DSP-#${id}]`;

/** Ticket id from the subject tag, and Message-IDs from In-Reply-To then References (deduped, brackets kept). */
function parseTicketRef({ subject, inReplyTo, references }: { subject?: string; inReplyTo?: string; references?: string }) {
  const m = subject?.match(TAG);
  const id = m ? Number(m[1]) : null;
  const ticketId = id !== null && id > 0 && id <= 2147483647 ? id : null; // fits Postgres int4
  const ids = [inReplyTo, references].flatMap((h) => (h ?? '').split(/\s+/)).filter(Boolean);
  return { ticketId, messageIds: [...new Set(ids)] };
}

const QUOTE_START = [/^On .+ wrote:$/, /^-{2,}\s*Original Message\s*-{2,}/i, /^>/];

/** The new text of a reply: everything before the first quote marker. Falls back to the whole text. */
function stripQuotedReply(text: string) {
  const lines = text.split(/\r?\n/);
  const cut = lines.findIndex(
    (line, i) =>
      QUOTE_START.some((re) => re.test(line.trim())) ||
      // Outlook: a "From:" header block after a blank line
      (i > 0 && lines[i - 1].trim() === '' && /^From: /.test(line))
  );
  const kept = (cut === -1 ? text : lines.slice(0, cut).join('\n')).trim();
  return kept || text.trim();
}

/** Lowercase bare address from "Name <a@b>" or "a@b". */
const normalizeAddress = (s: string) => (s.match(/<([^>]+)>/)?.[1] ?? s).trim().toLowerCase();

export { ticketTag, parseTicketRef, stripQuotedReply, normalizeAddress };
