// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../src/db/pool.ts';
import { runScheduleCheck, updateAgentStatus } from '../src/services/scheduleManager.ts';
import { api, createUser, insertTicket, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

before(resetDb);
after(() => pool.end());

const statusOf = async (id: number) =>
  (await pool.query<{ current_status: string }>('SELECT current_status FROM users WHERE id = $1', [id]))
    .rows[0].current_status;

const addSlot = (userId: number, start: string, end: string) =>
  pool.query(
    `INSERT INTO oncall_schedules (user_id, start_time, end_time)
     VALUES ($1, NOW() + $2::interval, NOW() + $3::interval)`,
    [userId, start, end]
  );

test('raising priority moves the SLA target with it', async () => {
  const app = await startTestApp();
  try {
    const manager = await createUser({ role: 'manager' });
    const cookie = await loginAs(app.baseUrl, manager);
    const t = await insertTicket({ priority: 'P4', sla_minutes: 4320 });
    const res = await api<{ sla_minutes: number }>(app.baseUrl, cookie, 'PATCH', `/api/tickets/${t.id}`, {
      priority: 'P1',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.sla_minutes, 60);
  } finally {
    await app.close();
  }
});

test('an on-call slot whose start tick was missed still starts', async () => {
  const u = await createUser({ role: 'technician' });
  await pool.query(`UPDATE users SET current_status_since = NOW() - interval '1 hour' WHERE id = $1`, [u.id]);
  await addSlot(u.id, '-5 minutes', '+1 hour');
  await runScheduleCheck();
  assert.equal(await statusOf(u.id), 'on_call');
});

test('a status picked by hand after the slot began is left alone', async () => {
  const u = await createUser({ role: 'technician' });
  await addSlot(u.id, '-5 minutes', '+1 hour');
  await updateAgentStatus(u.id, 'break', u.id, false);
  await runScheduleCheck();
  assert.equal(await statusOf(u.id), 'break');
});

test('an on-call slot whose end tick was missed still ends', async () => {
  const u = await createUser({ role: 'technician' });
  await addSlot(u.id, '-2 hours', '-5 minutes');
  await pool.query(
    `UPDATE users SET current_status = 'on_call', current_status_since = NOW() - interval '2 hours' WHERE id = $1`,
    [u.id]
  );
  await runScheduleCheck();
  assert.equal(await statusOf(u.id), 'off_duty');
});
