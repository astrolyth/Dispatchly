// Resolves to a transition body { lat, lng, accuracy_m, source, device_captured_at }. Never rejects:
// a permission prompt must not block a technician from working.
// The API's own timeout only starts after the prompt is answered, so a wall-clock ceiling backs it.
// Derived from timeoutMs so the one retry always fits, whatever timeout the caller passes.
export function currentPosition({ timeoutMs = 10000, ceilingMs = 2 * timeoutMs + 5000 } = {}) {
  const unavailable = () => ({
    source: 'unavailable',
    device_captured_at: new Date().toISOString(),
  });
  const attempt = () =>
    new Promise((resolve) => {
      try {
        navigator.geolocation.getCurrentPosition(
          ({ coords }) =>
            resolve({
              lat: coords.latitude,
              lng: coords.longitude,
              accuracy_m: coords.accuracy,
              source: 'gps',
              device_captured_at: new Date().toISOString(),
            }),
          (err) => resolve({ error: err }),
          { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 }
        );
      } catch (err) {
        resolve({ error: err });
      }
    });
  const locate = async () => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return unavailable();
    let r = await attempt();
    // 3 = TIMEOUT: retry once; denial (1) or unavailable (2) will not improve.
    if (r.error?.code === 3) r = await attempt();
    return r.error ? unavailable() : r;
  };
  let timer;
  const ceiling = new Promise((resolve) => {
    timer = setTimeout(() => resolve(unavailable()), ceilingMs);
  });
  return Promise.race([locate().catch(unavailable), ceiling]).finally(() => clearTimeout(timer));
}
