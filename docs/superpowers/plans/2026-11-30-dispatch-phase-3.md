# Technician Dispatch Phase 3 — Open-Source Road Distance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Phase 1's straight-line mileage with real road distances from a self-hosted, fully open-source OpenStreetMap routing engine — without the engine ever sitting on a technician's request path.

**Architecture:** `roadDistanceKm` is already the seam. Phase 3 gives it a cache and an engine behind it, splits the single `distance_method` column into one label per measured leg, and upgrades existing haversine figures through a background pass that runs as one more tick in the existing `slaMonitor`. The engine may be down, restarting or absent and nothing user-facing changes.

**Tech Stack:** Node 26, Express 5, PostgreSQL, `pg`, `node --test`, Valhalla via Docker (no new npm dependencies).

**Spec:** `docs/superpowers/specs/2026-11-25-osm-routing-design.md` (§4 cache, §5 engine-optional architecture, §6 phasing)
**Prior phases, for conventions:** `docs/superpowers/plans/2026-11-25-dispatch-phase-1.md`, `docs/superpowers/plans/2026-11-26-dispatch-phase-2.md`

## Global Constraints

- **No new npm dependencies.** The engine is reached over HTTP with `fetch`, which is built into Node 26.
- **The engine is never on the request path.** A technician's transition always computes haversine and returns. Road distances arrive later, via the backfill. Nothing in this plan may add a network call to `transition` or `submitCloseout`.
- **The backend test suite must keep running with NO database and NO engine.** It is 49 tests now. Every new test is pure, with the engine stubbed.
- **No PostGIS.** `lat`/`lng` are plain `double precision`.
- Migrations are plain `exports.up(client)` / `exports.down(client)` using `client.query`, numbered `026_`, following `025_signature_unique.js`.
- `travel_km`, `chain_km`, `straight_km` and the new `chain_straight_km` are `NUMERIC` and the pg driver returns them as **strings**. Never do arithmetic without `Number()`.
- **Never run a whole-directory formatter** — `npx biome check --write` on only the files you touch. **Never `git add -A` or `git commit -a`; stage by name.** A previous phase lost half an hour to a stray repo-wide reformat.
- `backend/.env` may still have `DB_USER=postgres`, a role that does not exist on this machine. Override in the shell: `DB_USER=trtmacmini2 DB_PASSWORD= PORT=3101 node src/index.js`. **Never edit `.env`. Never run `npm run seed`** (it begins `DELETE FROM users`).
- Commit prefixes `feat:` / `fix:` / `test:` / `docs:`.

## Review Focus

Five failure modes the spec implies but no happy path exercises.

1. **A stored mileage figure changing after it was reported.** The backfill overwrites `travel_km` and `chain_km` on rows that may already have appeared on a mileage report. Spec §8.4 warns road distance runs 20–30% above straight-line, so figures *will* move. (Task 4)
2. **An engine answer shorter than the straight line.** Physically impossible on real roads; it means transposed coordinates or a snap to the wrong continent. It must be rejected, not stored. (Task 4)
3. **A cache key that collides or never hits.** Rounding to 4 decimal places (~11 m) is what makes the cache work at all; too fine and it never hits, too coarse and two genuinely different sites share an answer. (Task 2)
4. **A new per-visit column forgotten in the re-dispatch reset.** Phase 2's scrape test guards this — but it reads only migration 023's `CREATE TABLE`, so columns added by a later `ALTER` escape it entirely. Phase 3 adds four. (Task 1)
5. **The engine being unreachable, slow, or returning nonsense.** The fallback ordering must hold for a connection refused, a timeout, a 500, and a 200 with an unparseable body. (Task 2)

---

## Prerequisite — Phase 3a is a GATE, and it is currently BLOCKED

Spec §6 Phase 3a is a measurement, not code: build Valhalla tiles for one province and record peak RSS, wall-clock time and tile size on the target hardware.

**It cannot run on this machine today. `df -h /` reports 7.9 GB free.** A Geofabrik Ontario extract is 866 MB, Valhalla tiles need several times the compressed extract, and the Docker image adds more. The realistic need is 5–7 GB with no headroom left, and Quebec (1.1 GB) is worse.

**This is the gate working exactly as designed — it fired before anything was downloaded.** Three ways forward, for the product owner to choose:
- **Free disk** and build a full province.
- **Cut a metro extract** with `osmium extract` — a Toronto-area bounding box is roughly 100–200 MB and its tiles comfortably under 1 GB. Enough to prove the architecture and to serve a single-city operation.
- **Defer the engine.** Everything in Tasks 1–4 below is engine-agnostic and leaves the system correct on haversine, upgrading itself whenever an engine appears.

**Tasks 1–5 do not depend on this gate** and are safe to build now.

---

## File Structure

**Created:** `backend/migrations/026_road_distance.js`; `backend/src/services/roadDistance.js` (the engine client); `docs/osm-tiles.md` (the runbook); `docker-compose.valhalla.yml`.
**Modified:** `backend/src/services/distance.js` (cache + engine in `roadDistanceKm`); `backend/src/controllers/dispatchController.js` (write the new columns); `backend/src/services/slaMonitor.js` (the backfill tick); `backend/src/dispatch.test.js`; `backend/src/config/constants.js`.

---

## Task 1: Migration 026 — the cache, the method split, and the missing baselines

**Files:** Create `backend/migrations/026_road_distance.js`; modify `backend/src/dispatch.test.js`, `backend/src/config/constants.js`.

**Interfaces produced:** table `road_distance_cache`; on `ticket_dispatch` the columns `travel_method`, `chain_method`, `travel_route_minutes`, `chain_straight_km`, `road_distance_attempts`, `road_distance_tried_at`; `distance_method` dropped after backfill. From constants: `ROAD_DISTANCE_MAX_ATTEMPTS` (3), `CACHE_COORD_DP` (4), `ROUTE_ENGINE_TIMEOUT_MS` (5000).

- [ ] **Step 1: Write the migration**

`road_distance_cache` exactly as spec §4 gives it. Then on `ticket_dispatch`:
- add `travel_method TEXT`, `chain_method TEXT`, both with a CHECK allowing `'haversine'`, `'valhalla'`, `'osrm'`, `'pgrouting'`
- **backfill both from the existing `distance_method`** before dropping it — there are 4 rows today, 2 `haversine` and 2 `NULL`
- `ALTER TABLE ticket_dispatch DROP CONSTRAINT ticket_dispatch_distance_method_check` (**name confirmed against the live database**, not assumed), then `DROP COLUMN distance_method`
- add `travel_route_minutes INTEGER` — the engine's estimate, kept **separate from** the measured `travel_minutes`, which must not be touched
- add `chain_straight_km NUMERIC(8,2)` — the chain leg's straight-line baseline, which Phase 1 never stored
- add `road_distance_attempts INTEGER NOT NULL DEFAULT 0` and `road_distance_tried_at TIMESTAMPTZ`

`down` reverses all of it, recreating `distance_method` and its original CHECK and backfilling from `travel_method`.

- [ ] **Step 2: Apply and round-trip**

Run: `cd backend && DB_USER=trtmacmini2 DB_PASSWORD= npm run migrate up && DB_USER=trtmacmini2 DB_PASSWORD= npm run migrate:status`
Then `migrate:down` and `migrate up` again. Expected: all succeed; after `up` the 2 previously-`haversine` rows have `travel_method = 'haversine'`.

- [ ] **Step 3: Extend the reset-scrape test — this is the point of Review Focus 4**

Phase 2's test `every per-visit ticket_dispatch column is reset by the re-dispatch ON CONFLICT` scrapes **only** migration 023's `CREATE TABLE`. Phase 3 adds four per-visit columns by `ALTER`, which that scrape cannot see, so a forgotten reset would pass silently.

Extend the column scrape to also collect `ADD COLUMN <name>` from **every** migration file numbered above 023, then assert each is in `createDispatch`'s `ON CONFLICT DO UPDATE SET` list as before. Prove it bites: temporarily remove one new column from the reset list, run the suite, confirm the failure names that column, restore it, and paste both runs.

- [ ] **Step 4: Add the new columns to the reset list and to `cancelDispatch`**

`travel_method`, `chain_method`, `travel_route_minutes`, `chain_straight_km`, `road_distance_attempts` (to `0`) and `road_distance_tried_at` are all per-visit and must be cleared on re-dispatch and on cancel, exactly as their Phase 1 and 2 siblings are. The test from Step 3 should now pass without the temporary removal.

- [ ] **Step 5: Lint and commit** — `npx biome check --write` on the files you touched only; stage by name.

---

## Task 2: The cache and the engine behind the seam

**Files:** Create `backend/src/services/roadDistance.js`; modify `backend/src/services/distance.js`, `backend/src/dispatch.test.js`.

**Interfaces produced:**
- `roadDistance.js`: `cacheKey({lat,lng},{lat,lng})` → a 4-tuple rounded to `CACHE_COORD_DP`, **pure**; `queryEngine(from, to, { timeoutMs })` → `Promise<{ km, minutes } | null>`, returning `null` on any failure rather than throwing.
- `distance.js`: `roadDistanceKm(a, b, { client })` → `Promise<{ km, minutes, method }>` — cache, then engine, then haversine.

- [ ] **Step 1: Write the failing tests**

All pure, with the engine stubbed by injecting a fake fetch — **no network, no database**:
```js
test('cacheKey rounds to 4dp so repeat visits to one site hit the cache', () => { /* 43.653201 and 43.653249 collapse to the same key; 43.6532 and 43.6540 do not */ });
test('roadDistanceKm falls back to haversine when the engine is unreachable', () => { /* connection refused, timeout, 500, and a 200 with an unparseable body all yield method 'haversine' */ });
test('roadDistanceKm reports the engine method and minutes on success', () => { /* method 'valhalla', minutes passed through */ });
test('roadDistanceKm returns a null km when either point is missing', () => { /* unchanged Phase 1 behaviour */ });
```
Write them, run them, watch each fail for the right reason.

- [ ] **Step 2: Implement `queryEngine`**

`POST`/`GET` to `${VALHALLA_URL}/sources_to_targets` per spec §3, with an `AbortController` timeout of `ROUTE_ENGINE_TIMEOUT_MS`. Return `null` — never throw — for a refused connection, a timeout, a non-2xx, or a body that does not parse to a number. One line of comment on why `null` rather than an exception: callers must not need a try/catch to stay correct.

- [ ] **Step 3: Implement the cache-then-engine-then-haversine ordering in `roadDistanceKm`**

Look up `road_distance_cache` by the rounded key; on a hit return `{ km, minutes, method: engine }`. On a miss call `queryEngine`; on success write the cache row (`ON CONFLICT DO NOTHING` — a concurrent writer is not an error) and return. On `null` fall back to `haversineKm` with `method: 'haversine'`. **Keep the signature backward-compatible**: existing Phase 1 callers pass two arguments and must still get a haversine answer when no engine is configured.

- [ ] **Step 4: Run the tests, then verify the no-engine default**

With `VALHALLA_URL` unset the whole system must behave exactly as Phase 1 did. Run the full suite and confirm 49 + your new tests, 0 failing.

- [ ] **Step 5: Lint and commit.**

---

## Task 3: Populate the chain leg's straight-line baseline

**Files:** Modify `backend/src/controllers/dispatchController.js`, `backend/src/dispatch.test.js`.

Phase 1's `en_route` path computes `chain_km` but never stored a straight-line baseline for it, so Task 4's sanity check would have nothing to compare against. The spec notes this cannot be recovered later, because the revive path deletes stamps.

- [ ] **Step 1:** In the `en_route` branch, when `chain_km` is computed, also write `chain_straight_km` from `haversineKm(prev, mine)` — in Phase 1 the two are equal, which is the point: it is the baseline the upgrade is later checked against.
- [ ] **Step 2:** Verify live that a fresh en-route writes both, then **clean up any ticket you create (id > 5)** and say so.
- [ ] **Step 3:** Lint and commit.

---

## Task 4: The backfill pass

**Files:** Modify `backend/src/services/slaMonitor.js`, `backend/src/dispatch.test.js`.

**Interfaces produced:** `backfillRoadDistances()`, exported so it can be tested directly and called from the monitor tick.

- [ ] **Step 1: Write the failing tests** (pure — the queue selection logic and the sanity check must be testable without a database; extract whatever is needed into a pure helper)
```js
test('a route shorter than the straight line is rejected, not stored', () => { /* Review Focus 2: impossible on real roads — transposed coordinates or the wrong continent */ });
test('the attempt counter stops a row being retried forever', () => { /* at ROAD_DISTANCE_MAX_ATTEMPTS the row is left alone */ });
test('a leg already upgraded is not re-queued, but its sibling leg still is', () => { /* travel_method='valhalla' AND chain_method='haversine' must still be picked up */ });
```

- [ ] **Step 2: Implement the queue and the upgrade**

Select rows where `travel_method = 'haversine' OR chain_method = 'haversine'`, `road_distance_attempts < ROAD_DISTANCE_MAX_ATTEMPTS`, state in `('on_site','work_complete','closed')`, ordered by `on_site_at DESC`, limit 50 — exactly as spec §5 gives it. For each leg, call `roadDistanceKm`; **reject and do not store** any answer below the stored straight-line baseline; on success update that leg's km and method; on failure increment `road_distance_attempts` and set `road_distance_tried_at`.

- [ ] **Step 3: Wire it into the existing `slaMonitor` tick** — one more call in the interval that already runs, not a new scheduler. It must be a no-op when `VALHALLA_URL` is unset, so an unconfigured install does no work and logs nothing.

- [ ] **Step 4: Run the suite; confirm the no-engine default is still a complete no-op.**

- [ ] **Step 5: Lint and commit.**

---

## Task 5: Operations — the runbook and the compose file

**Files:** Create `docs/osm-tiles.md`, `docker-compose.valhalla.yml`.

- [ ] **Step 1: Write `docker-compose.valhalla.yml`** — a Valhalla service with the tile directory mounted as a **volume**, so a rebuild swaps a directory instead of rebuilding an image, and `VALHALLA_URL` pointing at it.

- [ ] **Step 2: Write `docs/osm-tiles.md`**, covering: which extracts are built; the exact `osmium extract` command for a metro bounding box (the cheap option given the disk constraint); the tile build command; **the disk and RAM actually required, left as blanks for whoever first runs it to fill in** — this plan must not invent numbers, since refusing to trust unmeasured figures is the whole reason Phase 3a exists; how to refresh monthly; how to add a region; and the note from spec §8.4 that upgrading legs will move already-reported mileage figures.

- [ ] **Step 3: Commit** with a `docs:` prefix.

---

## Done when

- `cd backend && npm test` passes, above 49, with no database and no engine running.
- With `VALHALLA_URL` unset the system behaves exactly as Phase 1 did — no network calls, no backfill work.
- The reset-scrape test sees `ALTER`-added columns and was proven to fail when one is removed from the reset list.
- A row whose engine answer is shorter than its straight-line baseline is left unchanged, with its attempt counter incremented.
