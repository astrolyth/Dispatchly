import type { Body } from '../types.ts';
import { GPS_ACCURACY_LIMIT_M } from '../config/constants.ts';

const SOURCES = ['gps', 'manual', 'unavailable'];
const MAX_CLOCK_SKEW_MS = 24 * 3600 * 1000;

// Number(null) and Number('') are 0, a valid latitude, so test presence first.
const present = (v: unknown) => v !== undefined && v !== null && v !== '';

function parseNum(v: unknown, min: number, max: number) {
  if (!present(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

interface Stamp {
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  source: string;
  device_captured_at: string | null;
  verified: boolean;
}

function validateStamp(
  body: Body = {},
  now = new Date()
): { ok: true; value: Stamp } | { ok: false; error: string } {
  const source = present(body.source) ? body.source : 'gps';
  if (typeof source !== 'string' || !SOURCES.includes(source))
    return { ok: false, error: `source must be one of ${SOURCES.join(', ')}` };

  let lat = null;
  let lng = null;
  if (source !== 'unavailable') {
    lat = parseNum(body.lat, -90, 90);
    lng = parseNum(body.lng, -180, 180);
    if (lat === null || lng === null) {
      return { ok: false, error: 'lat (-90..90) and lng (-180..180) are required numbers' };
    }
  }

  let accuracy = null;
  if (present(body.accuracy_m)) {
    accuracy = parseNum(body.accuracy_m, 0, Number.POSITIVE_INFINITY);
    if (accuracy === null) return { ok: false, error: 'accuracy_m must be a non-negative number' };
  }

  let deviceAt = null;
  if (present(body.device_captured_at)) {
    const d = new Date(body.device_captured_at as string | number);
    if (Number.isNaN(d.getTime()))
      return { ok: false, error: 'device_captured_at is not a valid date' };
    if (Math.abs(d.getTime() - now.getTime()) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, error: 'device_captured_at is more than 24h from server time' };
    }
    deviceAt = d.toISOString();
  }

  const verified = source === 'gps' && (accuracy === null || accuracy <= GPS_ACCURACY_LIMIT_M);
  return {
    ok: true,
    value: { lat, lng, accuracy_m: accuracy, source, device_captured_at: deviceAt, verified },
  };
}

export { validateStamp };
