// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Request } from 'express';
import pool from '../src/db/pool.ts';
import { canAccess } from '../src/middleware/rbac.ts';
import { createTicketFromEmail } from '../src/services/emailService.ts';
import { api, createUser, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

before(resetDb);
after(() => pool.end());

test('an emailed ticket gets its SLA definitions like a web ticket', async () => {
  const result = await createTicketFromEmail({ from: 'Jo <jo@example.test>', subject: 'Printer', text: 'Jammed' });
  assert.ok(result);
  const { rows } = await pool.query('SELECT 1 FROM ticket_slas WHERE ticket_id = $1', [result.ticket.id]);
  assert.ok(rows.length > 0);
});

test('a deny on a broad action does not remove a narrower one the role grants', async () => {
  const agent = await createUser({ role: 'agent' });
  const deny = (action: string) =>
    pool.query(
      `INSERT INTO user_permissions (user_id, permission_id, granted)
       SELECT $1, id, FALSE FROM permissions WHERE resource = 'tickets' AND action = $2`,
      [agent.id, action]
    );
  // Only the fields canAccess reads.
  const req = { user: { userId: agent.id, role: 'agent' } } as unknown as Request;

  await deny('read:all');
  assert.equal(await canAccess(req, 'tickets', 'read:own'), true);
  await deny('read:own');
  assert.equal(await canAccess(req, 'tickets', 'read:own'), false);
});

test('ticket list paging: bad values fall back, page size is capped at 100', async () => {
  await pool.query(
    `INSERT INTO tickets (requester_name, title, description)
     SELECT 'R', 'T' || i, 'D' FROM generate_series(1, 101) i`
  );
  const app = await startTestApp();
  try {
    const cookie = await loginAs(app.baseUrl, await createUser({ role: 'manager' }));
    type Page = { tickets: unknown[]; page: number; totalPages: number };
    const bad = await api<Page>(app.baseUrl, cookie, 'GET', '/api/tickets?page=0&limit=abc');
    assert.equal(bad.status, 200);
    assert.equal(bad.json.page, 1);
    assert.equal(bad.json.tickets.length, 25);
    const big = await api<Page>(app.baseUrl, cookie, 'GET', '/api/tickets?limit=100000');
    assert.equal(big.json.tickets.length, 100);
  } finally {
    await app.close();
  }
});
