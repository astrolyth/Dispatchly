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

test('validateStamp accepts numeric strings from a form body', () => {
  const { validateStamp } = require('./utils/coords');
  const r = validateStamp({ lat: '43.6532', lng: '-79.3832', accuracy_m: '12.5' });
  assert.equal(r.ok, true);
  assert.equal(r.value.lat, 43.6532);
  assert.equal(r.value.lng, -79.3832);
  assert.equal(r.value.accuracy_m, 12.5);
  assert.equal(r.value.source, 'gps');
  assert.equal(r.value.verified, true);
});

test('validateStamp rejects out-of-range and non-numeric coordinates', () => {
  const { validateStamp } = require('./utils/coords');
  for (const body of [
    { lat: 91, lng: 0 },
    { lat: -90.1, lng: 0 },
    { lat: 0, lng: 180.5 },
    { lat: 0, lng: -181 },
    { lat: 'north', lng: 0 },
    { lat: NaN, lng: 0 },
    { lat: null, lng: 0 },
    { lat: 0 },
    { lng: 0 },
    {},
  ]) {
    assert.equal(validateStamp(body).ok, false, JSON.stringify(body));
  }
});

test('validateStamp treats 0,0 as a real coordinate', () => {
  const { validateStamp } = require('./utils/coords');
  assert.equal(validateStamp({ lat: 0, lng: 0 }).ok, true);
});

test('validateStamp marks a poor fix unverified but still accepts it', () => {
  const { validateStamp } = require('./utils/coords');
  const r = validateStamp({ lat: 43.65, lng: -79.38, accuracy_m: 450 });
  assert.equal(r.ok, true);
  assert.equal(r.value.verified, false);
});

test('validateStamp accepts source unavailable with no coordinates', () => {
  const { validateStamp } = require('./utils/coords');
  const r = validateStamp({ source: 'unavailable' });
  assert.equal(r.ok, true);
  assert.equal(r.value.lat, null);
  assert.equal(r.value.verified, false);
});

test('validateStamp marks a manual position unverified', () => {
  const { validateStamp } = require('./utils/coords');
  assert.equal(validateStamp({ lat: 43.65, lng: -79.38, source: 'manual' }).value.verified, false);
});

test('validateStamp rejects an unknown source and a negative accuracy', () => {
  const { validateStamp } = require('./utils/coords');
  assert.equal(validateStamp({ lat: 43.65, lng: -79.38, source: 'wifi' }).ok, false);
  assert.equal(validateStamp({ lat: 43.65, lng: -79.38, accuracy_m: -1 }).ok, false);
});

test('validateStamp rejects a device clock more than 24h from the server', () => {
  const { validateStamp } = require('./utils/coords');
  const now = new Date('2026-11-25T12:00:00Z');
  const base = { lat: 43.65, lng: -79.38 };
  assert.equal(
    validateStamp({ ...base, device_captured_at: '2026-11-25T11:00:00Z' }, now).ok,
    true
  );
  assert.equal(
    validateStamp({ ...base, device_captured_at: '2026-11-27T12:00:00Z' }, now).ok,
    false
  );
  assert.equal(
    validateStamp({ ...base, device_captured_at: '2026-11-23T11:00:00Z' }, now).ok,
    false
  );
  assert.equal(validateStamp({ ...base, device_captured_at: 'not-a-date' }, now).ok, false);
  // Absent is fine — the server clock is then the only record.
  assert.equal(validateStamp(base, now).value.device_captured_at, null);
});

test('haversineKm matches a known distance', () => {
  const { haversineKm } = require('./services/distance');
  const toronto = { lat: 43.6532, lng: -79.3832 };
  const ottawa = { lat: 45.4215, lng: -75.6972 };
  // Great-circle Toronto -> Ottawa is ~352 km; allow 1%.
  const km = haversineKm(toronto, ottawa);
  assert.ok(Math.abs(km - 352) / 352 < 0.01, `expected ~352, got ${km}`);
  // Symmetric.
  assert.ok(Math.abs(km - haversineKm(ottawa, toronto)) < 1e-9);
});

test('haversineKm returns exactly 0 for the same point and never NaN', () => {
  const { haversineKm } = require('./services/distance');
  const p = { lat: 43.6532, lng: -79.3832 };
  assert.equal(haversineKm(p, { ...p }), 0);
  assert.equal(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 0 }), 0);
});

test('haversineKm handles the antimeridian as a short hop', () => {
  const { haversineKm } = require('./services/distance');
  const km = haversineKm({ lat: 0, lng: 179.95 }, { lat: 0, lng: -179.95 });
  assert.ok(km < 20, `expected a short hop, got ${km}`);
});

test('haversineKm returns null when a point is missing or incomplete', () => {
  const { haversineKm } = require('./services/distance');
  const p = { lat: 43.65, lng: -79.38 };
  assert.equal(haversineKm(p, null), null);
  assert.equal(haversineKm(null, p), null);
  assert.equal(haversineKm(p, { lat: null, lng: null }), null);
});

test('pickPreviousStamp ignores other technicians and the current ticket', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  const rows = [
    { ticket_id: 99, user_id: 7, captured_at: new Date('2026-11-25T11:50:00Z'), lat: 1, lng: 1 }, // other tech
    { ticket_id: 42, user_id: 5, captured_at: new Date('2026-11-25T11:55:00Z'), lat: 2, lng: 2 }, // this ticket
    { ticket_id: 41, user_id: 5, captured_at: new Date('2026-11-25T11:30:00Z'), lat: 3, lng: 3 }, // the answer
    { ticket_id: 40, user_id: 5, captured_at: new Date('2026-11-25T09:00:00Z'), lat: 4, lng: 4 }, // older
  ];
  const got = pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 });
  assert.equal(got.ticket_id, 41);
});

test('pickPreviousStamp returns null outside the look-back window', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T09:00:00Z');
  const rows = [
    // Friday afternoon, 17 hours earlier — must not chain to Monday morning.
    { ticket_id: 30, user_id: 5, captured_at: new Date('2026-11-24T16:00:00Z'), lat: 1, lng: 1 },
  ];
  assert.equal(
    pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 }),
    null
  );
  assert.equal(pickPreviousStamp([], { userId: 5, ticketId: 42, before, lookbackHours: 16 }), null);
});

test('pickPreviousStamp ignores stamps at or after the reference time', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  const rows = [
    { ticket_id: 41, user_id: 5, captured_at: new Date('2026-11-25T12:30:00Z'), lat: 1, lng: 1 },
  ];
  assert.equal(
    pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 }),
    null
  );
});

test('roadDistanceKm reports the haversine method in phase 1', async () => {
  const { roadDistanceKm } = require('./services/distance');
  const r = await roadDistanceKm({ lat: 43.6532, lng: -79.3832 }, { lat: 45.4215, lng: -75.6972 });
  assert.equal(r.method, 'haversine');
  assert.ok(Math.abs(r.km - 352) / 352 < 0.01);
  // A missing point yields a null distance rather than a rejection.
  const none = await roadDistanceKm(null, { lat: 0, lng: 0 });
  assert.equal(none.km, null);
});

test('pickPreviousStamp coerces string ids from request params', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  const rows = [
    { ticket_id: 99, user_id: 7, captured_at: new Date('2026-11-25T11:50:00Z'), lat: 1, lng: 1 }, // other tech
    { ticket_id: 42, user_id: 5, captured_at: new Date('2026-11-25T11:55:00Z'), lat: 2, lng: 2 }, // this ticket
    { ticket_id: 41, user_id: 5, captured_at: new Date('2026-11-25T11:30:00Z'), lat: 3, lng: 3 }, // the answer
    { ticket_id: 40, user_id: 5, captured_at: new Date('2026-11-25T09:00:00Z'), lat: 4, lng: 4 }, // older
  ];
  const got = pickPreviousStamp(rows, { userId: '5', ticketId: '42', before, lookbackHours: 16 });
  assert.equal(got.ticket_id, 41);
});
