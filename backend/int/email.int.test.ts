// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Transporter } from 'nodemailer';
import pool from '../src/db/pool.ts';
import { __setTransportForTests } from '../src/services/emailNotifier.ts';
import type { TicketRow } from '../src/types.ts';
import { api, createUser, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

const SECRET = 'test-webhook-secret';
process.env.EMAIL_WEBHOOK_SECRET = SECRET;

// Records what would be sent; each message gets a fresh Message-ID like a real transport.
type Sent = { to: string; subject: string; text: string; replyTo?: string };
const sent: Sent[] = [];
let n = 0;
__setTransportForTests({
  sendMail: async (m: Sent) => {
    sent.push(m);
    return { messageId: `<out${++n}@dispatchly.test>` };
  },
} as unknown as Transporter);

let app: Awaited<ReturnType<typeof startTestApp>>;
let agentCookie: string;
before(async () => {
  await resetDb();
  app = await startTestApp();
  agentCookie = await loginAs(app.baseUrl, await createUser({ role: 'agent' }));
});
beforeEach(() => {
  sent.length = 0;
});
after(async () => {
  await app.close();
  await pool.end();
});

type Inbound = { ok: boolean; ticketId: number; threaded: boolean; duplicate?: boolean };
let seq = 0;
async function inbound(body: Record<string, unknown>) {
  const res = await fetch(`${app.baseUrl}/api/email/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-secret': SECRET },
    body: JSON.stringify({ messageId: `<in${++seq}@ex.test>`, ...body }),
  });
  return { status: res.status, json: (await res.json()) as Inbound };
}
const ticketRow = async (id: number) => (await pool.query<TicketRow>('SELECT * FROM tickets WHERE id = $1', [id])).rows[0];
const lastComment = async (id: number) =>
  (await pool.query('SELECT body, source, is_internal FROM ticket_comments WHERE ticket_id = $1 ORDER BY id DESC LIMIT 1', [id]))
    .rows[0];

async function newEmailTicket() {
  const r = await inbound({ from: 'Jane <jane@ex.test>', subject: 'VPN down', text: 'Cannot connect' });
  assert.equal(r.status, 201);
  return r.json.ticketId;
}

test('a new email ticket confirms to the requester with the tag to reply to', async () => {
  const id = await newEmailTicket();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'jane@ex.test');
  assert.equal(sent[0].subject, `[DSP-#${id}] VPN down`);
  const { rows } = await pool.query('SELECT direction FROM email_messages WHERE ticket_id = $1 ORDER BY direction', [id]);
  assert.deepEqual(rows.map((r) => r.direction), ['in', 'out']);
});

test('reply with tag from requester threads into ticket and resumes SLA', async () => {
  const id = await newEmailTicket();
  await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${id}`, { status: 'Pending Customer' });
  const r = await inbound({
    from: 'Jane <JANE@ex.test>',
    subject: `Re: [DSP-#${id}] VPN down`,
    text: 'Fixed?\n\nOn Mon X wrote:\n> old',
  });
  assert.equal(r.json.threaded, true);
  assert.equal(r.json.ticketId, id);
  const t = await ticketRow(id);
  assert.equal(t.status, 'In Progress');
  assert.equal(t.sla_paused_at, null);
  assert.deepEqual(await lastComment(id), { body: 'Fixed?', source: 'email', is_internal: false });
});

test('reply with a valid tag from a stranger opens a new ticket instead', async () => {
  const id = await newEmailTicket();
  const r = await inbound({ from: 'mallory@evil.test', subject: `Re: [DSP-#${id}] VPN down`, text: 'hi' });
  assert.equal(r.json.threaded, false);
  assert.notEqual(r.json.ticketId, id);
  assert.equal(await lastComment(id), undefined);
});

test('reply matched by In-Reply-To without a tag', async () => {
  const id = await newEmailTicket();
  const { rows: [out] } = await pool.query(`SELECT message_id FROM email_messages WHERE ticket_id = $1 AND direction = 'out'`, [id]);
  const r = await inbound({ from: 'jane@ex.test', subject: 'Re: VPN down', text: 'Still broken', inReplyTo: out.message_id });
  assert.equal(r.json.threaded, true);
  assert.equal(r.json.ticketId, id);
});

test('a reply to a closed ticket opens a new one', async () => {
  const id = await newEmailTicket();
  await pool.query(`UPDATE tickets SET status = 'Closed' WHERE id = $1`, [id]);
  const r = await inbound({ from: 'jane@ex.test', subject: `Re: [DSP-#${id}] VPN down`, text: 'again' });
  assert.equal(r.json.threaded, false);
  assert.notEqual(r.json.ticketId, id);
});

test('the same Message-ID twice is processed once', async () => {
  const body = { from: 'jane@ex.test', subject: 'Dup', text: 'x', messageId: '<dup@ex.test>' };
  assert.equal((await inbound(body)).status, 201);
  const again = await inbound(body);
  assert.equal(again.json.duplicate, true);
});

test('cc addresses become watchers on a new email ticket', async () => {
  const r = await inbound({ from: 'jane@ex.test', subject: 'Laptop', text: 'x', cc: ['Bob <BOB@ex.test>', 'jane@ex.test'] });
  const { rows } = await pool.query('SELECT email FROM ticket_watchers WHERE ticket_id = $1', [r.json.ticketId]);
  assert.deepEqual(rows.map((w) => w.email), ['bob@ex.test']);
});

test('staff public comment emails requester and watchers; internal note emails nobody', async () => {
  const id = await newEmailTicket();
  await pool.query(`INSERT INTO ticket_watchers (ticket_id, email) VALUES ($1, 'watcher@ex.test')`, [id]);
  sent.length = 0;
  await api(app.baseUrl, agentCookie, 'POST', `/api/tickets/${id}/comments`, { body: 'internal', is_internal: true });
  assert.equal(sent.length, 0);
  await api(app.baseUrl, agentCookie, 'POST', `/api/tickets/${id}/comments`, { body: 'Try again now' });
  assert.deepEqual(sent.map((m) => m.to).sort(), ['jane@ex.test', 'watcher@ex.test']);
  assert.match(sent[0].text, /Try again now/);
  assert.equal(sent[0].subject, `[DSP-#${id}] VPN down`);
});

// ─── Watchers (Task 4.3) ─────────────────────────────────────────────────────

test('a watching client can open the ticket without internal comments; others still get 403', async () => {
  const owner = await createUser({ role: 'client' });
  const watcher = await createUser({ role: 'client' });
  const stranger = await createUser({ role: 'client' });
  const ownerCookie = await loginAs(app.baseUrl, owner);
  const watcherCookie = await loginAs(app.baseUrl, watcher);
  const { rows: [t] } = await pool.query<TicketRow>(
    `INSERT INTO tickets (requester_name, requester_email, title, description, created_by_user_id)
     VALUES ('O', $1, 'Shared', 'd', $2) RETURNING *`,
    [owner.email, owner.id]
  );
  await api(app.baseUrl, agentCookie, 'POST', `/api/tickets/${t.id}/comments`, { body: 'staff only', is_internal: true });

  assert.equal((await api(app.baseUrl, watcherCookie, 'GET', `/api/tickets/${t.id}`)).status, 403);
  const add = await api(app.baseUrl, ownerCookie, 'POST', `/api/tickets/${t.id}/watchers`, { email: watcher.email.toUpperCase() });
  assert.equal(add.status, 201);

  const view = await api<{ comments: { body: string }[] }>(app.baseUrl, watcherCookie, 'GET', `/api/tickets/${t.id}`);
  assert.equal(view.status, 200);
  assert.ok(!view.json.comments.some((c) => c.body === 'staff only'));
  const list = await api<{ tickets: { id: number }[] }>(app.baseUrl, watcherCookie, 'GET', '/api/tickets');
  assert.ok(list.json.tickets.some((x) => x.id === t.id));
  const w = await api<{ watchers: { email: string; name: string | null }[] }>(app.baseUrl, watcherCookie, 'GET', `/api/tickets/${t.id}/watchers`);
  assert.deepEqual(w.json.watchers.map((x) => [x.email, x.name]), [[watcher.email.toLowerCase(), watcher.name]]);

  const strangerCookie = await loginAs(app.baseUrl, stranger);
  assert.equal((await api(app.baseUrl, strangerCookie, 'GET', `/api/tickets/${t.id}`)).status, 403);
  // A watcher cannot add more people; only the owner or staff can
  assert.equal((await api(app.baseUrl, watcherCookie, 'POST', `/api/tickets/${t.id}/watchers`, { email: 'x@ex.test' })).status, 403);
});

test('watchers: bad email → 400, the 21st → 400, removal by staff or the watcher', async () => {
  const { rows: [t] } = await pool.query<TicketRow>(
    `INSERT INTO tickets (requester_name, title, description) VALUES ('R', 'Many', 'd') RETURNING *`
  );
  const url = `/api/tickets/${t.id}/watchers`;
  assert.equal((await api(app.baseUrl, agentCookie, 'POST', url, { email: 'not-an-email' })).status, 400);
  for (let i = 0; i < 20; i++) {
    assert.equal((await api(app.baseUrl, agentCookie, 'POST', url, { email: `w${i}@ex.test` })).status, 201);
  }
  assert.equal((await api(app.baseUrl, agentCookie, 'POST', url, { email: 'w20@ex.test' })).status, 400);

  const w = await api<{ watchers: { id: number }[] }>(app.baseUrl, agentCookie, 'GET', url);
  const client = await createUser({ role: 'client' });
  const clientCookie = await loginAs(app.baseUrl, client);
  assert.equal((await api(app.baseUrl, clientCookie, 'DELETE', `${url}/${w.json.watchers[0].id}`)).status, 403);
  assert.equal((await api(app.baseUrl, agentCookie, 'DELETE', `${url}/${w.json.watchers[0].id}`)).status, 200);
  const { rows } = await pool.query(`SELECT action FROM audit_events WHERE entity_id = $1 AND action LIKE 'watcher_%'`, [t.id]);
  assert.ok(rows.some((r) => r.action === 'watcher_removed'));
});
