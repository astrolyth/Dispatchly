// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db/pool.ts';
import type { TicketRow } from '../src/types.ts';
import { runAutoClose } from '../src/services/autoClose.ts';
import { api, createUser, insertTicket, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

let app: Awaited<ReturnType<typeof startTestApp>>;
let agentCookie: string;
before(async () => {
  await resetDb();
  app = await startTestApp();
  agentCookie = await loginAs(app.baseUrl, await createUser({ role: 'agent' }));
});
after(async () => {
  await app.close();
  await pool.end();
});

const ticketRow = async (id: number) =>
  (await pool.query<TicketRow>('SELECT * FROM tickets WHERE id = $1', [id])).rows[0];

test('invalid status is rejected with 400 and nothing changes', async () => {
  const t = await insertTicket();
  const r = await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { status: 'Bogus', title: 'changed' });
  assert.equal(r.status, 400);
  const row = await ticketRow(t.id);
  assert.equal(row.status, 'New');
  assert.equal(row.title, t.title);
});

test('invalid priority is rejected with 400', async () => {
  const t = await insertTicket();
  assert.equal((await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { priority: 'P9' })).status, 400);
});

test('resolving marks the ticket SLAs met inside the same update', async () => {
  const t = await insertTicket({ priority: 'P1', sla_minutes: 60 });
  const { rows: [def] } = await pool.query<{ id: number }>('SELECT id FROM sla_definitions LIMIT 1');
  await pool.query('INSERT INTO ticket_slas (ticket_id, definition_id) VALUES ($1, $2)', [t.id, def.id]);
  const r = await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { status: 'Resolved' });
  assert.equal(r.status, 200);
  const { rows } = await pool.query('SELECT status FROM ticket_slas WHERE ticket_id = $1', [t.id]);
  assert.deepEqual(rows.map((x) => x.status), ['met']);
  assert.ok((await ticketRow(t.id)).resolved_at);
});

test('pause → resume accumulates paused minutes (24/7 clock)', async () => {
  const t = await insertTicket({ priority: 'P1', sla_minutes: 60 });
  await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { status: 'Pending Customer' });
  assert.ok((await ticketRow(t.id)).sla_paused_at);
  await pool.query("UPDATE tickets SET sla_paused_at = NOW() - INTERVAL '45 minutes' WHERE id = $1", [t.id]);
  const r = await api<{ sla: { isPaused: boolean } }>(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, {
    status: 'In Progress',
  });
  assert.equal(r.status, 200);
  const row = await ticketRow(t.id);
  assert.equal(row.sla_paused_at, null);
  assert.ok(row.sla_paused_minutes >= 45);
});

test('waiting states pause the ticket SLA rows too, and resume them', async () => {
  const t = await insertTicket({ priority: 'P1', sla_minutes: 60 });
  const { rows: [def] } = await pool.query<{ id: number }>(
    'SELECT id FROM sla_definitions WHERE applies_business_hours = FALSE LIMIT 1'
  );
  await pool.query('INSERT INTO ticket_slas (ticket_id, definition_id) VALUES ($1, $2)', [t.id, def.id]);
  await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { status: 'On Hold' });
  const sla = async () =>
    (await pool.query('SELECT status, paused_at, paused_minutes FROM ticket_slas WHERE ticket_id = $1', [t.id])).rows[0];
  assert.equal((await sla()).status, 'paused');
  await pool.query("UPDATE ticket_slas SET paused_at = NOW() - INTERVAL '20 minutes' WHERE ticket_id = $1", [t.id]);
  await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { status: 'Resolved' });
  const row = await sla();
  assert.equal(row.status, 'met'); // resumed (minutes counted), then met by the resolve
  assert.equal(row.paused_at, null);
  assert.ok(row.paused_minutes >= 20);
});

test('requester reopens a resolved ticket; SLA resumes rather than breaching', async () => {
  const client = await createUser({ role: 'client' });
  const clientCookie = await loginAs(app.baseUrl, client);
  const t = await insertTicket({ priority: 'P1', sla_minutes: 60, created_by_user_id: client.id });
  await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { status: 'Resolved' });
  // Resolved 3 days ago, 10 minutes after it was opened: the 3 days must not count.
  await pool.query(
    `UPDATE tickets SET created_at = NOW() - INTERVAL '3 days 10 minutes',
       resolved_at = NOW() - INTERVAL '3 days', sla_paused_at = NOW() - INTERVAL '3 days' WHERE id = $1`,
    [t.id]
  );
  const r = await api<{ status: string; sla: { status: string; minutesRemaining: number } }>(
    app.baseUrl, clientCookie, 'POST', `/api/tickets/${t.id}/reopen`, { reason: 'Still broken' }
  );
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'In Progress');
  assert.notEqual(r.json.sla.status, 'Breached');
  assert.ok(r.json.sla.minutesRemaining >= 49);
  const row = await ticketRow(t.id);
  assert.equal(row.resolved_at, null);
  const { rows } = await pool.query('SELECT body, is_internal FROM ticket_comments WHERE ticket_id = $1', [t.id]);
  assert.deepEqual(rows, [{ body: 'Reopened: Still broken', is_internal: false }]);
});

test('reopen needs a reason, a resolved ticket, and access', async () => {
  const client = await createUser({ role: 'client' });
  const clientCookie = await loginAs(app.baseUrl, client);
  const open = await insertTicket({ created_by_user_id: client.id });
  assert.equal((await api(app.baseUrl, clientCookie, 'POST', `/api/tickets/${open.id}/reopen`, { reason: 'x' })).status, 400);
  const done = await insertTicket({ created_by_user_id: client.id, status: 'Resolved' });
  assert.equal((await api(app.baseUrl, clientCookie, 'POST', `/api/tickets/${done.id}/reopen`, {})).status, 400);
  const other = await loginAs(app.baseUrl, await createUser({ role: 'client' }));
  assert.equal((await api(app.baseUrl, other, 'POST', `/api/tickets/${done.id}/reopen`, { reason: 'x' })).status, 403);
  // Closed: staff only, and only within AUTO_CLOSE_DAYS of resolution
  const closed = await insertTicket({ created_by_user_id: client.id, status: 'Closed', resolved_at: new Date() });
  assert.equal((await api(app.baseUrl, clientCookie, 'POST', `/api/tickets/${closed.id}/reopen`, { reason: 'x' })).status, 400);
  assert.equal((await api(app.baseUrl, agentCookie, 'POST', `/api/tickets/${closed.id}/reopen`, { reason: 'x' })).status, 200);
});

test('runAutoClose closes only stale resolved tickets, as System', async () => {
  await pool.query(`UPDATE tickets SET status = 'Closed' WHERE status = 'Resolved'`); // earlier tests' leftovers
  const stale = await insertTicket({ status: 'Resolved', resolved_at: new Date(Date.now() - 8 * 86400000) });
  const fresh = await insertTicket({ status: 'Resolved', resolved_at: new Date(Date.now() - 86400000) });
  assert.equal(await runAutoClose(), 1);
  assert.equal((await ticketRow(stale.id)).status, 'Closed');
  assert.equal((await ticketRow(fresh.id)).status, 'Resolved');
  const { rows } = await pool.query(`SELECT actor_name FROM audit_events WHERE entity_id = $1 AND action = 'auto_closed'`, [stale.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor_name, 'System');
});
