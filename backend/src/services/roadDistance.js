const { CACHE_COORD_DP, ROUTE_ENGINE_TIMEOUT_MS } = require('../config/constants');

const round = (n) => Number(n.toFixed(CACHE_COORD_DP));

// ~11 m grid: raw GPS never repeats exactly, a rounded pair repeats constantly.
function cacheKey(from, to) {
  return [from.lat, from.lng, to.lat, to.lng].map(round);
}

// Resolves null on every failure (refused, timeout, non-2xx, bad body) and never throws,
// so callers need no try/catch to stay correct.
async function queryEngine(
  from,
  to,
  { timeoutMs = ROUTE_ENGINE_TIMEOUT_MS, fetchImpl = fetch } = {}
) {
  const base = process.env.VALHALLA_URL;
  if (!base) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base.replace(/\/$/, '')}/sources_to_targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sources: [{ lat: from.lat, lon: from.lng }],
        targets: [{ lat: to.lat, lon: to.lng }],
        costing: 'auto',
        units: 'kilometers',
      }),
      signal: ctl.signal,
    });
    if (!res.ok) return null;
    const body = await res.json();
    // A present-but-wrong unit is a 1.609x error no stub would catch; an absent one is tolerated.
    if (body?.units != null && !['kilometers', 'km'].includes(body.units)) return null;
    const cell = body?.sources_to_targets?.[0]?.[0];
    if (!Number.isFinite(cell?.distance) || cell.distance < 0) return null;
    const minutes = Number.isFinite(cell.time) ? Math.round(cell.time / 60) : null;
    return { km: Math.round(cell.distance * 100) / 100, minutes };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { cacheKey, queryEngine };
