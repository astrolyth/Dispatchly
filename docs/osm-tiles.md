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

- [x] (a) A known city pair's kilometres match a map, and the reply's `units` field says kilometers.
      **Verified 2026-11-30 against PEI tiles:** Charlottetown to Summerside = 61.343 km, time 3083 s
      (~60 km by map, so the units are right).
- [x] (b) `time` is in **seconds**, not minutes (the client divides by 60). **Verified 2026-11-30 against PEI tiles** (3083 s for 61.343 km).
- [x] (c) The field names are `lon` (not `lng`) in the request and `sources_to_targets` in the reply. **Verified 2026-11-30 against PEI tiles.**
- [x] (d) The shape of an **unreachable** route. **Not** a null distance: the engine answers
      **HTTP 400 with an `error_code`**: 154 ("Path distance exceeds the max distance limit: 400000 meters")
      for a target outside the built tiles, 171 ("No suitable edges near location") for a target
      with no road nearby. The client treats a 4xx as "no route for this pair": it **consumes an
      attempt** and the pass moves on, so the row retires at the ceiling instead of stalling the
      queue. Only a refused connection, a timeout or a 5xx stops the pass without counting.
- [x] (e) The engine accepts a **POST body** on `/sources_to_targets`. **Verified 2026-11-30 against PEI tiles.**

The image name and its `use_tiles_ignore_pbf` / `force_rebuild` variables were **confirmed working**
on this run (2026-11-30).

Example probe (Toronto to Ottawa, roughly 400 km by road; check against a map):

    curl -s localhost:8002/sources_to_targets -H 'content-type: application/json' -d \
      '{"sources":[{"lat":43.6532,"lon":-79.3832}],"targets":[{"lat":45.4215,"lon":-75.6972}],"costing":"auto","units":"kilometers"}'

## Measured requirements

**These are one machine's numbers (a tiny extract on an Apple M4); published figures disagree (spec 8).
Re-measure for your own extract and hardware.**

| Measure | Value |
|---|---|
| Hardware | Apple M4, 10 cores, 16 GB RAM (Docker VM limit 7.75 GiB) |
| Extract built | Prince Edward Island, `prince-edward-island-latest.osm.pbf`, 11 MB, downloaded 2026-11-30 |
| Peak RSS during build | 243 MiB |
| Wall-clock build time | ~2 s from `up -d` to the service answering `/status` (PEI is tiny; a province will be far longer) |
| Tile directory size on disk | 32 MB total for `valhalla_data/`: 11 MB extract + 11 MB `valhalla_tiles.tar` + loose tiles |
| Steady-state RSS when serving | ~259 MiB |
| Docker image | 903 MB (`ghcr.io/gis-ops/docker-valhalla/valhalla:latest`) |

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

The compose file mounts `./valhalla_data` into the container (`/custom_files`). Create it first
(`mkdir -p valhalla_data`; this step was missing from the runbook), then put the `.pbf` in
that directory, then, to **build** the first time, temporarily remove `use_tiles_ignore_pbf` from
the compose environment (or set it `False`) and:

    docker compose -f docker-compose.valhalla.yml up -d
    docker compose -f docker-compose.valhalla.yml logs -f      # wait for tiles to build and the service to listen

Record the table above (e.g. `docker stats`, `du -sh valhalla_data`). Then restore
`use_tiles_ignore_pbf=True` so restarts serve the existing tiles. The image's variable names
were confirmed on the 2026-11-30 run.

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
