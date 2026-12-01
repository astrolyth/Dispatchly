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
    {
      ticket_id: 99,
      user_id: 7,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:50:00Z'),
      lat: 1,
      lng: 1,
    }, // other tech
    {
      ticket_id: 42,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:55:00Z'),
      lat: 2,
      lng: 2,
    }, // this ticket
    {
      ticket_id: 41,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:30:00Z'),
      lat: 3,
      lng: 3,
    }, // the answer
    {
      ticket_id: 40,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T09:00:00Z'),
      lat: 4,
      lng: 4,
    }, // older
  ];
  const got = pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 });
  assert.equal(got.ticket_id, 41);
});

test('pickPreviousStamp returns null outside the look-back window', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T09:00:00Z');
  const rows = [
    // Friday afternoon, 17 hours earlier — must not chain to Monday morning.
    {
      ticket_id: 30,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-24T16:00:00Z'),
      lat: 1,
      lng: 1,
    },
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
    {
      ticket_id: 41,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T12:30:00Z'),
      lat: 1,
      lng: 1,
    },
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
    {
      ticket_id: 99,
      user_id: 7,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:50:00Z'),
      lat: 1,
      lng: 1,
    }, // other tech
    {
      ticket_id: 42,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:55:00Z'),
      lat: 2,
      lng: 2,
    }, // this ticket
    {
      ticket_id: 41,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:30:00Z'),
      lat: 3,
      lng: 3,
    }, // the answer
    {
      ticket_id: 40,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T09:00:00Z'),
      lat: 4,
      lng: 4,
    }, // older
  ];
  const got = pickPreviousStamp(rows, { userId: '5', ticketId: '42', before, lookbackHours: 16 });
  assert.equal(got.ticket_id, 41);
});

test('pickPreviousStamp yields null rather than reaching past a stop that was never recorded', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  // Ticket 40 was completed (arrive 40). The technician then went en route to 41 and GPS was
  // denied on arrival, so 41 has only a depart. Now they go en route to 42 from 41's site.
  // Chaining to arrive 40 would price the trip as if 41 never happened — a plausible wrong
  // number on an invoice. 41's real position is unknown, so chain_km must stay NULL.
  const rows = [
    {
      ticket_id: 41,
      user_id: 5,
      kind: 'depart',
      captured_at: new Date('2026-11-25T11:50:00Z'),
      lat: 1,
      lng: 1,
    },
    {
      ticket_id: 40,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:30:00Z'),
      lat: 2,
      lng: 2,
    },
  ];
  assert.equal(
    pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 }),
    null
  );
});

test("pickPreviousStamp uses the latest stamp when it is another ticket's arrive", () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  const rows = [
    {
      ticket_id: 40,
      user_id: 5,
      kind: 'depart',
      captured_at: new Date('2026-11-25T11:00:00Z'),
      lat: 1,
      lng: 1,
    },
    {
      ticket_id: 40,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:30:00Z'),
      lat: 2,
      lng: 2,
    },
  ];
  const got = pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 });
  assert.equal(got.ticket_id, 40);
  assert.equal(got.lat, 2);
});

test("pickPreviousStamp is not blocked by this ticket's own depart stamp", () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  // The depart on ticket 42 is the very stamp being priced; if it counted as "set off and never
  // arrived" chain_km would be NULL on every single visit.
  const rows = [
    {
      ticket_id: 42,
      user_id: 5,
      kind: 'depart',
      captured_at: new Date('2026-11-25T11:59:00Z'),
      lat: 9,
      lng: 9,
    },
    {
      ticket_id: 40,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T11:30:00Z'),
      lat: 2,
      lng: 2,
    },
  ];
  const got = pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 });
  assert.equal(got.ticket_id, 40);
});

test('pickPreviousStamp yields null when the only candidate stamp is a depart', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  // GPS was denied on arrival at ticket 41, so only its depart exists. chain_km must stay
  // NULL — "no claim made" — never the previous job's travel leg.
  const rows = [
    {
      ticket_id: 41,
      user_id: 5,
      kind: 'depart',
      captured_at: new Date('2026-11-25T11:00:00Z'),
      lat: 1,
      lng: 1,
    },
  ];
  assert.equal(
    pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 }),
    null
  );
});

test('pickPreviousStamp takes the most recent stamp when a close follows an arrive', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  const rows = [
    {
      ticket_id: 41,
      user_id: 5,
      kind: 'arrive',
      captured_at: new Date('2026-11-25T10:00:00Z'),
      lat: 1,
      lng: 1,
    },
    {
      ticket_id: 41,
      user_id: 5,
      kind: 'close',
      captured_at: new Date('2026-11-25T11:00:00Z'),
      lat: 2,
      lng: 2,
    },
  ];
  const got = pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 });
  assert.equal(got.kind, 'close');
  assert.equal(got.lat, 2);
});

// ─── Source-text agreement checks (no DB, no server) ──────────────────────────

const fs = require('node:fs');
const path = require('node:path');
const readSrc = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

// The two handlers that abandon a visit. A column either handler forgets is a value the next visit
// inherits, so a future migration's new per-visit column must be added to one of these KEPT lists
// deliberately, not by default.
const CLEAN_SLATE = {
  // Identity and birth record are the only columns a revive keeps.
  createDispatch: {
    kept: ['id', 'ticket_id', 'created_at'],
    block: /ON CONFLICT \(ticket_id\) DO UPDATE([\s\S]*?)RETURNING \*/,
  },
  // A cancel keeps identity, who was sent and when, and the timeline, as a record of what happened;
  // everything derived from the visit goes, because a cancelled visit makes no claim.
  cancelDispatch: {
    kept: [
      'id',
      'ticket_id',
      'created_at',
      'technician_user_id',
      'scheduled_for',
      'dispatched_at',
      'dispatched_by_user_id',
      'en_route_at',
      'on_site_at',
      'work_complete_at',
      'closed_at',
    ],
    block: /UPDATE ticket_dispatch SET (state = \$1[\s\S]*?)RETURNING \*/,
  },
};

test('every per-visit ticket_dispatch column is reset by both re-dispatch and cancel', () => {
  const migration = readSrc('migrations/023_dispatch_core.js');
  const controller = readSrc('src/controllers/dispatchController.js');

  const table = migration.match(/CREATE TABLE ticket_dispatch \(([\s\S]*?)\n {4}\)/);
  assert.ok(table, 'could not find CREATE TABLE ticket_dispatch in migration 023');
  const columns = table[1]
    .split('\n')
    .map((l) => l.match(/^\s{6}([a-z_]+)\s{2,}/))
    .filter(Boolean)
    .map((m) => m[1]);
  // Later migrations add per-visit columns by ALTER, which the CREATE TABLE scrape cannot see.
  // Only ticket_dispatch ALTERs count; other tables' ADD COLUMNs are ignored.
  const later = fs
    .readdirSync(path.join(__dirname, '..', 'migrations'))
    .filter((f) => /^\d+_/.test(f) && parseInt(f, 10) > 23);
  for (const f of later) {
    const up = readSrc(`migrations/${f}`).split('exports.down')[0];
    for (const alter of up.matchAll(/ALTER TABLE ticket_dispatch\b([\s\S]*?)`/gi)) {
      for (const m of alter[1].matchAll(
        /\bADD (?:COLUMN )?(?:IF NOT EXISTS )?(?!CONSTRAINT\b|CHECK\b|UNIQUE\b|PRIMARY\b|FOREIGN\b)([a-z_][a-z0-9_]*)/gi
      ))
        columns.push(m[1].toLowerCase());
    }
    // A column a later migration drops is no longer a column to reset.
    for (const m of up.matchAll(
      /ALTER TABLE ticket_dispatch DROP (?:COLUMN )?([a-z_][a-z0-9_]*)/gi
    )) {
      const i = columns.indexOf(m[1].toLowerCase());
      if (i >= 0) columns.splice(i, 1);
    }
  }
  assert.ok(columns.length > 20, `scrape found only ${columns.length} columns`);

  // The whole COALESCE(...) mileage scheme assumes an abandoned visit's row goes back to blank.
  for (const [handler, { kept, block }] of Object.entries(CLEAN_SLATE)) {
    const reset = controller.match(block);
    assert.ok(reset, `could not find ${handler}'s UPDATE SET block`);
    for (const col of columns) {
      if (kept.includes(col)) continue;
      assert.ok(
        new RegExp(`\\b${col}\\s*=`).test(reset[1]),
        `ticket_dispatch.${col} is never reset by ${handler} — the next visit on this ticket would inherit the abandoned visit's value`
      );
    }
  }
});

test('the method roadDistanceKm can report is permitted by the travel_method and chain_method CHECKs', () => {
  const migration = readSrc('migrations/026_road_distance.js');
  const list = migration.match(/const METHODS = `([^`]*)`/);
  assert.ok(list, 'could not find the METHODS allowlist in migration 026');
  for (const col of ['travel_method', 'chain_method']) {
    assert.ok(
      new RegExp(`${col} TEXT CHECK \\(${col} IN \\(\\$\\{METHODS\\}\\)\\)`).test(migration),
      `migration 026 no longer constrains ${col} with METHODS`
    );
  }
  const allowed = list[1].split(',').map((v) => v.trim().replace(/^'|'$/g, ''));
  // Every method the code can emit: the literals in distance.js and the engine's own.
  const src = readSrc('src/services/distance.js') + readSrc('src/services/roadDistance.js');
  const emitted = new Set([...src.matchAll(/method: '([a-z]+)'/g)].map((m) => m[1]));
  assert.ok(emitted.has('haversine') && emitted.has('valhalla'), 'expected both methods in source');
  for (const m of emitted) {
    assert.ok(
      allowed.includes(m),
      `the code reports method '${m}', which the travel_method/chain_method CHECK does not allow (${allowed.join(', ')}) - the insert would fail at runtime`
    );
  }
});

test('both re-dispatch and cancel clear every per-visit table via clearVisitFiles', () => {
  const controller = readSrc('src/controllers/dispatchController.js');
  // A revived visit must not inherit the abandoned visit's parts or — worst case —
  // the customer's signature, re-attached to work they never signed for.
  for (const table of ['dispatch_stamps', 'dispatch_parts', 'dispatch_attachments']) {
    assert.ok(
      new RegExp(`DELETE FROM ${table}\\s+WHERE ticket_id`).test(controller),
      `no DELETE FROM ${table} in the controller`
    );
  }
  // The parts/attachments DELETEs live in the helper, so each path must actually call it.
  // Assumes each handler ends at the first column-0 "};" (true for this file's style).
  const create = controller.match(/const createDispatch[\s\S]*?\n};/);
  assert.ok(create, 'could not find createDispatch');
  assert.ok(
    /if \(existing\) \{[\s\S]*clearVisitFiles\(client/.test(create[0]),
    "createDispatch's revive path (inside if (existing)) never calls clearVisitFiles"
  );
  const cancel = controller.match(/const cancelDispatch[\s\S]*?\n};/);
  assert.ok(cancel, 'could not find cancelDispatch');
  assert.ok(
    /clearVisitFiles\(client/.test(cancel[0]),
    'cancelDispatch never calls clearVisitFiles'
  );
});

test('cancelling a dispatch nulls every closeout column', () => {
  const controller = readSrc('src/controllers/dispatchController.js');
  // Assumes the handler ends at the first column-0 "};" (true for this file's style).
  const cancel = controller.match(/const cancelDispatch[\s\S]*?\n};/);
  assert.ok(cancel, 'could not find cancelDispatch');
  for (const col of [
    'work_performed',
    'root_cause',
    'recommendations',
    'follow_up_required',
    'follow_up_notes',
    'customer_name',
    'customer_signed_at',
    'closeout_by_user_id',
  ]) {
    assert.ok(
      new RegExp(`\\b${col}\\s*=\\s*(NULL|FALSE)\\b`).test(cancel[0]),
      `cancelDispatch leaves ${col} set`
    );
  }
});

test('extensionFor maps the allowlist and rejects everything else', () => {
  const { extensionFor } = require('./services/attachmentStore');
  assert.equal(extensionFor('image/jpeg'), 'jpg');
  assert.equal(extensionFor('image/png'), 'png');
  assert.equal(extensionFor('image/webp'), 'webp');
  assert.equal(extensionFor('application/pdf'), 'pdf');
  for (const bad of [
    'text/html',
    'image/svg+xml',
    'application/octet-stream',
    '',
    null,
    undefined,
  ]) {
    assert.equal(extensionFor(bad), null, `${bad} must not be accepted`);
  }
});

test('buildStorageKey never uses client input in the filename', () => {
  const { buildStorageKey } = require('./services/attachmentStore');
  const key = buildStorageKey(42, 'image/png');
  assert.match(key, /^dispatch\/42\/[0-9a-f-]{36}\.png$/);
  // Two calls never collide.
  assert.notEqual(key, buildStorageKey(42, 'image/png'));
});

test('resolvePath refuses to escape the uploads root', () => {
  const { resolvePath } = require('./services/attachmentStore');
  for (const evil of [
    '../../etc/passwd',
    'dispatch/../../etc/passwd',
    '/etc/passwd',
    'dispatch/1/../../../../etc/passwd',
    '../uploads-evil/x', // sibling dir sharing the root's prefix: needs the path.sep check
    'dispatch/1/a\0b.png',
    null,
    undefined,
    {},
    ['a', 'b'],
  ]) {
    assert.throws(
      () => resolvePath(evil),
      (e) => e.status === 400 && /outside|invalid/i.test(e.message),
      `${JSON.stringify(evil)} must be refused with 400`
    );
  }
  // A legitimate key resolves inside the root.
  const ok = resolvePath('dispatch/7/abc.png');
  assert.ok(ok.includes('uploads'), ok);
  assert.ok(ok.endsWith('dispatch/7/abc.png'), ok);
});

test('buildStorageKey refuses a mime it cannot name an extension for', () => {
  const { buildStorageKey } = require('./services/attachmentStore');
  for (const bad of [
    'text/html',
    'image/svg+xml',
    'application/octet-stream',
    '',
    null,
    undefined,
  ]) {
    assert.throws(
      () => buildStorageKey(42, bad),
      (e) => e.status === 400,
      `mime ${JSON.stringify(bad)} must be refused, not turned into a .null key`
    );
  }
  // The allowlist still works.
  assert.match(buildStorageKey(42, 'image/png'), /^dispatch\/42\/[0-9a-f-]{36}\.png$/);
});

test('validateCloseout requires work performed and a customer name', () => {
  const { validateCloseout } = require('./utils/closeout');
  assert.equal(validateCloseout({ customer_name: 'A' }).ok, false);
  assert.equal(validateCloseout({ work_performed: '   ', customer_name: 'A' }).ok, false);
  assert.equal(validateCloseout({ work_performed: 'Replaced PSU' }).ok, false);
  assert.equal(validateCloseout({ work_performed: 'Replaced PSU', customer_name: 'A' }).ok, true);
});

test('validateCloseout coerces and bounds part quantities', () => {
  const { validateCloseout } = require('./utils/closeout');
  const base = { work_performed: 'x', customer_name: 'A' };
  const ok = validateCloseout({ ...base, parts: [{ part_name: 'PSU', quantity: '2' }] });
  assert.equal(ok.ok, true);
  assert.strictEqual(ok.value.parts[0].quantity, 2);
  assert.equal(ok.value.parts[0].unit, 'ea');
  for (const q of [0, -1, 'abc', null, undefined, '', 1e8, 0.004, true, [], {}]) {
    assert.equal(
      validateCloseout({ ...base, parts: [{ part_name: 'PSU', quantity: q }] }).ok,
      false,
      `quantity ${JSON.stringify(q)} must be rejected`
    );
  }
  assert.equal(validateCloseout({ ...base, parts: [{ quantity: 1 }] }).ok, false); // no name
  assert.equal(validateCloseout({ ...base, parts: 'not-an-array' }).ok, false);
  assert.equal(validateCloseout({ ...base, parts: [] }).ok, true); // parts are optional
  for (const q of [99999999.99, 0.01]) {
    assert.equal(validateCloseout({ ...base, parts: [{ part_name: 'P', quantity: q }] }).ok, true);
  }
  const many = Array.from({ length: 51 }, () => ({ part_name: 'P', quantity: 1 }));
  assert.equal(validateCloseout({ ...base, parts: many }).ok, false);
  assert.equal(validateCloseout({ ...base, work_performed: 'x'.repeat(5001) }).ok, false);
});

test('decodeSignature accepts only a PNG data URL within the size cap', () => {
  const { decodeSignature } = require('./utils/closeout');
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('fake'),
  ]);
  const png = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const good = decodeSignature(png);
  assert.equal(good.ok, true);
  assert.equal(good.mime, 'image/png');
  assert.ok(Buffer.isBuffer(good.buffer));
  for (const bad of [
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'not-a-data-url',
    'data:image/png;base64,!!!not-base64!!!',
    'data:image/png;base64,QUJD*REVG', // Buffer.from would silently truncate this
    `data:image/png;base64,${Buffer.from('not a png at all').toString('base64')}`, // no PNG magic
    '',
    null,
  ]) {
    assert.equal(decodeSignature(bad).ok, false, `${bad} must be rejected`);
  }
  // Over the 1 MB decoded cap.
  const huge = `data:image/png;base64,${Buffer.concat([pngBytes, Buffer.alloc(1048577)]).toString('base64')}`;
  assert.equal(decodeSignature(huge).ok, false);
});

test('buildStorageKey refuses a ticketId that is not a positive integer', () => {
  const { buildStorageKey } = require('./services/attachmentStore');
  for (const bad of ['../../x', '1/../..', '1.5', undefined, null, 0, -3, '', 'abc']) {
    assert.throws(
      () => buildStorageKey(bad, 'image/png'),
      (e) => e.status === 400,
      `ticketId ${JSON.stringify(bad)} must be refused`
    );
  }
  assert.match(buildStorageKey('42', 'image/png'), /^dispatch\/42\//);
});

test('sniffMime identifies the allowlisted types and rejects a disguised file', () => {
  const { sniffMime } = require('./utils/closeout');
  assert.equal(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
  assert.equal(
    sniffMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/png'
  );
  assert.equal(sniffMime(Buffer.from('RIFF\x01\x02\x03\x04WEBPVP8 ', 'latin1')), 'image/webp');
  assert.equal(sniffMime(Buffer.from('RIFF\x01\x02\x03\x04WAVEfmt ', 'latin1')), null);
  assert.equal(sniffMime(Buffer.from('%PDF-1.7\n')), 'application/pdf');
  // An HTML file renamed to .png with a forged multipart mimetype.
  assert.equal(sniffMime(Buffer.from('<html><script>alert(1)</script>')), null);
  assert.equal(sniffMime(Buffer.alloc(0)), null);
});

// ---- Phase 3 Task 2: road distance cache + engine (pure; engine stubbed, no DB, no network) ----
const A = { lat: 43.6532, lng: -79.3832 };
const B = { lat: 45.4215, lng: -75.6972 };
const okFetch = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const engineBody = { sources_to_targets: [[{ distance: 450.123, time: 16200 }]] };

test('cacheKey rounds to 4dp so repeat visits to one site hit the cache', () => {
  const { cacheKey } = require('./services/roadDistance');
  const k = (lat) => cacheKey({ lat, lng: -79.3832 }, B);
  assert.deepEqual(k(43.653201), k(43.653249));
  assert.notDeepEqual(k(43.6532), k(43.654));
});

test('roadDistanceKm falls back to haversine when the engine is unreachable', async () => {
  const { roadDistanceKm } = require('./services/distance');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    const failures = {
      refused: async () => {
        throw new TypeError('fetch failed');
      },
      timeout: async () => {
        throw new DOMException('aborted', 'TimeoutError');
      },
      http500: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      badBody: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
      wrongShape: okFetch({ sources_to_targets: [[{ distance: 'far' }]] }),
    };
    for (const [name, fetchImpl] of Object.entries(failures)) {
      const r = await roadDistanceKm(A, B, {
        client: { query: async () => ({ rows: [] }) },
        fetchImpl,
      });
      assert.equal(r.method, 'haversine', name);
      assert.ok(r.km > 0, name);
    }
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('roadDistanceKm reports the engine method and minutes on success', async () => {
  const { roadDistanceKm } = require('./services/distance');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  const writes = [];
  const client = {
    query: async (sql, params) => {
      if (/INSERT INTO road_distance_cache/.test(sql)) {
        assert.match(sql, /ON CONFLICT DO NOTHING/);
        writes.push(params);
      }
      return { rows: [] };
    },
  };
  try {
    const r = await roadDistanceKm(A, B, { client, fetchImpl: okFetch(engineBody) });
    assert.deepEqual(r, { km: 450.12, minutes: 270, method: 'valhalla' });
    assert.equal(writes.length, 1);
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('roadDistanceKm answers from the cache without calling the engine', async () => {
  const { roadDistanceKm } = require('./services/distance');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  const client = {
    query: async () => ({ rows: [{ km: '12.30', minutes: 15, engine: 'valhalla' }] }),
  };
  const boom = async () => assert.fail('engine must not be called on a cache hit');
  try {
    const r = await roadDistanceKm(A, B, { client, fetchImpl: boom });
    assert.deepEqual(r, { km: 12.3, minutes: 15, method: 'valhalla' });
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('roadDistanceKm with no engine configured or no client is haversine and touches no network', async () => {
  const { roadDistanceKm } = require('./services/distance');
  const boom = async () => assert.fail('network must not be touched');
  const client = { query: async () => assert.fail('db must not be touched') };
  delete process.env.VALHALLA_URL;
  const unset = await roadDistanceKm(A, B, { client, fetchImpl: boom });
  assert.equal(unset.method, 'haversine');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    // Two-argument callers (the request path) never reach the engine, even when one is configured.
    const twoArg = await roadDistanceKm(A, B);
    assert.equal(twoArg.method, 'haversine');
    assert.equal(twoArg.minutes, null);
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('roadDistanceKm returns a null km when either point is missing', async () => {
  const { roadDistanceKm } = require('./services/distance');
  assert.deepEqual(await roadDistanceKm(null, B), { km: null, minutes: null, method: 'haversine' });
  assert.deepEqual(await roadDistanceKm(A, { lat: null, lng: 1 }), {
    km: null,
    minutes: null,
    method: 'haversine',
  });
});

test('roadDistanceKm never caches or returns an implausible engine answer', async () => {
  const { roadDistanceKm } = require('./services/distance');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    // negative, and a "road" far shorter than the ~450 km straight line
    for (const distance of [-3, 0, 200]) {
      const writes = [];
      const client = {
        query: async (sql) => {
          if (/INSERT/.test(sql)) writes.push(sql);
          return { rows: [] };
        },
      };
      const body = { sources_to_targets: [[{ distance, time: 600 }]] };
      const r = await roadDistanceKm(A, B, { client, fetchImpl: okFetch(body) });
      assert.equal(r.method, 'haversine', `distance ${distance}`);
      assert.equal(writes.length, 0, `distance ${distance} was cached`);
    }
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('the engine is asked about the rounded grid cell, so the cache is a pure function of its key', async () => {
  const { roadDistanceKm } = require('./services/distance');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  let sent;
  const fetchImpl = async (_u, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => engineBody };
  };
  try {
    await roadDistanceKm({ lat: 43.653249, lng: -79.383249 }, B, {
      client: { query: async () => ({ rows: [] }) },
      fetchImpl,
    });
    assert.deepEqual(sent.sources[0], { lat: 43.6532, lon: -79.3832 });
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('queryEngine rejects a negative distance and a response whose units are not kilometres', async () => {
  const { queryEngine } = require('./services/roadDistance');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  const cell = { distance: 10, time: 600 };
  try {
    assert.equal(
      await queryEngine(A, B, {
        fetchImpl: okFetch({ sources_to_targets: [[{ ...cell, distance: -1 }]] }),
      }),
      null
    );
    assert.equal(
      await queryEngine(A, B, {
        fetchImpl: okFetch({ units: 'miles', sources_to_targets: [[cell]] }),
      }),
      null
    );
    assert.deepEqual(
      await queryEngine(A, B, {
        fetchImpl: okFetch({ units: 'kilometers', sources_to_targets: [[cell]] }),
      }),
      { km: 10, minutes: 10 }
    );
    assert.deepEqual(
      await queryEngine(A, B, { fetchImpl: okFetch({ sources_to_targets: [[cell]] }) }),
      { km: 10, minutes: 10 }
    );
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('a short-leg engine answer equal to the rounded cell straight line is accepted and cached', async () => {
  const { roadDistanceKm } = require('./services/distance');
  const { haversineKm } = require('./services/distance');
  process.env.VALHALLA_URL = 'http://engine.invalid';
  // ~300 m leg; raw fixes sit off the 4dp grid, so rounded and raw straight lines differ by >1%
  const a = { lat: 43.65326, lng: -79.3833 };
  const b = { lat: 43.65594, lng: -79.3833 };
  const cellKm = haversineKm({ lat: 43.6533, lng: -79.3833 }, { lat: 43.6559, lng: -79.3833 });
  const writes = [];
  const client = {
    query: async (sql) => {
      if (/INSERT/.test(sql)) writes.push(sql);
      return { rows: [] };
    },
  };
  try {
    const body = { sources_to_targets: [[{ distance: cellKm, time: 60 }]] };
    const r = await roadDistanceKm(a, b, { client, fetchImpl: okFetch(body) });
    assert.equal(r.method, 'valhalla');
    assert.equal(writes.length, 1);
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('a route shorter than the straight line is rejected, not stored', () => {
  const { acceptRoadKm } = require('./services/roadBackfill');
  const row = {
    straight_km: '10.00',
    travel_km: '10.00',
    chain_km: '6.42',
    chain_straight_km: '6.42',
  };
  assert.equal(acceptRoadKm(9.99, row, 'travel'), false);
  assert.equal(acceptRoadKm(10, row, 'travel'), true);
  assert.equal(acceptRoadKm(6.0, row, 'chain'), false);
  assert.equal(acceptRoadKm(NaN, row, 'chain'), false);
});

test('the attempt counter stops a row being retried forever', () => {
  const { pendingLegs } = require('./services/roadBackfill');
  const { ROAD_DISTANCE_MAX_ATTEMPTS: max } = require('./config/constants');
  const row = {
    travel_method: 'haversine',
    travel_km: '5',
    chain_method: 'haversine',
    chain_km: '3',
  };
  assert.deepEqual(pendingLegs({ ...row, road_distance_attempts: max - 1 }), ['travel', 'chain']);
  assert.deepEqual(pendingLegs({ ...row, road_distance_attempts: max }), []);
});

test('a leg already upgraded is not re-queued, but its sibling still is', () => {
  const { pendingLegs } = require('./services/roadBackfill');
  const row = {
    road_distance_attempts: 0,
    travel_method: 'valhalla',
    travel_km: '5',
    chain_method: 'haversine',
    chain_km: '3',
  };
  assert.deepEqual(pendingLegs(row), ['chain']);
});

function fakeBackfillPool(queueRow, stamps) {
  const log = [];
  const client = {
    query: async (sql, params) => {
      log.push({ sql, params });
      if (/FROM ticket_dispatch/.test(sql)) return { rows: [queueRow] };
      if (/FROM dispatch_stamps/.test(sql)) return { rows: stamps };
      return { rows: [] };
    },
    release: () => log.push({ released: true }),
  };
  return { log, pool: { connect: async () => client } };
}

const bfRow = {
  id: 9,
  ticket_id: 1,
  prev_ticket_id: null,
  road_distance_attempts: 0,
  travel_method: 'haversine',
  travel_km: '1.00',
  straight_km: '1.00',
  chain_method: null,
  chain_km: null,
  chain_straight_km: null,
};
const bfStamps = [
  {
    ticket_id: 1,
    kind: 'depart',
    lat: '43.65',
    lng: '-79.38',
    captured_at: '2026-01-01T10:00:00Z',
  },
  {
    ticket_id: 1,
    kind: 'arrive',
    lat: '43.66',
    lng: '-79.38',
    captured_at: '2026-01-01T10:20:00Z',
  },
];

test('the backfill passes a client, so the cache and engine are actually reached', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  const { log, pool } = fakeBackfillPool(bfRow, bfStamps);
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    const body = { sources_to_targets: [[{ distance: 2.5, time: 300 }]] };
    await backfillRoadDistances({ pool, fetchImpl: okFetch(body) });
    assert.ok(
      log.some((l) => /FROM road_distance_cache/.test(l.sql)),
      'cache SELECT never ran'
    );
    const up = log.find((l) => /SET travel_km/.test(l.sql || ''));
    // km, method, id, then the snapshot the row was judged against, then the engine's ETA.
    assert.deepEqual(up.params, [2.5, 'valhalla', 9, null, undefined, '1.00', null, 5]);
    assert.match(up.sql, /travel_route_minutes = \$8/);
    assert.ok(log.some((l) => l.released));
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('an implausible engine answer bumps the attempt counter and the pass returns normally', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  const { log, pool } = fakeBackfillPool(bfRow, bfStamps);
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    await backfillRoadDistances({
      pool,
      fetchImpl: okFetch({ sources_to_targets: [[{ distance: 0.1, time: 5 }]] }),
    });
    assert.ok(log.some((l) => /road_distance_attempts \+ 1/.test(l.sql || '')));
    assert.ok(!log.some((l) => /SET travel_km/.test(l.sql || '')));
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('with VALHALLA_URL unset the backfill does nothing at all', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  delete process.env.VALHALLA_URL;
  const pool = { connect: async () => assert.fail('touched the database') };
  assert.equal(await backfillRoadDistances({ pool }), 0);
});

test('an engine answer below the stored baseline is not stored and costs an attempt', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  // Stamps are ~1.11 km apart; the stored baseline says 1.20. 1.11 passes roadDistanceKm's own
  // cell check, so only the backfill's baseline guard can reject it.
  const row = { ...bfRow, straight_km: '1.20', travel_km: '1.20' };
  const { log, pool } = fakeBackfillPool(row, bfStamps);
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    const body = { sources_to_targets: [[{ distance: 1.11, time: 120 }]] };
    await backfillRoadDistances({ pool, fetchImpl: okFetch(body) });
    assert.ok(!log.some((l) => /SET travel_km/.test(l.sql || '')), 'short answer was stored');
    assert.ok(log.some((l) => /road_distance_attempts \+ 1/.test(l.sql || '')));
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('a haversine label with a NULL km is not a leg, and a row with nothing to do still drains', async () => {
  const { pendingLegs, backfillRoadDistances } = require('./services/roadBackfill');
  // Ticket 2's real shape: travel upgradeable, chain labelled haversine but chain_km NULL.
  const row = {
    ...bfRow,
    travel_method: 'valhalla',
    chain_method: 'haversine',
    chain_km: null,
  };
  assert.deepEqual(pendingLegs(row), []);
  const { log, pool } = fakeBackfillPool(row, bfStamps);
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    await backfillRoadDistances({ pool, fetchImpl: async () => assert.fail('engine called') });
    assert.ok(
      log.some((l) => /road_distance_attempts \+ 1/.test(l.sql || '')),
      'row never bumped'
    );
    const q = log.find((l) => /FROM ticket_dispatch/.test(l.sql || ''));
    assert.match(q.sql, /travel_km IS NOT NULL AND travel_method/);
    assert.match(q.sql, /chain_km IS NOT NULL AND chain_method/);
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('an unreachable engine does not cost an attempt and stops the pass', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  const { log, pool } = fakeBackfillPool(bfRow, bfStamps);
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    await backfillRoadDistances({ pool, fetchImpl: async () => ({ ok: false }) });
    assert.ok(!log.some((l) => /road_distance_attempts \+ 1/.test(l.sql || '')));
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

function twoRowPool() {
  const log = [];
  const rows = [bfRow, { ...bfRow, id: 10 }];
  const client = {
    query: async (sql, params) => {
      log.push({ sql, params });
      if (/FROM ticket_dispatch/.test(sql)) return { rows };
      if (/FROM dispatch_stamps/.test(sql)) return { rows: bfStamps };
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
  };
  return { log, pool: { connect: async () => client } };
}
const bumpedIds = (log) =>
  log.filter((l) => /road_distance_attempts \+ 1/.test(l.sql || '')).map((l) => l.params[0]);

test('an engine 400 (no route for this pair) costs an attempt and the pass moves on', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  const { log, pool } = twoRowPool();
  process.env.VALHALLA_URL = 'http://engine.invalid';
  let calls = 0;
  const fetchImpl = async () =>
    ++calls === 1
      ? {
          ok: false,
          status: 400,
          json: async () => ({ error_code: 171, error: 'No suitable edges' }),
        }
      : {
          ok: true,
          status: 200,
          json: async () => ({ sources_to_targets: [[{ distance: 2.5, time: 300 }]] }),
        };
  try {
    await backfillRoadDistances({ pool, fetchImpl });
    assert.deepEqual(bumpedIds(log), [9]);
    assert.ok(
      log.some((l) => /SET travel_km/.test(l.sql || '') && l.params[2] === 10),
      'the row behind the unroutable one was never processed'
    );
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('a refused connection, a timeout and a 5xx each cost no attempt and stop the pass', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  const failures = {
    refused: async () => {
      throw new TypeError('fetch failed');
    },
    timeout: async () => {
      throw new DOMException('aborted', 'TimeoutError');
    },
    http503: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  };
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    for (const [name, fetchImpl] of Object.entries(failures)) {
      const { log, pool } = twoRowPool();
      let calls = 0;
      await backfillRoadDistances({
        pool,
        fetchImpl: (...a) => (calls++, fetchImpl(...a)),
      });
      assert.deepEqual(bumpedIds(log), [], name);
      assert.equal(calls, 1, `${name}: pass should stop after the first row`);
    }
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test("the chain leg starts from the same technician's stamp, not another's", async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  const row = {
    ...bfRow,
    prev_ticket_id: 2,
    technician_user_id: 4,
    travel_method: 'valhalla',
    travel_km: '1.00',
    chain_method: 'haversine',
    chain_km: '1.00',
    chain_straight_km: '1.00',
  };
  const stamps = [
    {
      ticket_id: 2,
      user_id: 4,
      kind: 'arrive',
      lat: '43.65',
      lng: '-79.38',
      captured_at: '2026-01-01T09:00:00Z',
    },
    {
      ticket_id: 2,
      user_id: 9,
      kind: 'close',
      lat: '44.50',
      lng: '-79.38',
      captured_at: '2026-01-01T09:30:00Z',
    },
    {
      ticket_id: 1,
      user_id: 4,
      kind: 'depart',
      lat: '43.66',
      lng: '-79.38',
      captured_at: '2026-01-01T09:40:00Z',
    },
  ];
  const { pool } = fakeBackfillPool(row, stamps);
  const urls = [];
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    const body = { sources_to_targets: [[{ distance: 5, time: 60 }]] };
    await backfillRoadDistances({
      pool,
      fetchImpl: async (_u, o) => (urls.push(JSON.parse(o.body)), okFetch(body)()),
    });
    assert.equal(urls[0].sources[0].lat, 43.65);
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('a second pass while one is running is a no-op', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  let release;
  const gate = new Promise((r) => (release = r));
  let connects = 0;
  const pool = {
    connect: async () => (
      connects++, { query: async () => (await gate, { rows: [] }), release() {} }
    ),
  };
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    const first = backfillRoadDistances({ pool });
    await new Promise((r) => setImmediate(r));
    await backfillRoadDistances({ pool });
    assert.equal(connects, 1);
    release();
    await first;
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

test('the upgrade UPDATE only lands on a leg still labelled haversine', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  const { log, pool } = fakeBackfillPool(bfRow, bfStamps);
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    const body = { sources_to_targets: [[{ distance: 2.5, time: 300 }]] };
    await backfillRoadDistances({ pool, fetchImpl: okFetch(body) });
    assert.match(
      log.find((l) => /SET travel_km/.test(l.sql || '')).sql,
      /AND travel_method = 'haversine'/
    );
  } finally {
    delete process.env.VALHALLA_URL;
  }
});

// A pool that honours an UPDATE's snapshot guard the way Postgres would, so "the write did not
// land" is observable with no database. `live` is the row as it stands now; `queued` is what the
// pass snapshotted. Mutating `live` from `onStamps` reproduces a re-dispatch mid-pass.
const SNAPSHOT_COLS = ['prev_ticket_id', 'technician_user_id', 'straight_km', 'chain_straight_km'];
function fakeGuardedPool(queued, live, stamps, onStamps) {
  const applied = [];
  const client = {
    query: async (sql, params) => {
      if (/FROM dispatch_stamps/.test(sql)) {
        onStamps();
        return { rows: stamps };
      }
      if (/FROM ticket_dispatch/.test(sql)) return { rows: [queued] };
      if (/^\s*UPDATE ticket_dispatch/.test(sql)) {
        const ok = SNAPSHOT_COLS.every((col) => {
          const m = new RegExp(`${col} IS NOT DISTINCT FROM \\$(\\d+)`).exec(sql);
          return !m || String(params[m[1] - 1]) === String(live[col]);
        });
        if (ok) applied.push({ sql, params });
        return { rows: [], rowCount: ok ? 1 : 0 };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  return { applied, pool: { connect: async () => client } };
}

test('a re-dispatch mid-pass stops the backfill writing a cross-visit chain distance', async () => {
  const { backfillRoadDistances } = require('./services/roadBackfill');
  // The pass snapshots visit X behind P1 under technician 1, baseline 8 km.
  const queued = {
    id: 9,
    ticket_id: 1,
    prev_ticket_id: 2,
    technician_user_id: 1,
    road_distance_attempts: 0,
    travel_method: 'valhalla',
    travel_km: '1.00',
    straight_km: '1.00',
    chain_method: 'haversine',
    chain_km: '8.00',
    chain_straight_km: '8.00',
  };
  // Meanwhile a dispatcher cancels and re-dispatches X: new previous job, new technician, new
  // baseline — and chain_method back to 'haversine', so that guard alone would still match.
  const live = { ...queued };
  const stamps = [
    {
      ticket_id: 2,
      user_id: 1,
      kind: 'arrive',
      lat: '43.38',
      lng: '-79.38',
      captured_at: '2026-01-01T09:00:00Z',
    },
    {
      ticket_id: 1,
      user_id: 1,
      kind: 'depart',
      lat: '43.65',
      lng: '-79.38',
      captured_at: '2026-01-01T09:40:00Z',
    },
  ];
  const { applied, pool } = fakeGuardedPool(queued, live, stamps, () => {
    live.prev_ticket_id = 9;
    live.technician_user_id = 2;
    live.chain_km = '30.00';
    live.chain_straight_km = '30.00';
  });
  process.env.VALHALLA_URL = 'http://engine.invalid';
  try {
    // 35 km for an unrelated pair, which clears the STALE 8 km baseline.
    await backfillRoadDistances({
      pool,
      fetchImpl: okFetch({ sources_to_targets: [[{ distance: 35, time: 2400 }]] }),
    });
    assert.deepEqual(
      applied.map((a) => a.sql.replace(/\s+/g, ' ').slice(0, 40)),
      [],
      'the backfill wrote to a row that had been re-dispatched since it was queued'
    );
  } finally {
    delete process.env.VALHALLA_URL;
  }
});
