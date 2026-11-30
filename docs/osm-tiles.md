# Road-distance engine (Valhalla): runbook

Design: `docs/superpowers/specs/2026-11-25-osm-routing-design.md`. The engine is **optional**. With
`VALHALLA_URL` unset, Dispatchly makes no network calls and reports straight-line (haversine)
distances, correctly labelled. Nothing here is required for the system to be correct.

## READ FIRST

### 1. Current blocker (fact, not hypothetical)
As measured on 2026-11-30, `df -h /` on the dev machine reported **7.9 GB free** (re-check; this is a
dated reading, not a standing fact). An Ontario build needs roughly 5-7 GB (an unmeasured estimate, which is
what Phase 3a exists to replace) with no
headroom (866 MB extract, tiles several times that, plus the Docker image), so a full-province
build is **not currently possible here**. Ways forward, as the design records them:

1. **Free disk**, then build a full province.
2. **Cut a metro extract** with `osmium` (below). The practical option today.
3. **Defer the engine entirely.** The system stays correct on haversine and upgrades itself
   whenever an engine appears.

### 2. Business warning (spec 8.4): upgrading will change reported mileage
Road distance typically runs **20-30% above** straight-line (a rule-of-thumb estimate, not measured on
this data; measure it in Phase 3a). When the backfill upgrades a leg, the
mileage stored for that leg **changes**. If any mileage report has already been shared externally
(invoices, payroll, client statements), **do not set `VALHALLA_URL`** (there is no per-period freeze; leaving it
unset is the only way to keep the backfill off), or accept that re-run reports will not match what was sent. `travel_method` /
`chain_method` record which legs are still straight-line.

### 3. The client has never talked to a real engine
The request/response shape in `backend/src/services/roadDistance.js` was written from memory. Every
test stubs the engine, so CI cannot catch a mistake. **A units error would silently scale every
upgraded distance by 1.609 with a green test suite.** Before trusting any upgraded figure, with the
engine running, verify and tick:

- [ ] (a) A known city pair's kilometres match a map, and the reply's `units` field says kilometers.
- [ ] (b) `time` is in **seconds**, not minutes (the client divides by 60).
- [ ] (c) The field names are `lon` (not `lng`) in the request and `sources_to_targets` in the reply.
- [ ] (d) The shape of an **unreachable** route's cell (client expects a non-finite or missing
      `distance` and returns null; confirm that is what the engine sends, not e.g. `0`).
- [ ] (e) The engine accepts a **POST body** on `/sources_to_targets` (client POSTs JSON), or
      requires a `?json=` query string, in which case the client needs changing.

Example probe (Toronto to Ottawa, roughly 400 km by road; check against a map):

    curl -s localhost:8002/sources_to_targets -H 'content-type: application/json' -d \
      '{"sources":[{"lat":43.6532,"lon":-79.3832}],"targets":[{"lat":45.4215,"lon":-75.6972}],"costing":"auto","units":"kilometers"}'

## Measured requirements (TO BE FILLED IN)

**Not measured. Do not trust any figure from elsewhere; published numbers disagree (spec 8).**
The first operator to run the build must fill these in from their own run.

| Measure | Value |
|---|---|
| Hardware (CPU, RAM, disk) | ______ |
| Extract built | ______ |
| Peak RSS during build | ______ |
| Wall-clock build time | ______ |
| Tile directory size on disk | ______ |
| Steady-state RSS when serving | ______ |

## Extracts

From Geofabrik (https://download.geofabrik.de/north-america/canada.html), one per province. Sizes
**as read from that page on 2026-11-30**; they grow every month, so re-check before planning disk:

| Extract | `.osm.pbf` (2026-11-30) |
|---|---|
| Prince Edward Island | 10.3 MB |
| Ontario | 866 MB |
| Quebec | 1.1 GB |
| Canada (whole) | ~5 GB |

Build provinces where customers are, not the country. Adjacent built provinces join at borders; a
trip into an unbuilt province returns no route and falls back to haversine, labelled as such.

### Metro bounding box (cheap option)
Download a province, cut it, delete the original. Needs `osmium-tool`. Bounds are
`min_lon,min_lat,max_lon,max_lat`; the example is a rough Greater Toronto box, so adjust it to your service area.

    osmium extract --bbox -80.2,43.3,-78.8,44.2 --strategy complete_ways \
      ontario-latest.osm.pbf -o valhalla_data/metro.osm.pbf

Peak disk during the cut is still the full province download plus the output. If even that does not
fit, use PEI (10.3 MB) to run the verification checklist, or an external drive.

## Build and run

The compose file mounts `./valhalla_data` into the container (`/custom_files`). Put the `.pbf` in
that directory, then, to **build** the first time, temporarily remove `use_tiles_ignore_pbf` from
the compose environment (or set it `False`) and:

    docker compose -f docker-compose.valhalla.yml up -d
    docker compose -f docker-compose.valhalla.yml logs -f      # wait for tiles to build and the service to listen

Record the table above (e.g. `docker stats`, `du -sh valhalla_data`). Then restore
`use_tiles_ignore_pbf=True` so restarts serve the existing tiles. Verify the image's variable names
against its docs; they were not exercised when this was written.

Point the backend at it: `export VALHALLA_URL=http://localhost:8002` (or the host the backend can
reach) and restart the backend.

## Monthly refresh
1. Download the new extract (and re-cut the metro box if used) into a **new** directory.
2. Build tiles there as above.
3. `docker compose -f docker-compose.valhalla.yml down`, swap the directory into `valhalla_data`, `up -d`.
4. Re-run checklist item (a) on one known pair.
5. **Clear the cache of answers from the old extract**, or the new tiles will never be consulted for
   a pair already cached (the cache is checked before the engine, and nothing expires it):
   ```sql
   DELETE FROM road_distance_cache WHERE data_vintage < '2026-11-30'; -- the refresh date
   ```
   Already-upgraded legs are **not** re-measured: deleting cache rows only affects legs the backfill
   has yet to reach. `data_vintage` is the day the engine answered, not the extract's own date, so
   use the day you did the refresh.

## Adding a region
Add its `.pbf` to `valhalla_data`, rebuild the tiles so they cover both regions, restart. Rows that
previously returned no route are not retried once they hit the attempt ceiling
(`ROAD_DISTANCE_MAX_ATTEMPTS`); to make them eligible again run:
```sql
UPDATE ticket_dispatch SET road_distance_attempts = 0, road_distance_tried_at = NULL
WHERE road_distance_attempts >= 3
  AND (travel_method = 'haversine' OR chain_method = 'haversine');
```
An unreachable engine does not consume attempts; only an implausible answer, missing stamps or an
error does.

## Confirming the app picked it up
- Backend env has `VALHALLA_URL` set and the engine answers the probe above.
- Nothing user-facing changes. New visits are measured as before.
- The backfill (an SLA-monitor tick, 50 rows per tick) upgrades finished visits' `travel_method` /
  `chain_method` from `haversine` to `valhalla` gradually, so figures change over hours or days, not at once.
  A route shorter than its straight-line baseline is rejected and left unchanged with its attempt counter incremented.
- Spot-check an upgraded row against a map. If kilometres are 1.609x too large or small, stop: it is the units error in section 3.
- **The mileage report shows no method breakdown.** Its `verified_*` / `unverified_*` split is about
  GPS quality only, so a dispatcher reading it cannot tell which kilometres are still straight-line
  and which have been upgraded. To see that, query `travel_method` / `chain_method` directly:
  ```sql
  SELECT travel_method, chain_method, count(*) FROM ticket_dispatch
  WHERE state IN ('work_complete','closed') GROUP BY 1, 2;
  ```
