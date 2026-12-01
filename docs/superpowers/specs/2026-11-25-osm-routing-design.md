# Open-Source Road Distance for Dispatchly — Design

**Date:** 2026-11-25
**Status:** Draft for review. Implements Phase 3 of `2026-11-25-technician-dispatch-design.md`.
**Constraint from the product owner:** fully open source, OpenStreetMap data, **no commercial routing API** and no API key of any kind.

---

## 1. Size the problem before choosing the tool

Every comparison of open-source routing engines on the web is written for a different problem than this one: serving thousands of routes per second to end users. Dispatchly's actual load:

| | Value |
|---|---|
| Route queries per completed job | **2** (travel leg, inter-job leg) |
| Jobs per technician per day | ~4–6 |
| Technicians | tens, not thousands |
| **Road-distance queries per day** | **order 100** |
| Latency a technician would notice | none — the number is computed server-side after they press a button, and the UI never waits on it |
| Consequence of the engine being down | **none, by design** — spec §5.3 already stores a haversine figure and labels it |

Two things follow, and they invert the usual engine ranking:

1. **Query speed is irrelevant.** An engine answering in 300 ms and one answering in 3 ms are indistinguishable at 100 queries a day. Benchmarks measuring queries per second are measuring something Dispatchly will never buy.
2. **Footprint and build cost are everything.** What matters is whether this runs on hardware the business already owns, and whether a monthly data refresh is a background chore or an afternoon.

This is the whole basis of the recommendation below. Optimise for the smallest thing that is correct, not the fastest thing that is impressive.

---

## 2. The data: build provinces, not a country

Geofabrik publishes per-province Canada extracts. Current sizes from its Canada page:

| Extract | `.osm.pbf` |
|---|---|
| Prince Edward Island | 10.3 MB |
| Ontario | 866 MB |
| Quebec | 1.1 GB |
| **Canada (whole)** | **~5 GB** |

A technician drives to a site. Sites are in the provinces where the business has customers. **There is no requirement to route between Victoria and St. John's**, and building a graph that can is paying a continental cost for a metropolitan problem.

**Decision: build tiles per province, for the provinces Dispatchly operates in, and add provinces as the business expands.** Start with one. For a single-province shop this turns the whole exercise from a server-sizing problem into a laptop-sized one.

This is also the single biggest reason to prefer Valhalla (§3): its tiles are regional artifacts that compose, so adding Alberta later means building Alberta and dropping the tiles in, not rebuilding everything.

Cross-province trips still work when both provinces are built, because adjacent tile sets join at their borders. A trip into a province that has not been built returns no route, and the haversine fallback covers it — correctly labelled, which is the whole point of `distance_method`.

---

## 3. Engine choice: Valhalla

Three self-hostable, OSM-based, key-free candidates. I read the available comparisons; the published memory figures disagree with each other by factors of three and none is from official documentation, so the numbers below are **directional only and §6 makes measuring them the first task.**

| | **Valhalla** (recommended) | **OSRM** | **pgRouting** |
|---|---|---|---|
| Graph model | Tiled, loaded on demand | Whole graph resident in RAM | Tables in your Postgres |
| Serve-time memory | Lowest of the three — tiles page in as needed | Highest; the graph must fit | Shares your DB's buffers |
| Build cost | Moderate; **per-region** | High; whole-extract reprocessing. One practitioner report: North America needed 64 GB RAM, and 32 GB failed during contraction | A long import; the road network becomes tens of GB of tables |
| Adding a province later | Build that province's tiles, drop them in | Reprocess | Re-import |
| Monthly data refresh | Per-region | Whole extract | Whole import |
| Query speed | Slower | Fastest | Slowest by far — seconds per route on a province graph without contraction work |
| Distance matrix | Built in (`/sources_to_targets`) | Yes (CH mode is better for very large matrices) | Hand-rolled |
| Effect on Dispatchly's DB | none | none | **grows the database, its backups, and its restore time** |

**Recommendation: Valhalla**, because every column where OSRM wins is a column Dispatchly does not care about, and every column where Valhalla wins is one it does. Its tiled graph is what makes per-province builds and incremental refresh natural rather than a workaround.

**Against OSRM:** it is the better engine for the problem it is famous for. Its resident-graph model means the build is the binding constraint, and a Canada-wide build is plausibly out of reach on a small machine. Note for the record that OSRM's own README now recommends its MLD pipeline over CH by default, with CH reserved for very large distance matrices — so even choosing OSRM, the fast-but-hungry CH mode is not the default.

**Against pgRouting:** this is the "do it all in the database" option, and it is the one to avoid. Putting the road network in the same Postgres that holds your tickets means every backup, every restore, and every failover carries Canada's roads. Routing queries are also the slowest of the three. The only argument for it is having one fewer service to run, and §5 removes that argument by making the routing service optional.

---

## 4. Caching: the optimisation that matters most

Technicians visit the same places. An office tower, a branch, a depot — each generates dozens of visits over a year, from a small set of origins. The same coordinate pair recurs constantly.

**Decision: cache every road distance, keyed on the rounded coordinate pair.**

```sql
CREATE TABLE road_distance_cache (
  id          BIGSERIAL PRIMARY KEY,
  from_lat    NUMERIC(8,4) NOT NULL,   -- 4 dp ≈ 11 m — finer is pointless for a road distance
  from_lng    NUMERIC(9,4) NOT NULL,
  to_lat      NUMERIC(8,4) NOT NULL,
  to_lng      NUMERIC(9,4) NOT NULL,
  km          NUMERIC(8,2) NOT NULL,
  minutes     INTEGER,
  engine      TEXT NOT NULL,            -- 'valhalla'
  data_vintage DATE,                    -- the extract date the answer came from
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (from_lat, from_lng, to_lat, to_lng)
);
```

Rounding to four decimal places (~11 m) is what makes the cache hit. Raw GPS never repeats exactly; an 11 m grid repeats constantly. Road distance over an 11 m ambiguity is noise.

Consequences:
- After a few weeks of operation most legs are answered from Postgres and the routing engine is not consulted at all.
- The engine's speed becomes even less relevant than §1 established.
- `data_vintage` means a stale answer is identifiable. Entries are not expired on a timer — a road distance from last month is still a fair road distance — but a `DELETE FROM road_distance_cache WHERE data_vintage < '<new extract date>'` after a major refresh is available if ever wanted.

---

## 5. The engine is optional, and that is the architecture

Spec §5.3 already requires that a transition never fails because routing is down. Taken seriously, that is worth more than a routing engine that is always up.

**Decision: road distance is an enrichment, applied after the fact, never on the request path.**

1. On `on_site` / `en_route`, Phase 1's behaviour is unchanged: compute haversine, store it, set `distance_method = 'haversine'`. The technician's request never touches the routing engine and never waits.
2. A backfill pass upgrades those rows. `ticket_dispatch` is its own queue — no new table, no broker:
   ```sql
   SELECT * FROM ticket_dispatch
   WHERE distance_method = 'haversine'
     AND road_distance_attempts < 3
     AND state IN ('on_site','work_complete','closed')
   ORDER BY on_site_at DESC LIMIT 50;
   ```
   Two new columns on `ticket_dispatch`: `road_distance_attempts INTEGER NOT NULL DEFAULT 0` and `road_distance_tried_at TIMESTAMPTZ`.
3. The pass runs as one more tick inside the existing `services/slaMonitor.js` interval. No new scheduler, no new process.
4. On success, overwrite `travel_km` / `chain_km`, set `distance_method = 'valhalla'`, and write the cache row. On failure, increment the attempt counter. After three attempts the haversine figure stands and is correctly labelled.

What this buys:
- The routing container can be **down, restarting, or mid-rebuild** during business hours with zero user-visible effect.
- It can run on a machine that is not always on. A workshop Mac Mini that sleeps is a viable host.
- A monthly tile rebuild needs no maintenance window.
- The mileage figure converges to the accurate one within minutes of the engine being reachable, and says which it is in the meantime.

The simpler alternative — call the engine synchronously and fall back — is one less moving part, and is a reasonable choice if they would rather not have a backfill pass. The cost is that a transient outage permanently writes a straight-line figure into what may become a billing record. The backfill is ~40 lines and removes that; I recommend it.

---

## 6. Phasing

**Phase 3a — Measure, do not trust the blogs** *(half a day, no application code)*
Download the one province extract that matters. Build Valhalla tiles in Docker. Record peak RSS, wall-clock build time, and tile directory size on the actual target hardware. Query `/sources_to_targets` for two known city pairs and sanity-check the kilometres against a map.
*Gate: if the build does not fit the target machine, that is known before any code is written, and the fallback is a smaller extract (a metro-level cut with `osmium extract`) rather than a different architecture.*

**Phase 3b — The cache and the seam** *(application code, no engine dependency)*
Migration for `road_distance_cache` and the two `ticket_dispatch` columns.

> **The same migration MUST widen an existing CHECK constraint.** Phase 1 shipped
> `ticket_dispatch.distance_method TEXT CHECK (distance_method IN ('osrm','pgrouting','haversine'))`,
> written before this document chose Valhalla. Writing `'valhalla'` into that column fails on the
> constraint. Phase 3b's migration therefore runs
> `ALTER TABLE ticket_dispatch DROP CONSTRAINT ticket_dispatch_distance_method_check`, then adds it
> back including `'valhalla'`. Confirm the generated constraint name with
> `\d ticket_dispatch` before writing the migration rather than trusting the default naming.

> **The same migration MUST also split that column in two.** Phase 1 stores a single
> `distance_method` for the whole row, but the row holds *two* independently measured legs:
> `travel_km` (depart→arrive) and `chain_km` (previous job→depart). In Phase 1 both are haversine so
> one label is honest. As soon as one leg is upgraded the single column lies about the other — the
> `on_site` handler writes the travel leg's method and overwrites whatever `en_route` recorded for
> the chain leg, so a row would read `'valhalla'` while its `chain_km` was still a straight line.
> Phase 3b therefore replaces `distance_method` with `travel_method` and `chain_method`, backfilling
> both from the old column, and the backfill queue in §5 selects on
> `travel_method = 'haversine' OR chain_method = 'haversine'` so a row with one upgraded leg is still
> picked up for the other. `distance_verified` stays a single row-level latch — it means "some leg of
> this record is unverified", which is the right granularity for a reviewer filtering a mileage report. Extend Phase 1's `services/distance.js`: `roadDistanceKm` consults the cache, then the engine at `VALHALLA_URL`, then falls back to haversine, returning `{ km, minutes, method }`. Pure-function tests for the rounding, the cache key, and the fallback ordering with the engine stubbed — no engine needed to test this, and none in CI.

> **Two more things Phase 1 left for Phase 3b, found by the Phase 1 final review:**
>
> **`travel_minutes` must not be overwritten.** Phase 1 stores it as the wall-clock elapsed time
> between the depart and arrive stamps — a *measurement*. If the backfill writes the routing
> engine's `minutes` into the same column it silently replaces a measured elapsed time with an
> estimated drive time, and the two answer different questions ("how long was this technician
> out?" versus "how long should the drive take?"). Add a separate `travel_route_minutes` column
> and leave `travel_minutes` alone. Keeping both also makes the difference visible, which is the
> interesting number: elapsed far above routed means traffic, a detour, or time not accounted for.
>
> **The chain leg has no straight-line baseline.** Phase 1 stores `straight_km` only for the
> travel leg, so the sanity check below ("a road route shorter than the straight line is
> impossible — reject the response") has nothing to compare `chain_km` against. Add
> `chain_straight_km` in the same migration and have Phase 1's `en_route` path populate it, or
> accept that the chain leg's upgrade goes unchecked. Note that recomputing it from the stamps
> later is not reliable: the revive path deletes a ticket's stamps, so a `chain_km` whose
> `prev_ticket_id` points at a re-dispatched ticket can no longer be re-derived from source data.

**Phase 3c — The backfill pass**
The queue query and the upgrade write, as one tick in `slaMonitor`. Tests for the attempt-counter ceiling and for the case where the engine returns a route that is *shorter* than the straight line (impossible on real roads — treat as a bad response and do not store it; it means the coordinates were transposed or snapped to the wrong continent).

**Phase 3d — Operations**
A `docs/osm-tiles.md` runbook: which extracts are built, the build command, how to refresh monthly, and how to add a province. A `docker-compose.yml` service for Valhalla with the tile directory mounted as a volume so a rebuild swaps a directory rather than rebuilding an image.

---

## 7. Adjacent open-source pieces, and whether to take them

| Want | Open-source answer | Verdict |
|---|---|---|
| Road distance | **Valhalla** | Recommended, §3 |
| A map on the dispatch board | **MapLibre GL JS** + self-hosted vector tiles (OpenMapTiles / Martin / tileserver-gl) | Only when a map is actually wanted. MapLibre needs no key. Public OSM raster tiles are *not* a production answer — their usage policy does not cover an app, and relying on them is borrowing someone's server. |
| Geocode `tickets.location` text to real coordinates, to verify a technician reached the right address | **Nominatim** | Defer. It is a much heavier self-host than Valhalla: its own PostgreSQL **with PostGIS** plus a long import. Worth it only when the arrival-verification feature is wanted — and note it does not reintroduce PostGIS into Dispatchly's database, only into Nominatim's own. |
| Snap a GPS trail to roads | Valhalla `/trace_route` | Not needed. Dispatchly stores two points per job, not a trail (spec §12). |
| Multi-stop day optimisation | Valhalla `/optimized_route` | Already deferred in spec §12. Choosing Valhalla now means it is an endpoint call later rather than a second engine. |

---

## 8. Risks

1. **The published memory figures are unreliable.** Every number in §3's build-cost column comes from blog posts that contradict each other. Phase 3a exists specifically so the decision rests on a measurement from the target machine, not on this document.
2. **Tile disk use is a multiple of the extract**, per Valhalla's own packaging notes — budget several times the PBF size, and check free space before a build rather than during one.
3. **A refresh needs free space for both tile sets** if the old one is to stay servable while the new one builds. Build to a new directory and swap.
4. **Road distance will exceed the stored haversine figure**, typically by 20–30%. Any mileage report that already went out with straight-line numbers will appear to change when those rows are upgraded. If figures have been shared externally, freeze the upgrade for already-reported periods — this is exactly why Phase 1 stores `distance_method` per row.
