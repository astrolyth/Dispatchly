// Pure ticket authorisation/coercion decisions — no DB.
const test = require('node:test');
const assert = require('node:assert');
const {
  canViewTicket,
  ticketVisibilityFilter,
  allowedTicketFields,
  formFlag,
} = require('./utils/ticketAccess');

test('ticketVisibilityFilter: per-role filter', () => {
  for (const role of ['client', 'hr'])
    assert.deepStrictEqual(ticketVisibilityFilter({ role, userId: 7 }), {
      column: 'created_by_user_id',
      value: 7,
    });
  assert.deepStrictEqual(ticketVisibilityFilter({ role: 'technician', userId: 7 }), {
    column: 'assigned_to_user_id',
    value: 7,
  });
  for (const role of ['admin', 'manager', 'agent', 'specialist'])
    assert.strictEqual(ticketVisibilityFilter({ role, userId: 7 }), null);
});

test('canViewTicket cannot disagree with ticketVisibilityFilter', () => {
  const roles = ['admin', 'manager', 'agent', 'technician', 'specialist', 'hr', 'client'];
  const tickets = [
    { created_by_user_id: 1, assigned_to_user_id: 2 },
    { created_by_user_id: 2, assigned_to_user_id: 1 },
    { created_by_user_id: 1, assigned_to_user_id: null },
    { created_by_user_id: 3, assigned_to_user_id: 3 },
  ];
  for (const role of roles)
    for (const userId of [1, 2, 3])
      for (const t of tickets) {
        const user = { role, userId };
        const f = ticketVisibilityFilter(user);
        const expected = f === null || t[f.column] === f.value;
        assert.strictEqual(canViewTicket(user, t), expected, `${role}/${userId}`);
      }
});

test('allowedTicketFields: who may set which fields', () => {
  const base = [
    'status',
    'priority',
    'category',
    'title',
    'description',
    'resolution_notes',
    'resolved_at',
    'closed_at',
    'kb_article_id',
  ];
  for (const role of ['admin', 'manager', 'agent', 'technician', 'specialist', 'hr', 'client'])
    for (const f of base) assert.ok(allowedTicketFields(role).includes(f), `${role} ${f}`);
  const has = (r, f) => allowedTicketFields(r).includes(f);
  for (const r of ['technician', 'specialist', 'hr', 'client']) {
    assert.ok(!has(r, 'assigned_to_user_id') && !has(r, 'requires_onsite'), r);
  }
  assert.ok(has('agent', 'requires_onsite') && !has('agent', 'assigned_to_user_id'));
  for (const r of ['admin', 'manager'])
    assert.ok(has(r, 'requires_onsite') && has(r, 'assigned_to_user_id'), r);
});

test('formFlag: HTML form truthiness', () => {
  for (const v of [true, 'true', 'on', '1', 1]) assert.strictEqual(formFlag(v), true, String(v));
  for (const v of [false, 'false', '0', 0, '', undefined, null, 'maybe'])
    assert.strictEqual(formFlag(v), false, String(v));
});
