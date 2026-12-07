// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db/pool.ts';
import { resetDb, startTestApp, createUser, loginAs, api } from '../testkit/index.ts';

test('harness boots app on test DB and logs in', async () => {
  await resetDb();
  const app = await startTestApp();
  const agent = await createUser({ role: 'agent' });
  const cookie = await loginAs(app.baseUrl, agent);
  const me = await api<{ user: { role: string } }>(app.baseUrl, cookie, 'GET', '/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.user.role, 'agent');
  const { rows: [{ db }] } = await pool.query<{ db: string }>('SELECT current_database() AS db');
  assert.equal(db, 'dispatchly_test');
  await app.close();
  await pool.end();
});
