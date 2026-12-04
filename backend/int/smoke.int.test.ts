// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db/pool.ts';
import { resetDb, startTestApp, createUser, loginAs, api, insertTicket } from '../testkit/index.ts';

after(async () => {
  await pool.end();
});

// Every parameterless GET the app mounts (from src/routes/*.ts). Pinned so a conversion cannot silently drop one.
const GET_ROUTES = [
  '/api/auth/me', '/api/users', '/api/users/staff', '/api/tickets', '/api/kb',
  '/api/dashboard', '/api/dashboard/analytics', '/api/dashboard/business-hours', '/api/dashboard/sla-definitions',
  '/api/notifications', '/api/catalog', '/api/oncall', '/api/problems', '/api/changes',
  '/api/departments', '/api/departments/teams', '/api/departments/org-chart', '/api/departments/hierarchy',
  '/api/skills', '/api/agent-status/board', '/api/agent-status/summary', '/api/agent-status/schedules',
  '/api/dispatch', '/api/dispatch/technicians', '/api/dispatch/mileage', '/api/audit', '/api/views',
];

test('admin can GET every parameterless route without a 5xx', async () => {
  await resetDb();
  const app = await startTestApp();
  try {
    const cookie = await loginAs(app.baseUrl, await createUser({ role: 'admin' }));
    for (const route of GET_ROUTES) {
      const res = await api(app.baseUrl, cookie, 'GET', route);
      assert.equal(res.status, 200, `GET ${route} -> ${res.status} ${JSON.stringify(res.json)}`);
    }
  } finally {
    await app.close();
  }
});

test('agent ticket lifecycle: create, get, comment, resolve, convert to KB, read article', async () => {
  await resetDb();
  const app = await startTestApp();
  try {
    const agent = await createUser({ role: 'agent' });
    const cookie = await loginAs(app.baseUrl, agent);

    const created = await api<{ id: number; title: string }>(app.baseUrl, cookie, 'POST', '/api/tickets', {
      title: 'Printer jammed', description: 'Third floor printer is jammed', requester_name: 'Pat Requester',
    });
    assert.equal(created.status, 201);
    const id = created.json.id;
    assert.equal(created.json.title, 'Printer jammed');

    const got = await api<{ id: number }>(app.baseUrl, cookie, 'GET', `/api/tickets/${id}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.id, id);

    const comment = await api(app.baseUrl, cookie, 'POST', `/api/tickets/${id}/comments`, { body: 'Cleared the jam' });
    assert.equal(comment.status, 201);

    const patched = await api<{ status: string }>(app.baseUrl, cookie, 'PATCH', `/api/tickets/${id}`, { status: 'Resolved' });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.status, 'Resolved');

    const kb = await api<{ id: number; title: string; source_ticket_id: number }>(app.baseUrl, cookie, 'POST', `/api/tickets/${id}/convert-to-kb`, {});
    assert.equal(kb.status, 201);
    assert.equal(kb.json.title, 'Printer jammed');
    assert.equal(kb.json.source_ticket_id, id);

    const article = await api<{ id: number }>(app.baseUrl, cookie, 'GET', `/api/kb/${kb.json.id}`);
    assert.equal(article.status, 200);
    assert.equal(article.json.id, kb.json.id);
  } finally {
    await app.close();
  }
});

test('client sees only their own tickets', async () => {
  await resetDb();
  const app = await startTestApp();
  try {
    const client = await createUser({ role: 'client' });
    const other = await createUser({ role: 'client' });
    const mine = await insertTicket({ title: 'Mine', created_by_user_id: client.id });
    await insertTicket({ title: 'Theirs', created_by_user_id: other.id });
    const cookie = await loginAs(app.baseUrl, client);

    const res = await api<{ tickets: { id: number }[] }>(app.baseUrl, cookie, 'GET', '/api/tickets');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.tickets));
    assert.deepEqual(res.json.tickets.map((t) => t.id), [mine.id]);
  } finally {
    await app.close();
  }
});
