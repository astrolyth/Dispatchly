// Dispatch pure-module checks — run with `npm test` (no DB needed).
const test = require('node:test');
const assert = require('node:assert');

test('assertTransition allows the happy path in order', () => {
  const { assertTransition } = require('./services/dispatchState');
  const tech = { assignmentStatus: 'accepted', isAssignedTechnician: true, isDispatcher: false };
  assert.equal(assertTransition('scheduled', 'en_route', tech), 'en_route');
  assert.equal(assertTransition('en_route', 'on_site', tech), 'on_site');
  assert.equal(assertTransition('on_site', 'work_complete', tech), 'work_complete');
  assert.equal(assertTransition('work_complete', 'close', tech), 'closed');
});

test('assertTransition refuses out-of-order transitions with 409', () => {
  const { assertTransition } = require('./services/dispatchState');
  const tech = { assignmentStatus: 'accepted', isAssignedTechnician: true, isDispatcher: false };
  for (const [from, action] of [
    ['scheduled', 'on_site'],
    ['scheduled', 'work_complete'],
    ['en_route', 'work_complete'],
    ['on_site', 'close'],
    ['closed', 'en_route'],
    ['cancelled', 'en_route'],
  ]) {
    assert.throws(
      () => assertTransition(from, action, tech),
      (e) => e.status === 409,
      `${from} -> ${action} should be 409`
    );
  }
});

test('assertTransition requires an accepted assignment before travel', () => {
  const { assertTransition } = require('./services/dispatchState');
  for (const assignmentStatus of ['unassigned', 'pending_acceptance', 'declined']) {
    assert.throws(
      () =>
        assertTransition('scheduled', 'en_route', {
          assignmentStatus,
          isAssignedTechnician: true,
          isDispatcher: false,
        }),
      (e) => e.status === 409
    );
  }
});

test("assertTransition refuses a technician acting on someone else's job with 403", () => {
  const { assertTransition } = require('./services/dispatchState');
  const other = { assignmentStatus: 'accepted', isAssignedTechnician: false, isDispatcher: false };
  assert.throws(
    () => assertTransition('scheduled', 'en_route', other),
    (e) => e.status === 403
  );
  assert.throws(
    () => assertTransition('en_route', 'on_site', other),
    (e) => e.status === 403
  );
});

test('assertTransition allows cancel only for a dispatcher and not after closing', () => {
  const { assertTransition } = require('./services/dispatchState');
  const disp = { assignmentStatus: 'accepted', isAssignedTechnician: false, isDispatcher: true };
  assert.equal(assertTransition('en_route', 'cancel', disp), 'cancelled');
  assert.throws(
    () => assertTransition('closed', 'cancel', disp),
    (e) => e.status === 409
  );
  assert.throws(
    () =>
      assertTransition('en_route', 'cancel', {
        assignmentStatus: 'accepted',
        isAssignedTechnician: true,
        isDispatcher: false,
      }),
    (e) => e.status === 403
  );
});

test('ticketStatusFor maps only the transitions that move a ticket', () => {
  const { ticketStatusFor } = require('./services/dispatchState');
  assert.equal(ticketStatusFor('en_route'), 'In Progress');
  assert.equal(ticketStatusFor('work_complete'), 'Resolved');
  assert.equal(ticketStatusFor('close'), 'Closed');
  assert.equal(ticketStatusFor('on_site'), null);
  assert.equal(ticketStatusFor('cancel'), null);
});
