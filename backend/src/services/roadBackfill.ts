// Upgrades haversine mileage on finished visits to road distance, off the request path (spec §5).
import type { Pool, PoolClient } from 'pg';
import defaultPool from '../db/pool.ts';
import type { DispatchRow, StampRow } from '../types.ts';
import type { FetchLike } from './roadDistance.ts';
import { roadDistanceKm } from './distance.ts';
import { ROAD_DISTANCE_MAX_ATTEMPTS } from '../config/constants.ts';

type Leg = 'travel' | 'chain';
interface LegColumns {
  km: 'travel_km' | 'chain_km';
  method: 'travel_method' | 'chain_method';
  straight: 'straight_km' | 'chain_straight_km';
  routeMinutes?: 'travel_route_minutes';
}
type LegValues = Pick<DispatchRow, LegColumns['km'] | LegColumns['method'] | LegColumns['straight']>;

const LEGS: Record<Leg, LegColumns> = {
  travel: {
    km: 'travel_km',
    method: 'travel_method',
    straight: 'straight_km',
    routeMinutes: 'travel_route_minutes',
  },
  chain: { km: 'chain_km', method: 'chain_method', straight: 'chain_straight_km' },
};

// This is the only mileage writer that takes no row lock, and its `_method = 'haversine'` guard is
// RESTORED by a legal cancel-and-re-dispatch. Such a re-dispatch also replaces the endpoints and the
// baseline the pass judged the row against, so every write is additionally conditioned on the row
// still being the visit that was queued — in the UPDATE itself, which is atomic, rather than by a
// re-read (a bare SELECT ... FOR UPDATE outside a transaction holds nothing). A row that moved on is
// left untouched, uncounted, for the next tick to re-read.
const SNAPSHOT_COLS = ['prev_ticket_id', 'technician_user_id', 'straight_km', 'chain_straight_km'] as const;
const snapshotGuard = (firstParam: number) =>
  SNAPSHOT_COLS.map((c, i) => `AND ${c} IS NOT DISTINCT FROM $${firstParam + i}`).join('\n  ');
const snapshotOf = (row: DispatchRow) => SNAPSHOT_COLS.map((c) => row[c]);

// Which legs of a queue row still need upgrading. Each leg is judged on its own label, so a row
// with one leg already upgraded is still picked up for the other.
function pendingLegs(
  row: Omit<LegValues, LegColumns['straight']> & Pick<DispatchRow, 'road_distance_attempts'>,
  max = ROAD_DISTANCE_MAX_ATTEMPTS
): Leg[] {
  if (Number(row.road_distance_attempts) >= max) return [];
  return (Object.keys(LEGS) as Leg[]).filter(
    (l) => row[LEGS[l].method] === 'haversine' && row[LEGS[l].km] != null
  );
}

// A road is never shorter than the straight line: shorter means transposed coordinates or a wrong snap.
// Rows from before chain_straight_km existed fall back to the stored km: safe because only legs still
// labelled 'haversine' are queued, and km and method are always written (and reset) together.
function acceptRoadKm(km: number | null, row: Partial<LegValues>, leg: Leg) {
  const baseline = Number(row[LEGS[leg].straight] ?? row[LEGS[leg].km]);
  return km !== null && Number.isFinite(km) && Number.isFinite(baseline) && km >= baseline;
}

// shortcut: queue SQL is a single statement, 50 rows per tick; raise LIMIT if a backlog ever outlives a day.
const QUEUE_SQL = `SELECT * FROM ticket_dispatch
  WHERE ((travel_km IS NOT NULL AND travel_method = 'haversine')
      OR (chain_km IS NOT NULL AND chain_method = 'haversine'))
    AND road_distance_attempts < $1
    AND state IN ('on_site','work_complete','closed')
  ORDER BY on_site_at DESC LIMIT 50`;

const num = (s: StampRow | undefined) => (s ? { ...s, lat: Number(s.lat), lng: Number(s.lng) } : null);

async function legEndpoints(client: PoolClient, row: DispatchRow, leg: Leg) {
  const { rows } = await client.query<StampRow>(
    `SELECT ticket_id, user_id, kind, lat, lng, captured_at FROM dispatch_stamps
     WHERE ticket_id = ANY($1) AND kind IN ('depart','arrive','close')
     ORDER BY captured_at, id`,
    [[row.ticket_id, row.prev_ticket_id].filter((x) => x != null)]
  );
  const mine = (kind: string) => rows.find((r) => r.ticket_id === row.ticket_id && r.kind === kind);
  if (leg === 'travel') return [num(mine('depart')), num(mine('arrive'))];
  const depart = mine('depart');
  if (!depart) return [null, null];
  const before = new Date(depart.captured_at).getTime();
  const prev = rows
    // Same technician as Phase 1's pickPreviousStamp: another tech's close is not where this one was.
    .filter(
      (r) =>
        r.ticket_id === row.prev_ticket_id &&
        r.kind !== 'depart' &&
        Number(r.user_id) === Number(row.technician_user_id)
    )
    .filter((r) => new Date(r.captured_at).getTime() < before)
    .sort((a, b) => new Date(b.captured_at).getTime() - new Date(a.captured_at).getTime())[0];
  return [num(prev), num(depart)];
}

// An attempt is only ever counted against the row the pass actually judged (see SNAPSHOT_COLS).
async function bumpAttempt(client: PoolClient, row: DispatchRow) {
  await client.query(
    `UPDATE ticket_dispatch SET road_distance_attempts = road_distance_attempts + 1,
       road_distance_tried_at = NOW() WHERE id = $1
  ${snapshotGuard(2)}`,
    [row.id, ...snapshotOf(row)]
  );
}

// Returns 'unreachable' when the engine gave no answer: the caller stops the pass and counts nothing.
async function upgradeRow(client: PoolClient, row: DispatchRow, fetchImpl?: FetchLike) {
  let failed = false;
  const legs = pendingLegs(row);
  // Belt and braces: a row the queue selected but that has nothing to do must still drain.
  if (legs.length === 0) failed = true;
  for (const leg of legs) {
    const [from, to] = await legEndpoints(client, row, leg);
    // `client` is what lets roadDistanceKm reach the cache and engine; without it this is a silent no-op.
    const road = from && to ? await roadDistanceKm(from, to, { client, fetchImpl }) : null;
    if (road?.unreachable) return 'unreachable';
    if (!road || road.method === 'haversine' || !acceptRoadKm(road.km, row, leg)) {
      failed = true;
      continue;
    }
    const c = LEGS[leg];
    const params: unknown[] = [road.km, road.method, row.id, ...snapshotOf(row)];
    let set = `${c.km} = $1, ${c.method} = $2`;
    // The engine's ESTIMATE of the drive, beside the measured travel_minutes (spec §5).
    if (c.routeMinutes && road.minutes != null) {
      params.push(road.minutes);
      set += `, ${c.routeMinutes} = $${params.length}`;
    }
    const { rowCount } = await client.query(
      `UPDATE ticket_dispatch SET ${set} WHERE id = $3 AND ${c.method} = 'haversine'
  ${snapshotGuard(4)}`,
      params
    );
    // The row is no longer the visit this pass measured: leave it entirely alone, including its
    // attempt counter, or a re-dispatch mid-pass would strand the leg at 'haversine' after three.
    if (rowCount === 0) return 'stale';
  }
  if (failed) await bumpAttempt(client, row);
}

let running = false;

async function backfillRoadDistances({
  pool = defaultPool,
  fetchImpl,
}: { pool?: Pick<Pool, 'connect'>; fetchImpl?: FetchLike } = {}) {
  if (!process.env.VALHALLA_URL || running) return 0;
  // node-cron does not skip a tick while the previous one runs; a slow engine must not stack passes.
  running = true;
  try {
    return await runPass(pool, fetchImpl);
  } finally {
    running = false;
  }
}

async function runPass(pool: Pick<Pool, 'connect'>, fetchImpl?: FetchLike) {
  // Own client, no transaction: roadDistanceKm can throw, and one bad row must not poison the batch.
  const client = await pool.connect();
  let done = 0;
  try {
    const { rows } = await client.query<DispatchRow>(QUEUE_SQL, [ROAD_DISTANCE_MAX_ATTEMPTS]);
    for (const row of rows) {
      try {
        const outcome = await upgradeRow(client, row, fetchImpl);
        if (outcome === 'unreachable') break;
        if (outcome !== 'stale') done++;
      } catch (err) {
        console.error(`[RoadBackfill] ticket #${row.ticket_id}:`, (err as Error).message);
        await bumpAttempt(client, row).catch(() => {});
      }
    }
  } finally {
    client.release();
  }
  return done;
}

export { backfillRoadDistances, pendingLegs, acceptRoadKm };
