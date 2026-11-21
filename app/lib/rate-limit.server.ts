/**
 * Per-IP rate limiting for abuse-prone endpoints (email senders).
 *
 * Uses the worker Cache API (available on Oxygen and mini-oxygen; Hydrogen's
 * own caching depends on it). Cache counts are per data centre and cannot be
 * updated atomically, so a per-isolate in-memory counter is layered on top:
 * parallel bursts that land on the same isolate before `cache.put` finishes
 * are still counted. This is a brake, not a hard quota.
 *
 * Audit S-3 (2026-11-21):
 * - Fails CLOSED: a cache error denies the request instead of allowing it.
 * - The client IP comes only from `oxygen-buyer-ip` (set by Oxygen, not
 *   spoofable by the caller). Outside development a request without it is
 *   denied, so callers cannot rotate X-Forwarded-For or share one bucket.
 * - Optional `dailyCap`: a per-endpoint ceiling across all IPs, so a proxy
 *   pool cannot send unlimited mail through one endpoint.
 */

const CACHE_NAME = 'styx-rate-limit';
const DAY_SECONDS = 86_400;

export type RateLimitOptions = {
  /** Max requests allowed per IP per window. */
  limit?: number;
  /** Window length in seconds. Each hit slides the window forward. */
  windowSeconds?: number;
  /** Max requests per endpoint per day across all IPs (per data centre). */
  dailyCap?: number;
};

type MemoryEntry = {count: number; expires: number};
const memory = new Map<string, MemoryEntry>();
const MAX_MEMORY_KEYS = 5000;

function isDevelopment(): boolean {
  return (
    typeof process !== 'undefined' && process.env?.NODE_ENV === 'development'
  );
}

/** Trusted client IP, or null when it cannot be determined. */
export function clientIp(request: Request): string | null {
  const ip = request.headers.get('oxygen-buyer-ip')?.trim();
  if (ip) return ip;
  // Local `shopify hydrogen dev` may not set the Oxygen header.
  return isDevelopment() ? 'local-dev' : null;
}

function memoryCount(key: string, now: number): number {
  const entry = memory.get(key);
  if (!entry || entry.expires <= now) return 0;
  return entry.count;
}

function memoryBump(key: string, count: number, ttlSeconds: number, now: number) {
  if (memory.size >= MAX_MEMORY_KEYS) {
    for (const [k, v] of memory) if (v.expires <= now) memory.delete(k);
    if (memory.size >= MAX_MEMORY_KEYS) memory.clear();
  }
  memory.set(key, {count, expires: now + ttlSeconds * 1000});
}

async function hit(
  cache: Cache,
  key: string,
  limit: number,
  ttlSeconds: number,
): Promise<boolean> {
  const now = Date.now();
  const cacheKey = new Request(`https://rate-limit.invalid/${key}`);
  const cached = await cache.match(cacheKey);
  const cacheCount = cached ? parseInt((await cached.text()) || '0', 10) || 0 : 0;
  const count = Math.max(cacheCount, memoryCount(key, now));
  if (count >= limit) return false;
  // Count in memory first (synchronous), so concurrent requests on this
  // isolate see it before the cache write completes.
  memoryBump(key, count + 1, ttlSeconds, now);
  await cache.put(
    cacheKey,
    new Response(String(count + 1), {
      headers: {'Cache-Control': `max-age=${ttlSeconds}`},
    }),
  );
  return true;
}

/**
 * Returns true when the request is allowed, false when the caller should
 * respond 429. `key` namespaces the counter per endpoint.
 */
export async function rateLimitAllow(
  request: Request,
  key: string,
  {limit = 5, windowSeconds = 600, dailyCap}: RateLimitOptions = {},
): Promise<boolean> {
  const ip = clientIp(request);
  if (!ip) {
    console.error(`[rate-limit] ${key}: no oxygen-buyer-ip, denying`);
    return false;
  }
  const ns = encodeURIComponent(key);
  try {
    const cache = await caches.open(CACHE_NAME);
    if (!(await hit(cache, `${ns}/ip/${encodeURIComponent(ip)}`, limit, windowSeconds))) {
      return false;
    }
    // Fixed calendar-day (UTC) bucket so the count resets every day.
    const day = new Date().toISOString().slice(0, 10);
    if (
      dailyCap != null &&
      !(await hit(cache, `${ns}/day/${day}`, dailyCap, DAY_SECONDS))
    ) {
      console.error(`[rate-limit] ${key}: daily cap of ${dailyCap} reached`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      `[rate-limit] ${key}: cache unavailable, denying`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

/** Test hook: clear the in-memory counters. */
export function _resetRateLimitMemory() {
  memory.clear();
}
