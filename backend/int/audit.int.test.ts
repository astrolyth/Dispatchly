// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db/pool.ts';
import { api, createUser, insertTicket, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

type Event = { action: string; field: string | null; old_value: string | null; new_value: string | null; actor_name: string };
type History = { events: Event[] };

let app: Awaited<ReturnType<typeof startTestApp>>;
before(async () => {
  await resetDb();
  app = await startTestApp();
});
after(async () => {
  await app.close();
  await pool.end();
});

async function setup() {
  const agent = await createUser({ role: 'agent' });
  const client = await createUser({ role: 'client' });
  const t = await insertTicket({ created_by_user_id: client.id });
  return { agent, client, t, agentCookie: await loginAs(app.baseUrl, agent), clientCookie: await loginAs(app.baseUrl, client) };
}

test('status change is recorded with actor and old/new', async () => {
  const { agent, t, agentCookie } = await setup();
  const r = await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { status: 'In Progress' });
  assert.equal(r.status, 200);
  const h = await api<History>(app.baseUrl, agentCookie, 'GET', `/api/tickets/${t.id}/history`);
  const ev = h.json.events.find((e) => e.field === 'status');
  assert.ok(ev);
  assert.deepEqual([ev.old_value, ev.new_value, ev.actor_name], ['New', 'In Progress', agent.name]);
});

test('requester history hides internal comments and internal fields', async () => {
  const { t, agentCookie, clientCookie } = await setup();
  await api(app.baseUrl, agentCookie, 'POST', `/api/tickets/${t.id}/comments`, { body: 'internal note', is_internal: true });
  await api(app.baseUrl, agentCookie, 'POST', `/api/tickets/${t.id}/comments`, { body: 'public reply' });
  await api(app.baseUrl, agentCookie, 'PATCH', `/api/tickets/${t.id}`, { category: 'Network', priority: 'P2' });

  const staff = await api<History>(app.baseUrl, agentCookie, 'GET', `/api/tickets/${t.id}/history`);
  assert.ok(staff.json.events.some((e) => e.action === 'commented' && e.new_value === 'internal'));
  assert.ok(staff.json.events.some((e) => e.field === 'category'));

  const h = await api<History>(app.baseUrl, clientCookie, 'GET', `/api/tickets/${t.id}/history`);
  assert.equal(h.status, 200);
  assert.ok(!h.json.events.some((e) => e.action === 'commented' && e.new_value === 'internal'));
  assert.ok(h.json.events.some((e) => e.action === 'commented' && e.new_value === 'public'));
  assert.ok(!h.json.events.some((e) => e.field === 'category'));
  assert.ok(h.json.events.some((e) => e.field === 'priority'));
});

test('requester cannot read history of another user ticket', async () => {
  const { t } = await setup();
  const other = await loginAs(app.baseUrl, await createUser({ role: 'client' }));
  assert.equal((await api(app.baseUrl, other, 'GET', `/api/tickets/${t.id}/history`)).status, 403);
});

test('audit log is admin-only and records failed logins without the email', async () => {
  await fetch(`${app.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ghost@x.y', password: 'nope' }),
  });
  const manager = await loginAs(app.baseUrl, await createUser({ role: 'manager' }));
  assert.equal((await api(app.baseUrl, manager, 'GET', '/api/audit')).status, 403);
  const admin = await loginAs(app.baseUrl, await createUser({ role: 'admin' }));
  const log = await api<{ events: Event[]; total: number }>(app.baseUrl, admin, 'GET', '/api/audit?action=login_failed');
  assert.equal(log.status, 200);
  assert.ok(log.json.events.length >= 1);
  assert.ok(log.json.events.every((e) => e.action === 'login_failed'));
  assert.ok(!JSON.stringify(log.json).includes('ghost@x.y'));
});

test('user changes by an admin are audited', async () => {
  const admin = await createUser({ role: 'admin' });
  const cookie = await loginAs(app.baseUrl, admin);
  const target = await createUser({ role: 'agent' });
  await api(app.baseUrl, cookie, 'PATCH', `/api/users/${target.id}`, { role: 'manager', password: 'a-new-password' });
  const log = await api<{ events: Event[] }>(app.baseUrl, cookie, 'GET', `/api/audit?entity_type=user&entity_id=${target.id}`);
  const role = log.json.events.find((e) => e.field === 'role');
  assert.deepEqual([role?.old_value, role?.new_value], ['agent', 'manager']);
  const pw = log.json.events.find((e) => e.field === 'password');
  assert.ok(pw);
  assert.equal(pw.new_value, null); // never the hash
});
