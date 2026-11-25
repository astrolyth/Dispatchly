// roadDistanceKm is the seam where a routing engine (OSRM) arrives in Phase 3.
const { DISPATCH_LOOKBACK_HOURS } = require('../config/constants');
const EARTH_RADIUS_KM = 6371.0088;
const rad = (d) => (d * Math.PI) / 180;
const hasCoords = (p) => p != null && p.lat != null && p.lng != null;

function haversineKm(a, b) {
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
function pickPreviousStamp(
  rows,
  { userId, ticketId, before, lookbackHours = DISPATCH_LOOKBACK_HOURS }
) {
  // Callers pass req.params strings; pg returns integer ids as numbers.
  const uid = Number(userId);
  const tid = Number(ticketId);
  const end = new Date(before).getTime();
  const start = end - lookbackHours * 3600 * 1000;
  let best = null;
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

async function roadDistanceKm(a, b) {
  return { km: haversineKm(a, b), method: 'haversine' };
}

module.exports = { haversineKm, pickPreviousStamp, roadDistanceKm, PREVIOUS_KINDS };
