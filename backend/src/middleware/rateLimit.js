/**
 * Tiny in-memory fixed-window rate limiter (no dependency).
 *
 * Good enough for a single Node process (the default deployment here). When the app
 * is scaled to several instances, swap `store` for a Redis-backed one (redis.js is
 * already present) – the middleware contract stays the same.
 *
 * Options:
 *   name        label used in logs / the 429 payload
 *   windowMs    window length
 *   max         allowed hits per key per window
 *   keyFn       (req) => string   default: client IP
 *   countOn     "all" (default) | "failure": only responses with status >= 400 count,
 *               so legitimate successful logins never get throttled
 *   skip        (req) => boolean  bypass (health checks, local mode, tests)
 */
export function createRateLimiter({
  name = "default",
  windowMs,
  max,
  keyFn = (req) => req.ip || req.socket?.remoteAddress || "unknown",
  countOn = "all",
  skip = () => false,
  message = "Too many requests. Please try again later.",
  now = () => Date.now(),
}) {
  const hits = new Map(); // key -> { count, resetAt }
  const MAX_KEYS = 20000;

  function purge(t) {
    for (const [key, entry] of hits) if (entry.resetAt <= t) hits.delete(key);
    // Hard cap against memory growth under key-flooding: drop oldest entries.
    while (hits.size > MAX_KEYS) hits.delete(hits.keys().next().value);
  }

  function current(key, t) {
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + windowMs };
      hits.set(key, entry);
    }
    return entry;
  }

  function middleware(req, res, next) {
    if (skip(req)) return next();
    const t = now();
    if (hits.size > MAX_KEYS / 2) purge(t);
    const key = String(keyFn(req));
    const entry = current(key, t);

    if (entry.count >= max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - t) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({ success: false, code: "RATE_LIMITED", message, limiter: name, retryAfterSeconds: retryAfter });
    }

    if (countOn === "failure") {
      res.on("finish", () => {
        if (res.statusCode >= 400) current(key, now()).count += 1;
      });
    } else {
      entry.count += 1;
    }
    return next();
  }

  middleware.reset = () => hits.clear();
  middleware.size = () => hits.size;
  return middleware;
}
