// Fixed-window counter per key (an IP, a user id): `limit` hits per `windowMs`, then blocked until the window ends.
// shortcut: in-memory and per process; move to Redis/DB once more than one API process runs.

function createLimiter({ limit, windowMs, maxKeys = 10000 }: { limit: number; windowMs: number; maxKeys?: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  const isBlocked = (key: unknown) => {
    const h = hits.get(String(key));
    if (!h) return false;
    if (Date.now() > h.resetAt) {
      hits.delete(String(key));
      return false;
    }
    return h.count >= limit;
  };

  const fail = (key: unknown) => {
    const k = String(key);
    const now = Date.now();
    const h = hits.get(k);
    if (!h || now > h.resetAt) hits.set(k, { count: 1, resetAt: now + windowMs });
    else h.count++;
    // Keep memory bounded under a spray from many keys
    if (hits.size > maxKeys) {
      for (const [key2, v] of hits) if (now > v.resetAt) hits.delete(key2);
    }
  };

  const reset = (key: unknown) => {
    hits.delete(String(key));
  };

  return { isBlocked, fail, reset };
}

export { createLimiter };
