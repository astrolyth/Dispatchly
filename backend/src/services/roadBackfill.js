// Upgrades haversine mileage on finished visits to road distance, off the request path (spec §5).
const { roadDistanceKm } = require('./distance');
const { ROAD_DISTANCE_MAX_ATTEMPTS } = require('../config/constants');

const LEGS = {
  travel: { km: 'travel_km', method: 'travel_method', straight: 'straight_km' },
  chain: { km: 'chain_km', method: 'chain_method', straight: 'chain_straight_km' },
};

// Which legs of a queue row still need upgrading. Each leg is judged on its own label, so a row
// with one leg already upgraded is still picked up for the other.
function pendingLegs(row, max = ROAD_DISTANCE_MAX_ATTEMPTS) {
  if (Number(row.road_distance_attempts) >= max) return [];
  return Object.keys(LEGS).filter(
    (l) => row[LEGS[l].method] === 'haversine' && row[LEGS[l].km] != null
  );
}

// A road is never shorter than the straight line: shorter means transposed coordinates or a wrong snap.
// Rows from before chain_straight_km existed fall back to the stored km: safe because only legs still
// labelled 'haversine' are queued, and km and method are always written (and reset) together.
function acceptRoadKm(km, row, leg) {
  const baseline = Number(row[LEGS[leg].straight] ?? row[LEGS[leg].km]);
  return Number.isFinite(km) && Number.isFinite(baseline) && km >= baseline;
}

// shortcut: queue SQL is a single statement, 50 rows per tick; raise LIMIT if a backlog ever outlives a day.
const QUEUE_SQL = `SELECT * FROM ticket_dispatch
  WHERE ((travel_km IS NOT NULL AND travel_method = 'haversine')
      OR (chain_km IS NOT NULL AND chain_method = 'haversine'))
    AND road_distance_attempts < $1
    AND state IN ('on_site','work_complete','closed')
  ORDER BY on_site_at DESC LIMIT 50`;

const num = (s) => (s ? { ...s, lat: Number(s.lat), lng: Number(s.lng) } : null);

async function legEndpoints(client, row, leg) {
  const { rows } = await client.query(
    `SELECT ticket_id, user_id, kind, lat, lng, captured_at FROM dispatch_stamps
     WHERE ticket_id = ANY($1) AND kind IN ('depart','arrive','close')
     ORDER BY captured_at, id`,
    [[row.ticket_id, row.prev_ticket_id].filter((x) => x != null)]
  );
  const mine = (kind) => rows.find((r) => r.ticket_id === row.ticket_id && r.kind === kind);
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
    .sort((a, b) => new Date(b.captured_at) - new Date(a.captured_at))[0];
  return [num(prev), num(depart)];
}

// Returns 'unreachable' when the engine gave no answer: the caller stops the pass and counts nothing.
async function upgradeRow(client, row, fetchImpl) {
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
    await client.query(
      `UPDATE ticket_dispatch SET ${c.km} = $1, ${c.method} = $2 WHERE id = $3 AND ${c.method} = 'haversine'`,
      [road.km, road.method, row.id]
    );
  }
  if (failed) {
    await client.query(
      `UPDATE ticket_dispatch SET road_distance_attempts = road_distance_attempts + 1,
         road_distance_tried_at = NOW() WHERE id = $1`,
      [row.id]
    );
  }
}

let running = false;

async function backfillRoadDistances({ pool = require('../db/pool'), fetchImpl } = {}) {
  if (!process.env.VALHALLA_URL || running) return 0;
  // node-cron does not skip a tick while the previous one runs; a slow engine must not stack passes.
  running = true;
  try {
    return await runPass(pool, fetchImpl);
  } finally {
    running = false;
  }
}

async function runPass(pool, fetchImpl) {
  // Own client, no transaction: roadDistanceKm can throw, and one bad row must not poison the batch.
  const client = await pool.connect();
  let done = 0;
  try {
    const { rows } = await client.query(QUEUE_SQL, [ROAD_DISTANCE_MAX_ATTEMPTS]);
    for (const row of rows) {
      try {
        if ((await upgradeRow(client, row, fetchImpl)) === 'unreachable') break;
        done++;
      } catch (err) {
        console.error(`[RoadBackfill] ticket #${row.ticket_id}:`, err.message);
        await client
          .query(
            `UPDATE ticket_dispatch SET road_distance_attempts = road_distance_attempts + 1,
               road_distance_tried_at = NOW() WHERE id = $1`,
            [row.id]
          )
          .catch(() => {});
      }
    }
  } finally {
    client.release();
  }
  return done;
}

module.exports = { backfillRoadDistances, pendingLegs, acceptRoadKm };
