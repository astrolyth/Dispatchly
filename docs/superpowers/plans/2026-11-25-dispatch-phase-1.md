# Technician Dispatch Phase 1 — Dispatch & Travel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A dispatcher assigns a site visit to a technician; the technician accepts, presses *Going on site* and *I'm on site* on a phone, and the backend records both GPS positions and derives the travel and inter-job distances.

**Architecture:** All business logic that can be tested without a database lives in four pure modules (`dispatchState`, `coords`, `distance`, and the previous-stamp selector); controllers stay thin wrappers that do SQL and call those modules. Position stamps are append-only with a uniqueness constraint, so a repeated request from a flaky mobile network can never double-count mileage. The field lifecycle lives in its own `ticket_dispatch` table and does not touch `tickets.status` semantics beyond the two transitions the spec names.

**Tech Stack:** Node 26, Express 5, PostgreSQL + PostGIS, `pg` (no ORM), `node --test`, React 19 + React Router 7 data APIs, Tailwind 4, Vite 8.

**Spec:** `docs/superpowers/specs/2026-11-25-technician-dispatch-design.md` (§1–§5, §7, §8, §11, §13 Phase 1, §14)

## Global Constraints

- Phase 1 is **haversine only**. No OSRM, no pgRouting, no HTTP call to any routing service. `distance_method` is always `'haversine'` in this phase.
- **Tests must run with no database.** The existing suite is DB-free (`src/time.test.js` header: "run with `npm test` (no DB needed)"). Every new test is a pure unit test. Controller behaviour is verified by the documented curl sequences in Tasks 5 and 6.
- No new npm dependencies in Phase 1. (`multer` arrives in Phase 2.)
- Migrations are plain `exports.up(client)` / `exports.down(client)` using `client.query`, numbered `023_`, following `migrations/022_rbac_permissions.js`.
- Ticket-adjacent authorisation uses `requireRole` + `src/config/constants.js`, **not** the `role_permissions` table — the convention documented at the top of `src/middleware/rbac.js`. No rows are added to `permissions`.
- Distances are computed once at transition time and stored. Nothing recomputes a stored distance on read.
- A missing or refused GPS fix never blocks a transition: no stamp row is written, the timestamp still lands, and `distance_verified` becomes `FALSE`.
- Look-back window for the inter-job leg: **16 hours**. A previous stamp outside it leaves `chain_km` as `NULL`, never `0`.
- Degraded-accuracy threshold: **200 m**.
- Backend code style: Biome (`npm run check` in `backend/`). Frontend likewise in `frontend/`.
- Commit messages follow the existing log: `feat:` / `fix:` / `test:` prefix.

## Review Focus

Five input classes the spec implies but which no task's happy path exercises. Each has a test added to the task that owns the code.

1. **Coordinates arriving as strings** — a React form body sends `"43.6532"`, not `43.6532`. `validateStamp` must coerce and still range-check, or every mileage figure silently becomes `NaN`. (Task 3)
2. **Departure and arrival at the identical point** — a technician already on site presses both buttons. Haversine must return `0`, not `NaN` from a floating-point `acos` domain overflow. (Task 4)
3. **A device clock that is wrong or in the future** — an offline phone replaying a queued stamp. `device_captured_at` beyond ±24 h of server time must be rejected, not stored as fact. (Task 3)
4. **Another technician's stamps in the chain window** — two technicians working the same site. The previous-stamp selector must consider only the caller's own stamps and must skip the current ticket. (Task 4)
5. **The same transition posted twice concurrently** — a double tap, or a retry after a timeout the client never saw succeed. One stamp, one timestamp, one distance. (Task 6, verified against the database)

---

## File Structure

**Backend — created**

| File | Responsibility |
|---|---|
| `backend/migrations/023_dispatch_core.js` | PostGIS extension, `tickets.requires_onsite`, `ticket_dispatch`, `dispatch_stamps` |
| `backend/src/services/dispatchState.js` | Pure state machine: which transitions are legal and what they imply |
| `backend/src/utils/coords.js` | Pure validation and normalisation of a position payload |
| `backend/src/services/distance.js` | Pure haversine, the previous-stamp selector, and the provider seam |
| `backend/src/controllers/dispatchController.js` | SQL and HTTP for every dispatch endpoint |
| `backend/src/routes/dispatch.js` | `/api/dispatch/*` routes |
| `backend/src/dispatch.test.js` | All Phase 1 unit tests |

**Backend — modified**

| File | Change |
|---|---|
| `backend/src/config/constants.js` | Add `DISPATCH_STATES`, `CAN_DISPATCH`, `CAN_FIELD_WORK`, `DISPATCH_LOOKBACK_HOURS`, `GPS_ACCURACY_LIMIT_M` |
| `backend/src/index.js` | Mount `dispatchRoutes` at `/api/dispatch` |
| `backend/src/routes/tickets.js` | Add the four `/:id/dispatch*` routes |

**Frontend — created**

| File | Responsibility |
|---|---|
| `frontend/src/utils/geo.js` | `currentPosition()` — never rejects |
| `frontend/src/pages/DispatchBoardPage.jsx` | `/dispatch` — queue + technician roster |
| `frontend/src/pages/FieldJobsPage.jsx` | `/field` — the technician's job list |
| `frontend/src/pages/FieldJobPage.jsx` | `/field/:id` — one job, one primary action |

**Frontend — modified**

| File | Change |
|---|---|
| `frontend/src/App.jsx` | Three routes with their loaders and actions |
| `frontend/src/components/layout/Sidebar.jsx` | `Dispatch` (staff) and `My Jobs` (field) nav entries |
| `frontend/src/context/AuthContext.jsx` | Export `CAN_DISPATCH`, `CAN_FIELD_WORK` |
| `frontend/src/pages/TicketDetailPage.jsx` | "Requires site visit" toggle and a read-only dispatch panel |

---

## Task 1: Migration and constants

**Files:**
- Create: `backend/migrations/023_dispatch_core.js`
- Modify: `backend/src/config/constants.js`

**Interfaces:**
- Consumes: nothing.
- Produces: tables `ticket_dispatch`, `dispatch_stamps`; column `tickets.requires_onsite`. From `constants.js`: `DISPATCH_STATES` (array), `CAN_DISPATCH` (array), `CAN_FIELD_WORK` (array), `DISPATCH_LOOKBACK_HOURS` (number), `GPS_ACCURACY_LIMIT_M` (number).

- [ ] **Step 1: Confirm PostGIS is available before writing anything**

Run: `cd backend && node -e "require('dotenv').config();const{Pool}=require('pg');const p=new Pool({host:process.env.DB_HOST||'localhost',port:+(process.env.DB_PORT||5432),database:process.env.DB_NAME||'dispatchly',user:process.env.DB_USER||'postgres',password:process.env.DB_PASSWORD||''});p.query(\"SELECT name,default_version FROM pg_available_extensions WHERE name='postgis'\").then(r=>console.log(r.rows)).finally(()=>p.end())"`

Expected: one row naming `postgis` and a version. **If the result is an empty array, stop and report it** — spec §14.1 prerequisite is unmet and the fallback design (two `DOUBLE PRECISION` columns instead of `GEOGRAPHY`) must be approved before continuing.

- [ ] **Step 2: Write the migration**

`exports.up` runs, in order: `CREATE EXTENSION IF NOT EXISTS postgis`, then the `ALTER TABLE tickets` and the two `CREATE TABLE` statements exactly as given in spec §4.1, §4.2 and §4.3, then their indexes. `exports.down` drops `dispatch_stamps`, then `ticket_dispatch`, then the `requires_onsite` column. **`down` must not drop the `postgis` extension** — other things may come to depend on it, and dropping an extension another object uses fails.

- [ ] **Step 3: Apply, round-trip, re-apply**

Run: `cd backend && npm run migrate up && npm run migrate:status`
Expected: `✓ Applied: 023_dispatch_core.js`, and status lists it as applied with 0 pending.

Run: `npm run migrate:down && npm run migrate up`
Expected: both succeed with no error. This proves `down` is correct, which the runner relies on.

- [ ] **Step 4: Verify the geography column and the constraint**

Run: `cd backend && node -e "require('dotenv').config();const{Pool}=require('pg');const p=new Pool({host:process.env.DB_HOST||'localhost',port:+(process.env.DB_PORT||5432),database:process.env.DB_NAME||'dispatchly',user:process.env.DB_USER||'postgres',password:process.env.DB_PASSWORD||''});p.query(\"SELECT column_name,udt_name FROM information_schema.columns WHERE table_name='dispatch_stamps' ORDER BY ordinal_position\").then(r=>console.table(r.rows)).finally(()=>p.end())"`

Expected: a `geog` column with `udt_name` = `geography`.

- [ ] **Step 5: Add the constants**

In `backend/src/config/constants.js`, following the existing comment-per-block style, add and export:

```js
const DISPATCH_STATES = ['scheduled','en_route','on_site','work_complete','closed','cancelled'];
const CAN_DISPATCH = ['admin', 'manager', 'agent'];
const CAN_FIELD_WORK = ['technician', 'agent', 'specialist'];
const DISPATCH_LOOKBACK_HOURS = 16;
const GPS_ACCURACY_LIMIT_M = 200;
```

- [ ] **Step 6: Lint and commit**

```bash
cd backend && npm run check
git add migrations/023_dispatch_core.js src/config/constants.js
git commit -m "feat: add dispatch core schema and constants"
```

---

## Task 2: Pure dispatch state machine

**Files:**
- Create: `backend/src/services/dispatchState.js`
- Test: `backend/src/dispatch.test.js`

**Interfaces:**
- Consumes: `DISPATCH_STATES` from `src/config/constants.js`.
- Produces:
  - `assertTransition(currentState, action, ctx)` → returns the next state string, or throws an `Error` carrying a numeric `.status` property (`403` or `409`). `action` ∈ `'en_route' | 'on_site' | 'work_complete' | 'close' | 'cancel'`. `ctx` = `{ assignmentStatus, isAssignedTechnician, isDispatcher }`.
  - `ticketStatusFor(action)` → `'In Progress' | 'Resolved' | 'Closed' | null`.

Phase 1 implements the whole table so Phase 2 adds no new logic here, but only `en_route` and `on_site` get called this phase.

- [ ] **Step 1: Write the failing tests**

Append to `backend/src/dispatch.test.js` (create it with the same two-line header style as `src/time.test.js`):

```js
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
  for (const [from, action] of [['scheduled','on_site'], ['scheduled','work_complete'],
                                ['en_route','work_complete'], ['on_site','close'],
                                ['closed','en_route'], ['cancelled','en_route']]) {
    assert.throws(() => assertTransition(from, action, tech), (e) => e.status === 409,
      `${from} -> ${action} should be 409`);
  }
});

test('assertTransition requires an accepted assignment before travel', () => {
  const { assertTransition } = require('./services/dispatchState');
  for (const assignmentStatus of ['unassigned', 'pending_acceptance', 'declined']) {
    assert.throws(
      () => assertTransition('scheduled', 'en_route',
        { assignmentStatus, isAssignedTechnician: true, isDispatcher: false }),
      (e) => e.status === 409);
  }
});

test('assertTransition refuses a technician acting on someone else\'s job with 403', () => {
  const { assertTransition } = require('./services/dispatchState');
  const other = { assignmentStatus: 'accepted', isAssignedTechnician: false, isDispatcher: false };
  assert.throws(() => assertTransition('scheduled', 'en_route', other), (e) => e.status === 403);
  assert.throws(() => assertTransition('en_route', 'on_site', other), (e) => e.status === 403);
});

test('assertTransition allows cancel only for a dispatcher and not after closing', () => {
  const { assertTransition } = require('./services/dispatchState');
  const disp = { assignmentStatus: 'accepted', isAssignedTechnician: false, isDispatcher: true };
  assert.equal(assertTransition('en_route', 'cancel', disp), 'cancelled');
  assert.throws(() => assertTransition('closed', 'cancel', disp), (e) => e.status === 409);
  assert.throws(() => assertTransition('en_route', 'cancel',
    { assignmentStatus: 'accepted', isAssignedTechnician: true, isDispatcher: false }),
    (e) => e.status === 403);
});

test('ticketStatusFor maps only the transitions that move a ticket', () => {
  const { ticketStatusFor } = require('./services/dispatchState');
  assert.equal(ticketStatusFor('en_route'), 'In Progress');
  assert.equal(ticketStatusFor('work_complete'), 'Resolved');
  assert.equal(ticketStatusFor('close'), 'Closed');
  assert.equal(ticketStatusFor('on_site'), null);
  assert.equal(ticketStatusFor('cancel'), null);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && npm test`
Expected: FAIL — `Cannot find module './services/dispatchState'`.

- [ ] **Step 3: Implement `backend/src/services/dispatchState.js`**

A `TRANSITIONS` object keyed by action, each entry giving the permitted `from` states, the resulting state, who may act (`'technician'` or `'dispatcher'`), and whether an accepted assignment is required. `assertTransition` checks the actor first (throw `403`), then the `from` state and the assignment precondition (throw `409`). Set `.status` on the thrown `Error` and give it a message naming the current state, since the controller returns that message to the client. Export `assertTransition` and `ticketStatusFor`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && npm test`
Expected: PASS, all six new tests, and the existing `time`, `security` and `slaSettings` suites still green.

- [ ] **Step 5: Commit**

```bash
git add src/services/dispatchState.js src/dispatch.test.js
git commit -m "feat: add pure dispatch state machine with tests"
```

---

## Task 3: Pure position-payload validation

**Files:**
- Create: `backend/src/utils/coords.js`
- Test: `backend/src/dispatch.test.js`

**Interfaces:**
- Consumes: `GPS_ACCURACY_LIMIT_M` from `src/config/constants.js`.
- Produces: `validateStamp(body, now = new Date())` → `{ ok: true, value: { lat, lng, accuracy_m, source, device_captured_at, verified } }` or `{ ok: false, error: '<message>' }`. For `source: 'unavailable'`, `lat`/`lng` are `null` and `verified` is `false`. `verified` is `false` whenever `source !== 'gps'` or `accuracy_m > GPS_ACCURACY_LIMIT_M`.

- [ ] **Step 1: Write the failing tests**

```js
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
  for (const body of [{ lat: 91, lng: 0 }, { lat: -90.1, lng: 0 }, { lat: 0, lng: 180.5 },
                      { lat: 0, lng: -181 }, { lat: 'north', lng: 0 }, { lat: NaN, lng: 0 },
                      { lat: null, lng: 0 }, { lat: 0 }, { lng: 0 }, {}]) {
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
  assert.equal(validateStamp({ ...base, device_captured_at: '2026-11-25T11:00:00Z' }, now).ok, true);
  assert.equal(validateStamp({ ...base, device_captured_at: '2026-11-27T12:00:00Z' }, now).ok, false);
  assert.equal(validateStamp({ ...base, device_captured_at: '2026-11-23T11:00:00Z' }, now).ok, false);
  assert.equal(validateStamp({ ...base, device_captured_at: 'not-a-date' }, now).ok, false);
  // Absent is fine — the server clock is then the only record.
  assert.equal(validateStamp(base, now).value.device_captured_at, null);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && npm test`
Expected: FAIL — `Cannot find module './utils/coords'`.

- [ ] **Step 3: Implement `backend/src/utils/coords.js`**

Coerce with `Number(...)` and reject anything not `Number.isFinite`. Note that `Number(null)` is `0` and `Number('')` is `0`, so test for presence before coercing — `0` is a valid latitude. `source` defaults to `'gps'` and is restricted to `gps | manual | unavailable`. Export `validateStamp`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/utils/coords.js src/dispatch.test.js
git commit -m "feat: add position payload validation with tests"
```

---

## Task 4: Pure distance module

**Files:**
- Create: `backend/src/services/distance.js`
- Test: `backend/src/dispatch.test.js`

**Interfaces:**
- Consumes: `DISPATCH_LOOKBACK_HOURS` from `src/config/constants.js`.
- Produces:
  - `haversineKm(a, b)` → kilometres as a `Number`, where a point is `{ lat, lng }`. Returns `null` if either point is missing or has a null coordinate.
  - `pickPreviousStamp(rows, { userId, ticketId, before, lookbackHours })` → the chosen row or `null`. `rows` are stamp rows `{ ticket_id, user_id, captured_at, lat, lng }`.
  - `roadDistanceKm(a, b)` → `Promise<{ km, method }>`. Phase 1 always resolves `{ km: haversineKm(a, b), method: 'haversine' }` and never rejects.

Distance is computed in JavaScript rather than with PostGIS `ST_Distance` so that it is unit-testable without a database, which the project's DB-free test convention requires. The `geography` column still stores the points for indexed spatial queries later.

- [ ] **Step 1: Write the failing tests**

```js
test('haversineKm matches a known distance', () => {
  const { haversineKm } = require('./services/distance');
  const toronto = { lat: 43.6532, lng: -79.3832 };
  const ottawa  = { lat: 45.4215, lng: -75.6972 };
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
  assert.equal(pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 }), null);
  assert.equal(pickPreviousStamp([], { userId: 5, ticketId: 42, before, lookbackHours: 16 }), null);
});

test('pickPreviousStamp ignores stamps at or after the reference time', () => {
  const { pickPreviousStamp } = require('./services/distance');
  const before = new Date('2026-11-25T12:00:00Z');
  const rows = [{ ticket_id: 41, user_id: 5, captured_at: new Date('2026-11-25T12:30:00Z'), lat: 1, lng: 1 }];
  assert.equal(pickPreviousStamp(rows, { userId: 5, ticketId: 42, before, lookbackHours: 16 }), null);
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && npm test`
Expected: FAIL — `Cannot find module './services/distance'`.

- [ ] **Step 3: Implement `backend/src/services/distance.js`**

For `haversineKm` use the standard formula with `R = 6371.0088` km and `asin(sqrt(a))`, not `acos` — `acos` overflows its domain for identical points and yields `NaN`, which Review Focus item 2 forbids. Clamp the `sqrt(a)` argument to `[0, 1]` as a second guard. `pickPreviousStamp` filters then takes the maximum `captured_at`; keep it a single pass rather than sorting a copy. Document at the top of the file, in one line, that `roadDistanceKm` is the seam where OSRM arrives in Phase 3.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/distance.js src/dispatch.test.js
git commit -m "feat: add haversine distance and previous-stamp selection with tests"
```

---

## Task 5: Dispatcher endpoints

**Files:**
- Create: `backend/src/controllers/dispatchController.js`, `backend/src/routes/dispatch.js`
- Modify: `backend/src/index.js`, `backend/src/routes/tickets.js`

**Interfaces:**
- Consumes: `CAN_DISPATCH` and `DISPATCH_STATES` (Task 1); `assertTransition` (Task 2); `findBestAgent` from the existing `src/services/skillsRouter.js`; `withTransaction` from `src/db/tx.js`; `notify`/`notifyMany` from `src/services/notifier.js`; `requireAuth`/`requireRole` from `src/middleware/auth.js`; `requireTicketAccess` from `src/controllers/ticketController.js`.
- Produces, all exported from `dispatchController.js`: `getBoard`, `getTechnicians`, `suggestTechnician`, `createDispatch`, `cancelDispatch`, `getDispatch`.

- [ ] **Step 1: Implement the dispatcher controller handlers**

Each is an `async (req, res, next)` with a `try/catch` calling `next(err)`, matching `ticketController.js`.

- `getBoard` — `GET /api/dispatch`. Tickets where `requires_onsite` is true and `status NOT IN ('Closed')`, left-joined to `ticket_dispatch` and to `users` for the technician name. Accepts optional `state`, `technician_id`, `priority` query filters. Enrich each row with the existing `enrich` helper from `src/utils/sla.js`, as `getTickets` does, so the board can show SLA bars. Order by `priority ASC, t.created_at ASC`.
- `getTechnicians` — `GET /api/dispatch/technicians`. Active users whose role is in `CAN_FIELD_WORK`, each with `current_status`, `current_status_since`, an open-ticket count (the same correlated subquery `skillsRouter` uses), their current non-terminal `ticket_dispatch` row if any, and their most recent `dispatch_stamps` row as `last_lat`, `last_lng`, `last_seen_at` via `ST_Y(geog::geometry)` and `ST_X(geog::geometry)`.
- `suggestTechnician` — `GET /api/dispatch/suggest/:ticketId`. Loads the ticket, calls `findBestAgent(ticket)`, returns `{ suggested }` or `{ suggested: null }`. No new scoring logic.
- `createDispatch` — `POST /api/tickets/:id/dispatch`, body `{ technician_user_id?, scheduled_for? }`. In one `withTransaction`: set `tickets.requires_onsite = TRUE`; `INSERT INTO ticket_dispatch (ticket_id, dispatched_by_user_id, scheduled_for) ... ON CONFLICT (ticket_id) DO UPDATE SET scheduled_for = EXCLUDED.scheduled_for, updated_at = NOW()`; and when `technician_user_id` is present, set `tickets.assigned_to_user_id`, `assignment_status = 'pending_acceptance'` and `ticket_dispatch.technician_user_id`, then `notify(technician_user_id, ticketId, 'ticket_assigned', …)` **after** the transaction commits, so a rolled-back dispatch never sends a notification. Validate that the target user is active and in `CAN_FIELD_WORK`; `400` otherwise.
- `cancelDispatch` — `POST /api/tickets/:id/dispatch/cancel`, body `{ reason }`. `assertTransition(current, 'cancel', { isDispatcher: true, … })`, set state `cancelled`, clear `tickets.assigned_to_user_id` and set `assignment_status = 'unassigned'`, then notify the technician.
- `getDispatch` — `GET /api/tickets/:id/dispatch`. The `ticket_dispatch` row plus its stamps as `[{ kind, lat, lng, accuracy_m, source, captured_at }]`. `404` when no dispatch row exists.

- [ ] **Step 2: Wire the routes**

`backend/src/routes/dispatch.js`: `router.use(requireAuth)`, then `GET /` → `getBoard`, `GET /technicians` → `getTechnicians`, `GET /suggest/:ticketId` → `suggestTechnician`, each behind `requireRole(...CAN_DISPATCH)`. Mount in `index.js` as `app.use('/api/dispatch', dispatchRoutes)` alongside the existing mounts.

In `backend/src/routes/tickets.js` add, after the time-tracking block:

```js
router.get('/:id/dispatch', requireTicketAccess, getDispatch);
router.post('/:id/dispatch', requireRole(...CAN_DISPATCH), requireTicketAccess, createDispatch);
router.post('/:id/dispatch/cancel', requireRole(...CAN_DISPATCH), requireTicketAccess, cancelDispatch);
```

- [ ] **Step 3: Verify the server starts and the board responds**

Run: `cd backend && npm run dev` in one shell. In another, logging in first as an admin from the seed data:

```bash
cd backend
curl -s -c /tmp/dj.jar -X POST localhost:3001/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"<admin email from seeds/01_demo_data.js>","password":"<seed password>"}' | head -c 200
curl -s -b /tmp/dj.jar localhost:3001/api/dispatch | head -c 400
curl -s -b /tmp/dj.jar localhost:3001/api/dispatch/technicians | head -c 400
curl -s -b /tmp/dj.jar -X POST localhost:3001/api/tickets/1/dispatch \
  -H 'Content-Type: application/json' -d '{}' | head -c 300
curl -s -b /tmp/dj.jar localhost:3001/api/tickets/1/dispatch | head -c 400
```

Expected: the board returns a JSON array (empty before any ticket is flagged); after the `POST`, ticket 1 appears on the board and `GET .../dispatch` returns a record with `state: "scheduled"` and `stamps: []`.

- [ ] **Step 4: Verify a technician cannot dispatch**

Log in as a seeded technician into a second cookie jar and repeat the `POST /api/tickets/1/dispatch`.
Expected: `403` with `Insufficient permissions for this action`.

- [ ] **Step 5: Lint and commit**

```bash
cd backend && npm run check
git add src/controllers/dispatchController.js src/routes/dispatch.js src/routes/tickets.js src/index.js
git commit -m "feat: add dispatcher board, roster and dispatch endpoints"
```

---

## Task 6: Technician travel transitions

**Files:**
- Modify: `backend/src/controllers/dispatchController.js`, `backend/src/routes/tickets.js`, `backend/src/routes/dispatch.js`

**Interfaces:**
- Consumes: `assertTransition`, `ticketStatusFor` (Task 2); `validateStamp` (Task 3); `haversineKm`, `pickPreviousStamp`, `roadDistanceKm` (Task 4); `DISPATCH_LOOKBACK_HOURS`, `CAN_FIELD_WORK` (Task 1); `onTicketResolved` from `src/services/scheduleManager.js`.
- Produces: `getMyJobs`, `transition` exported from `dispatchController.js`. `transition(action)` is a handler factory so `en-route` and `on-site` share one code path.

- [ ] **Step 1: Implement `getMyJobs`**

`GET /api/dispatch/mine`. Tickets assigned to `req.user.userId` with `requires_onsite = TRUE` and `status <> 'Closed'`, joined to `ticket_dispatch`, each enriched with `enrich` from `src/utils/sla.js`. Order `priority ASC, COALESCE(scheduled_for, dispatched_at) ASC`.

- [ ] **Step 2: Implement `transition(action)`**

One `withTransaction` per request, in this order:

1. `SELECT … FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE` — the row lock is what makes two concurrent requests serialise. `404` when absent.
2. Load the ticket's `assigned_to_user_id` and `assignment_status` in the same transaction.
3. `validateStamp(req.body)` → `400` with its `error` on failure.
4. **Idempotency short-circuit, before any state check:** if `dispatch.state` already equals the state this action produces (`en_route` for the en-route action, `on_site` for on-site), commit nothing and return `200` with the existing record. Ordering matters — if `assertTransition` ran first it would reject the retry as out-of-order, so a retry the client never saw succeed must be answered here, while a genuinely wrong transition still falls through to step 5 and gets its `409`.
5. `assertTransition(dispatch.state, action, { assignmentStatus, isAssignedTechnician: ticket.assigned_to_user_id === req.user.userId, isDispatcher: false })`. A thrown error becomes `res.status(err.status).json({ error: err.message, state: dispatch.state })`.
6. When the position is present (`source !== 'unavailable'`): `INSERT INTO dispatch_stamps (…, geog, …) VALUES (…, ST_SetSRID(ST_MakePoint($lng, $lat), 4326)::geography, …) ON CONFLICT (ticket_id, kind) DO NOTHING RETURNING id`. **`ST_MakePoint` takes longitude first** — swapping them puts every Canadian job in Antarctica.
7. Compute distances. For `on_site`: load this ticket's `depart` stamp and `roadDistanceKm(depart, arrive)` → `travel_km`, `distance_method`; `travel_minutes` is the whole-minute difference between the two `captured_at` values. For `en_route`: select the caller's stamps from the last `DISPATCH_LOOKBACK_HOURS` hours with `ST_Y`/`ST_X` as `lat`/`lng`, pass them to `pickPreviousStamp`, and store `prev_ticket_id` and `chain_km`. Also store `straight_km` from `haversineKm`.
8. `UPDATE ticket_dispatch` with the new `state`, the `en_route_at`/`on_site_at` timestamp, the distances, and `distance_verified = (existing AND stamp.verified)` — once a leg is unverified the record stays unverified.
9. When `ticketStatusFor(action)` is non-null and the ticket's status is still `'New'`, update `tickets.status`. For `en_route` that is the only ticket change this phase.

After the commit: `notifyMany` the dispatchers and the requester with `dispatch_en_route` / `dispatch_on_site`, as spec §10 lists. Notifications never run inside the transaction.

- [ ] **Step 3: Wire the routes**

In `routes/dispatch.js`: `router.get('/mine', requireRole(...CAN_FIELD_WORK), getMyJobs);` — placed **before** any `/:param` route so `mine` is not swallowed as a parameter.

In `routes/tickets.js`:

```js
router.post('/:id/dispatch/en-route', requireRole(...CAN_FIELD_WORK), requireTicketAccess, transition('en_route'));
router.post('/:id/dispatch/on-site',  requireRole(...CAN_FIELD_WORK), requireTicketAccess, transition('on_site'));
```

- [ ] **Step 4: Verify the happy path end to end**

With the server running, as a seeded technician who has accepted ticket 1 (`POST /api/tickets/1/accept`):

```bash
curl -s -b /tmp/tech.jar -X POST localhost:3001/api/tickets/1/dispatch/en-route \
  -H 'Content-Type: application/json' \
  -d '{"lat":43.6532,"lng":-79.3832,"accuracy_m":10}'
curl -s -b /tmp/tech.jar -X POST localhost:3001/api/tickets/1/dispatch/on-site \
  -H 'Content-Type: application/json' \
  -d '{"lat":43.7615,"lng":-79.4111,"accuracy_m":14}'
curl -s -b /tmp/tech.jar localhost:3001/api/tickets/1/dispatch
```

Expected: `state: "on_site"`, two stamps, `travel_km` ≈ `12.2`, `distance_method: "haversine"`, `distance_verified: true`.

- [ ] **Step 5: Verify the coordinates are not transposed**

Run: `cd backend && node -e "require('dotenv').config();const{Pool}=require('pg');const p=new Pool({host:process.env.DB_HOST||'localhost',port:+(process.env.DB_PORT||5432),database:process.env.DB_NAME||'dispatchly',user:process.env.DB_USER||'postgres',password:process.env.DB_PASSWORD||''});p.query('SELECT kind, ST_Y(geog::geometry) AS lat, ST_X(geog::geometry) AS lng FROM dispatch_stamps WHERE ticket_id=1').then(r=>console.table(r.rows)).finally(()=>p.end())"`

Expected: `lat` ≈ `43.65`, `lng` ≈ `-79.38`. A latitude of `-79` means the arguments to `ST_MakePoint` are the wrong way round.

- [ ] **Step 6: Verify the Review Focus cases against the database**

```bash
# 1. Double tap — concurrent, not sequential. One stamp only.
curl -s -b /tmp/tech.jar -X POST localhost:3001/api/tickets/2/dispatch/en-route \
  -H 'Content-Type: application/json' -d '{"lat":43.6,"lng":-79.4,"accuracy_m":9}' &
curl -s -b /tmp/tech.jar -X POST localhost:3001/api/tickets/2/dispatch/en-route \
  -H 'Content-Type: application/json' -d '{"lat":43.6,"lng":-79.4,"accuracy_m":9}' &
wait
# Expect: both 200, exactly one row.
psql "$DB_NAME" -c "SELECT count(*) FROM dispatch_stamps WHERE ticket_id=2 AND kind='depart'"

# 2. Out of order — on-site before en-route on a fresh ticket.
curl -s -i -b /tmp/tech.jar -X POST localhost:3001/api/tickets/3/dispatch/on-site \
  -H 'Content-Type: application/json' -d '{"lat":43.6,"lng":-79.4}' | head -1
# Expect: HTTP/1.1 409

# 3. GPS refused — transition succeeds, no stamp, unverified.
curl -s -b /tmp/tech.jar -X POST localhost:3001/api/tickets/3/dispatch/en-route \
  -H 'Content-Type: application/json' -d '{"source":"unavailable"}'
# Expect: state en_route, distance_verified false, stamps [].

# 4. Someone else's job.
curl -s -i -b /tmp/othertech.jar -X POST localhost:3001/api/tickets/1/dispatch/on-site \
  -H 'Content-Type: application/json' -d '{"lat":43.6,"lng":-79.4}' | head -1
# Expect: HTTP/1.1 403 (requireTicketAccess rejects it before the state machine does).

# 5. Bad coordinates.
curl -s -i -b /tmp/tech.jar -X POST localhost:3001/api/tickets/4/dispatch/en-route \
  -H 'Content-Type: application/json' -d '{"lat":91,"lng":0}' | head -1
# Expect: HTTP/1.1 400
```

Record each actual result in the commit message body. Any mismatch is a bug in this task, not an accepted result.

- [ ] **Step 7: Lint and commit**

```bash
cd backend && npm run check && npm test
git add src/controllers/dispatchController.js src/routes/tickets.js src/routes/dispatch.js
git commit -m "feat: add en-route and on-site transitions with GPS stamps and mileage"
```

---

## Task 7: Dispatch board page

**Files:**
- Create: `frontend/src/pages/DispatchBoardPage.jsx`
- Modify: `frontend/src/App.jsx`, `frontend/src/components/layout/Sidebar.jsx`, `frontend/src/context/AuthContext.jsx`

**Interfaces:**
- Consumes: `GET /api/dispatch`, `GET /api/dispatch/technicians`, `GET /api/dispatch/suggest/:ticketId`, `POST /api/tickets/:id/dispatch` (Task 5).
- Produces: `DispatchBoardPage` default export, plus named `dispatchBoardLoader` and `dispatchBoardAction`, matching the convention in `App.jsx`.

- [ ] **Step 1: Write the loader and action**

`dispatchBoardLoader` fetches the board and the roster with `Promise.all` and `credentials: 'include'`, each falling back to an empty collection when `!res.ok` — the pattern in `agentStatusLoader`. `dispatchBoardAction` reads `_intent` from the form data, as `ticketDetailAction` does, handling `assign` (POST the dispatch with `technician_user_id`), `flag_onsite` (POST the dispatch with no technician) and `cancel`. Each returns `{ ok: true, intent }` or `{ error, intent }`.

- [ ] **Step 2: Build the two-column board**

Within `PageHeader` from `../components/layout/Layout`. Left column: queue rows showing `PriorityBadge`, title, `tickets.location`, `SlaBar`, and an assign control. Right column: technician cards with the status dot, open-ticket count, current dispatch state, and the age of their last known position rendered with `formatDistanceToNow` from `date-fns`. Reuse `EmptyState` when either side is empty. Do not add a map — spec §8.1 defers it.

- [ ] **Step 3: Register the route and nav**

In `App.jsx` add `{ path: 'dispatch', element: <DispatchBoardPage />, loader: dispatchBoardLoader, action: dispatchBoardAction }` to the root route's children. In `AuthContext.jsx` export `CAN_DISPATCH = ['admin','manager','agent']` and `CAN_FIELD_WORK = ['technician','agent','specialist']`. In `Sidebar.jsx` add a `Dispatch` entry to `STAFF_NAV` with an inline SVG icon in the established style.

- [ ] **Step 4: Verify in the browser**

Run `cd frontend && npm run dev` with the backend running. Log in as an admin, open `/dispatch`.
Expected: the sidebar shows `Dispatch`; the page lists any ticket flagged `requires_onsite` and every technician with a status; assigning a technician from a queue row makes that ticket show `Pending Acceptance` after the revalidation.

- [ ] **Step 5: Lint and commit**

```bash
cd frontend && npm run check
git add src/pages/DispatchBoardPage.jsx src/App.jsx src/components/layout/Sidebar.jsx src/context/AuthContext.jsx
git commit -m "feat: add dispatch board page"
```

---

## Task 8: Geolocation helper and the field view

**Files:**
- Create: `frontend/src/utils/geo.js`, `frontend/src/pages/FieldJobsPage.jsx`, `frontend/src/pages/FieldJobPage.jsx`
- Modify: `frontend/src/App.jsx`, `frontend/src/components/layout/Sidebar.jsx`

**Interfaces:**
- Consumes: `GET /api/dispatch/mine`, `GET /api/tickets/:id/dispatch`, `POST /api/tickets/:id/dispatch/en-route`, `POST /api/tickets/:id/dispatch/on-site` (Task 6); the existing `POST /api/tickets/:id/accept`, `/decline`, `/comments`, `/time`.
- Produces: `currentPosition({ timeoutMs })` from `utils/geo.js` resolving to `{ lat, lng, accuracy_m, source, device_captured_at }`, shaped to post directly as the transition body. `FieldJobsPage` + `fieldJobsLoader`; `FieldJobPage` + `fieldJobLoader` + `fieldJobAction`.

- [ ] **Step 1: Implement `frontend/src/utils/geo.js`**

Wrap `navigator.geolocation.getCurrentPosition` in a `Promise` that **always resolves**: on success return the coordinates with `source: 'gps'`, `accuracy_m: coords.accuracy` and `device_captured_at: new Date().toISOString()`; on error, on a timeout, or when `navigator.geolocation` is absent, resolve `{ source: 'unavailable', device_captured_at: … }`. Use `enableHighAccuracy: true` and retry once after a timeout before giving up. Spec §8.3.

- [ ] **Step 2: Build `/field` — the job list**

`fieldJobsLoader` fetches `/api/dispatch/mine`. A single stacked column of cards, each with `PriorityBadge`, title, site, SLA remaining, the dispatch state, and a `Link` to `/field/:id`. Phone-first: full-width cards, no table, tap targets at least 44 px tall.

- [ ] **Step 3: Build `/field/:id` — one job, one primary action**

`fieldJobLoader` fetches the ticket and its dispatch record. The layout follows the sketch in spec §8.2. `fieldJobAction` handles `_intent` values `accept`, `decline`, `en_route`, `on_site`, `add_note` and `log_time`; the two travel intents call `currentPosition()` first and post its result as the JSON body. Derive the single primary button from `assignment_status` and `dispatch.state` in one `switch`, so an unexpected state renders no action rather than the wrong one. Disable the button while `fetcher.state !== 'idle'`. When the loader shows `source: 'unavailable'` or `distance_verified === false`, show a plain line saying the location was not recorded — the technician should learn that at the time, not weeks later in a mileage query.

- [ ] **Step 4: Register the routes and nav**

Add both routes to `App.jsx`. In `Sidebar.jsx` add a `My Jobs` entry pointing at `/field`, rendered when the user's role is in `CAN_FIELD_WORK`.

- [ ] **Step 5: Verify on a phone-sized viewport**

With both servers running, log in as a technician, open `/field` at a 390×844 viewport in devtools.
Expected: the assigned job appears; `Accept` then `Going on site` prompts for location once and the page then shows `I'm on site`; after pressing it the travel kilometres appear. Denying the location permission still advances the state and shows the not-recorded line.

- [ ] **Step 6: Lint and commit**

```bash
cd frontend && npm run check
git add src/utils/geo.js src/pages/FieldJobsPage.jsx src/pages/FieldJobPage.jsx src/App.jsx src/components/layout/Sidebar.jsx
git commit -m "feat: add technician field view with geolocation stamps"
```

---

## Task 9: Site-visit flag and dispatch panel on the ticket page

**Files:**
- Modify: `frontend/src/pages/TicketDetailPage.jsx`, `frontend/src/pages/NewTicketPage.jsx`

**Interfaces:**
- Consumes: `PATCH /api/tickets/:id` with `requires_onsite`; `GET /api/tickets/:id/dispatch` (Task 5).
- Produces: nothing other tasks depend on.

- [ ] **Step 1: Allow `requires_onsite` through the ticket PATCH**

In `backend/src/controllers/ticketController.js`, add `'requires_onsite'` to the `ALLOWED` field list in `updateTicket` for the staff roles that may already set `assigned_to_user_id`. Without this the toggle silently does nothing.

- [ ] **Step 2: Add the toggle and the panel**

In `ticketDetailLoader`, fetch `/api/tickets/:id/dispatch` alongside the existing three, treating `404` as `null`. Add a "Requires a site visit" checkbox for staff that submits through the existing `_intent` action pattern, and, when a dispatch record exists, a read-only panel showing state, technician, the en-route and on-site times, travel kilometres, the inter-job distance, and an "estimate" note when `distance_verified` is false.

- [ ] **Step 3: Add the checkbox to the new-ticket form**

One `requires_onsite` checkbox in `NewTicketPage.jsx`, included in the POST body.

- [ ] **Step 4: Verify the round trip**

Open a ticket as an admin, tick "Requires a site visit", then open `/dispatch`.
Expected: the ticket now appears in the dispatch queue. After a technician completes a visit, the ticket page shows the travel figures.

- [ ] **Step 5: Lint, test and commit**

```bash
cd backend && npm run check && npm test
cd ../frontend && npm run check
git add -A
git commit -m "feat: surface site-visit flag and dispatch details on the ticket page"
```

---

## Done when

- `cd backend && npm test` passes, including the four existing suites.
- A dispatcher can flag a ticket as needing a site visit, see every technician's availability, and assign one.
- The technician sees the job on a phone, accepts it, presses *Going on site* and *I'm on site*, and the record shows two stamps, a travel distance, and the distance from their previous job.
- Refusing the location permission still lets the technician work, and the record says the position was not captured.
- Every Review Focus case in Task 6 Step 6 behaves as that step states.
