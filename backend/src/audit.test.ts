import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffFields, recordAudit } from './services/audit.ts';

test('diffFields reports only changed fields, as strings', () => {
  const d = diffFields(
    { status: 'New', priority: 'P3', assigned_to_user_id: null },
    { status: 'In Progress', priority: 'P3', assigned_to_user_id: 7 },
    ['status', 'priority', 'assigned_to_user_id']
  );
  assert.deepEqual(d, [
    { field: 'status', old: 'New', new: 'In Progress' },
    { field: 'assigned_to_user_id', old: null, new: '7' },
  ]);
});

test('diffFields compares dates by instant, not object identity', () => {
  const at = '2026-11-23T10:00:00.000Z';
  assert.deepEqual(diffFields({ resolved_at: new Date(at) }, { resolved_at: new Date(at) }, ['resolved_at']), []);
  assert.deepEqual(diffFields({ resolved_at: null }, { resolved_at: new Date(at) }, ['resolved_at']), [
    { field: 'resolved_at', old: null, new: at },
  ]);
});

// Captures the one query recordAudit sends.
const fakeDb = () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  return { calls, db: { query: async (sql: string, values: unknown[]) => calls.push({ sql, values }) } };
};

test('recordAudit writes one row per change in a single INSERT', async () => {
  const { calls, db } = fakeDb();
  await recordAudit(db, {
    entityType: 'ticket',
    entityId: 5,
    action: 'updated',
    actor: { userId: 2, name: 'Alex' },
    changes: [
      { field: 'status', old: 'New', new: 'In Progress' },
      { field: 'priority', old: 'P3', new: 'P1' },
    ],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].values.length, 2 * 9);
  assert.deepEqual(calls[0].values.slice(0, 9), ['ticket', 5, 'updated', 'status', 'New', 'In Progress', 2, 'Alex', null]);
});

test('recordAudit without changes writes one row with a null field', async () => {
  const { calls, db } = fakeDb();
  await recordAudit(db, { entityType: 'user', entityId: null, action: 'login_failed', actor: { name: 'System' }, ip: '10.0.0.1' });
  assert.deepEqual(calls[0].values, ['user', null, 'login_failed', null, null, null, null, 'System', '10.0.0.1']);
});
