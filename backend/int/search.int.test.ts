// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db/pool.ts';
import { api, createUser, insertTicket, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

type List = { tickets: { id: number; title: string }[]; total: number; page: number };

let app: Awaited<ReturnType<typeof startTestApp>>;
let agent: Awaited<ReturnType<typeof createUser>>;
let agentCookie: string;
before(async () => {
  await resetDb();
  app = await startTestApp();
  agent = await createUser({ role: 'agent' });
  agentCookie = await loginAs(app.baseUrl, agent);
});
after(async () => {
  await app.close();
  await pool.end();
});

const list = (cookie: string, qs: string) => api<List>(app.baseUrl, cookie, 'GET', `/api/tickets?${qs}`);

// ─── 5.1 Search and filters ──────────────────────────────────────────────────

test('search uses stemming and ranks title matches first', async () => {
  await insertTicket({ title: 'Monitor flickers', description: 'Two printers on the third floor also act up' });
  await insertTicket({ title: 'Printer jammed', description: 'Paper stuck' });
  await insertTicket({ title: 'VPN down', description: 'Cannot connect' });
  const r = await list(agentCookie, 'search=printers');
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 2);
  assert.equal(r.json.tickets[0].title, 'Printer jammed');
});

test('#id search, assigned=me/unassigned, dates and sort', async () => {
  const mine = await insertTicket({ title: 'Mine', assigned_to_user_id: agent.id });
  const r = await list(agentCookie, `search=%23${mine.id}`);
  assert.deepEqual(r.json.tickets.map((t) => t.id), [mine.id]);
  const me = await list(agentCookie, 'assigned=me');
  assert.deepEqual(me.json.tickets.map((t) => t.id), [mine.id]);
  const un = await list(agentCookie, 'assigned=unassigned&limit=100');
  assert.ok(!un.json.tickets.some((t) => t.id === mine.id));

  await pool.query(`UPDATE tickets SET created_at = '2026-01-15T12:00:00Z' WHERE id = $1`, [mine.id]);
  const jan = await list(agentCookie, 'created_from=2026-01-15&created_to=2026-01-15');
  assert.deepEqual(jan.json.tickets.map((t) => t.id), [mine.id]);
  const asc = await list(agentCookie, 'sort=created_asc&limit=1');
  assert.equal(asc.json.tickets[0].id, mine.id);

  assert.equal((await list(agentCookie, 'created_from=yesterday')).status, 400);
  assert.equal((await list(agentCookie, 'assigned=bogus')).status, 400);
  assert.equal((await list(agentCookie, 'limit=abc&page=-3')).status, 200);
});

test('requester search never returns other users tickets', async () => {
  const client = await createUser({ role: 'client' });
  const own = await insertTicket({ title: 'Keyboard sticky', created_by_user_id: client.id });
  await insertTicket({ title: 'Keyboard missing' });
  const r = await list(await loginAs(app.baseUrl, client), 'search=keyboard&assigned=unassigned');
  assert.deepEqual(r.json.tickets.map((t) => t.id), [own.id]);
});

// ─── 5.2 Saved views ─────────────────────────────────────────────────────────

type View = { id: number; name: string; filters: Record<string, string>; is_shared: boolean };

test('saved views: create, list, delete; only known filter keys are kept', async () => {
  const c = await api<{ view: View }>(app.baseUrl, agentCookie, 'POST', '/api/views', {
    name: 'My new',
    filters: { status: 'New', evil: 'x', assigned: 'me' },
  });
  assert.equal(c.status, 201);
  assert.deepEqual(c.json.view.filters, { status: 'New', assigned: 'me' });
  const l = await api<{ views: View[] }>(app.baseUrl, agentCookie, 'GET', '/api/views');
  assert.ok(l.json.views.some((v) => v.id === c.json.view.id));

  const other = await loginAs(app.baseUrl, await createUser({ role: 'agent' }));
  assert.equal((await api(app.baseUrl, other, 'DELETE', `/api/views/${c.json.view.id}`)).status, 403);
  const otherList = await api<{ views: View[] }>(app.baseUrl, other, 'GET', '/api/views');
  assert.ok(!otherList.json.views.some((v) => v.id === c.json.view.id)); // private
  assert.equal((await api(app.baseUrl, agentCookie, 'DELETE', `/api/views/${c.json.view.id}`)).status, 200);
});

test('saved views: only managers share; shared views are visible to all; bad input → 400', async () => {
  assert.equal(
    (await api(app.baseUrl, agentCookie, 'POST', '/api/views', { name: 'x', filters: {}, is_shared: true })).status,
    403
  );
  const manager = await loginAs(app.baseUrl, await createUser({ role: 'manager' }));
  const s = await api<{ view: View }>(app.baseUrl, manager, 'POST', '/api/views', {
    name: 'Team P1s',
    filters: { priority: 'P1' },
    is_shared: true,
  });
  assert.equal(s.status, 201);
  const l = await api<{ views: View[] }>(app.baseUrl, agentCookie, 'GET', '/api/views');
  assert.ok(l.json.views.some((v) => v.id === s.json.view.id));
  assert.equal((await api(app.baseUrl, agentCookie, 'POST', '/api/views', { name: '', filters: {} })).status, 400);
  assert.equal(
    (await api(app.baseUrl, agentCookie, 'POST', '/api/views', { name: 'big', filters: { search: 'x'.repeat(3000) } })).status,
    400
  );
});

// ─── 5.3 Bulk actions ────────────────────────────────────────────────────────

type Bulk = { updated: number[]; skipped: { id: number; reason: string }[] };

test('agent bulk-closes 3 tickets; each gets a status audit row', async () => {
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await insertTicket({ title: `Bulk ${i}` })).id);
  const r = await api<Bulk>(app.baseUrl, agentCookie, 'POST', '/api/tickets/bulk', {
    ticket_ids: ids,
    changes: { status: 'Closed' },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.updated.sort(), [...ids].sort());
  const { rows } = await pool.query(
    `SELECT entity_id FROM audit_events WHERE field = 'status' AND new_value = 'Closed' AND entity_id = ANY($1)`,
    [ids]
  );
  assert.equal(rows.length, 3);
});

test('bulk: technician skips tickets they cannot see; bad input → 400; requester → 403', async () => {
  const tech = await createUser({ role: 'technician' });
  const techCookie = await loginAs(app.baseUrl, tech);
  const theirs = await insertTicket({ assigned_to_user_id: tech.id });
  const notTheirs = await insertTicket();
  const r = await api<Bulk>(app.baseUrl, techCookie, 'POST', '/api/tickets/bulk', {
    ticket_ids: [theirs.id, notTheirs.id, 999999],
    changes: { priority: 'P2' },
  });
  assert.deepEqual(r.json.updated, [theirs.id]);
  assert.deepEqual(r.json.skipped, [
    { id: notTheirs.id, reason: 'forbidden' },
    { id: 999999, reason: 'not_found' },
  ]);
  const invalid = await api<Bulk>(app.baseUrl, agentCookie, 'POST', '/api/tickets/bulk', {
    ticket_ids: [theirs.id],
    changes: { status: 'Bogus' },
  });
  assert.match(invalid.json.skipped[0].reason, /Invalid status/);

  const tooMany = Array.from({ length: 101 }, (_, i) => i + 1);
  assert.equal(
    (await api(app.baseUrl, agentCookie, 'POST', '/api/tickets/bulk', { ticket_ids: tooMany, changes: { priority: 'P2' } })).status,
    400
  );
  assert.equal(
    (await api(app.baseUrl, agentCookie, 'POST', '/api/tickets/bulk', { ticket_ids: [theirs.id], changes: {} })).status,
    400
  );
  const client = await loginAs(app.baseUrl, await createUser({ role: 'client' }));
  assert.equal(
    (await api(app.baseUrl, client, 'POST', '/api/tickets/bulk', { ticket_ids: [theirs.id], changes: { priority: 'P2' } })).status,
    403
  );
});
