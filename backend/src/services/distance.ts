// roadDistanceKm is the seam where the routing engine (Valhalla) sits: cache, then engine, then haversine.
import type { PoolClient } from 'pg';
import type { StampRow } from '../types.ts';
import type { FetchLike, Point } from './roadDistance.ts';
import { cacheKey, queryEngine } from './roadDistance.ts';
import { DISPATCH_LOOKBACK_HOURS } from '../config/constants.ts';
const EARTH_RADIUS_KM = 6371.0088;
const rad = (d: number) => (d * Math.PI) / 180;
type MaybePoint = { lat: number | null; lng: number | null } | null | undefined;
const hasCoords = (p: MaybePoint): p is Point => p != null && p.lat != null && p.lng != null;

function haversineKm(a: Point, b: Point): number;
function haversineKm(a: MaybePoint, b: MaybePoint): number | null;
function haversineKm(a: MaybePoint, b: MaybePoint): number | null {
  if (!hasCoords(a) || !hasCoords(b)) return null;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  // asin(sqrt) not acos: identical points must give 0, never NaN; clamp guards rounding.
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.max(0, Math.sqrt(h))));
}

// Spec §5.1: the previous location is the technician's `close`, else `arrive`. A `depart` is where
// they left from, not where they ended up — chaining to it re-bills that job's travel as a dead-head.
const PREVIOUS_KINDS = ['arrive', 'close'];

// Latest stamp by this technician on another ticket, strictly before `before`, inside the window.
// Only that single most recent stamp may be used: if it is a `depart`, the technician set off and
// never recorded arriving, so their real position is unknown. Reaching further back would price the
// journey as if that stop never happened, so chain_km stays NULL — "no claim made".
function pickPreviousStamp<T extends Omit<StampRow, 'lat' | 'lng'>>(
  rows: T[],
  {
    userId,
    ticketId,
    before,
    lookbackHours = DISPATCH_LOOKBACK_HOURS,
  }: {
    userId: number | string;
    ticketId: number | string;
    before: Date | string;
    lookbackHours?: number;
  }
): T | null {
  // Callers pass req.params strings; pg returns integer ids as numbers.
  const uid = Number(userId);
  const tid = Number(ticketId);
  const end = new Date(before).getTime();
  const start = end - lookbackHours * 3600 * 1000;
  let best: T | null = null;
  let bestAt = -Infinity;
  for (const r of rows) {
    if (Number(r.user_id) !== uid || Number(r.ticket_id) === tid) continue;
    const at = new Date(r.captured_at).getTime();
    if (at >= end || at < start || at <= bestAt) continue;
    best = r;
    bestAt = at;
  }
  return best && PREVIOUS_KINDS.includes(best.kind) ? best : null;
}

// The engine is never on a technician's request path: only a caller that passes `client` (the
// background pass) reaches the cache or engine. Two-argument callers get haversine, as in Phase 1.
interface RoadDistance {
  km: number | null;
  minutes: number | null;
  method: string;
  unreachable?: boolean;
}

async function roadDistanceKm(
  a: MaybePoint,
  b: MaybePoint,
  { client, fetchImpl }: { client?: Pick<PoolClient, 'query'>; fetchImpl?: FetchLike } = {}
): Promise<RoadDistance> {
  const straight: RoadDistance = { km: haversineKm(a, b), minutes: null, method: 'haversine' };
  if (!hasCoords(a) || !hasCoords(b) || !client || !process.env.VALHALLA_URL) return straight;

  const key = cacheKey(a, b);
  const { rows } = await client.query<{ km: string; minutes: number | null; engine: string }>(
    `SELECT km, minutes, engine FROM road_distance_cache
     WHERE from_lat = $1 AND from_lng = $2 AND to_lat = $3 AND to_lng = $4`,
    key
  );
  if (rows[0]) return { km: Number(rows[0].km), minutes: rows[0].minutes, method: rows[0].engine };

  // Ask about the rounded cell, not the raw fix, so the cached value is a pure function of its key.
  const [fromLat, fromLng, toLat, toLng] = key;
  const hit = await queryEngine(
    { lat: fromLat, lng: fromLng },
    { lat: toLat, lng: toLng },
    { fetchImpl }
  );
  // No answer at all is not the same as a wrong one: callers must not count an outage against a row.
  if (!hit) return { ...straight, unreachable: true };
  // The engine answered and says this pair has no route: a plain fallback, which the backfill counts.
  if (hit.noRoute) return straight;
  // A road shorter than the great circle of the SAME rounded cell is impossible (1% for snapping); never cache it.
  if (hit.km < haversineKm({ lat: fromLat, lng: fromLng }, { lat: toLat, lng: toLng }) * 0.99)
    return straight;
  // data_vintage is "the day the engine answered this", which is the only lever an operator has
  // after a tile refresh: without it the documented `DELETE ... WHERE data_vintage < <date>` is a
  // no-op and the old extract's answers are served forever.
  await client.query(
    `INSERT INTO road_distance_cache (from_lat, from_lng, to_lat, to_lng, km, minutes, engine, data_vintage)
     VALUES ($1, $2, $3, $4, $5, $6, 'valhalla', CURRENT_DATE) ON CONFLICT DO NOTHING`,
    [...key, hit.km, hit.minutes]
  );
  return { ...hit, method: 'valhalla' };
}

export { haversineKm, pickPreviousStamp, roadDistanceKm, PREVIOUS_KINDS };
