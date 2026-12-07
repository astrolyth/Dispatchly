import { CACHE_COORD_DP, ROUTE_ENGINE_TIMEOUT_MS } from '../config/constants.ts';

export interface Point {
  lat: number;
  lng: number;
}
export type FetchLike = (
  url: string,
  init: RequestInit
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
type EngineResult =
  | { km: number; minutes: number | null; noRoute?: undefined }
  | { noRoute: true };

const round = (n: number) => Number(n.toFixed(CACHE_COORD_DP));

// ~11 m grid: raw GPS never repeats exactly, a rounded pair repeats constantly.
function cacheKey(from: Point, to: Point) {
  return [from.lat, from.lng, to.lat, to.lng].map(round);
}

// Never throws. Resolves { km, minutes } on success, NO_ROUTE when the engine answered with a 4xx
// ("no route for this pair": permanent until the tiles change), and null for everything else
// (refused, timeout, 5xx, bad body: the engine is down or broken, so transient).
const NO_ROUTE: EngineResult = Object.freeze({ noRoute: true as const });

async function queryEngine(
  from: Point,
  to: Point,
  { timeoutMs = ROUTE_ENGINE_TIMEOUT_MS, fetchImpl = fetch }: { timeoutMs?: number; fetchImpl?: FetchLike } = {}
): Promise<EngineResult | null> {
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
    // 408/429 are the server asking us to retry, not a verdict on the pair.
    if (res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status)) return NO_ROUTE;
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

export { cacheKey, queryEngine, NO_ROUTE };
