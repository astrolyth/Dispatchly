// Resolves to a transition body { lat, lng, accuracy_m, source, device_captured_at }. Never rejects:
// a permission prompt must not block a technician from working.
export function currentPosition({ timeoutMs = 15000 } = {}) {
  const unavailable = () => ({
    source: 'unavailable',
    device_captured_at: new Date().toISOString(),
  });
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    return Promise.resolve(unavailable());
  }
  const attempt = () =>
    new Promise((resolve) => {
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
    });
  return attempt().then(async (r) => {
    // 3 = TIMEOUT: retry once; denial (1) or unavailable (2) will not improve.
    if (r.error?.code === 3) r = await attempt();
    return r.error ? unavailable() : r;
  });
}
