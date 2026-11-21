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
 * - A cache error no longer allows everything: the in-memory counter keeps
 *   enforcing the limit (review 2026-11-21: denying everything instead would
 *   block every form and wishlist email site-wide during a cache outage).
 * - The client IP comes only from `oxygen-buyer-ip` (set by Oxygen, not
 *   spoofable by the caller). Outside development a request without it is
 *   denied, so callers cannot rotate X-Forwarded-For or share one bucket.
 * - `dailyCapAllow`: a per-endpoint ceiling across all IPs, so a proxy pool
 *   cannot send unlimited mail through one endpoint. Counted only for sends.
 */

const CACHE_NAME = 'styx-rate-limit';
const DAY_SECONDS = 86_400;

export type RateLimitOptions = {
  /** Max requests allowed per IP per window. */
  limit?: number;
  /** Window length in seconds. Each hit slides the window forward. */
  windowSeconds?: number;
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
function clientIp(request: Request): string | null {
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

async function openCache(key: string): Promise<Cache | null> {
  try {
    return await caches.open(CACHE_NAME);
  } catch (err) {
    console.error(
      `[rate-limit] ${key}: cache unavailable, using in-memory counts`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

function logCacheError(what: string, err: unknown) {
  console.error(
    `[rate-limit] cache ${what} failed, using in-memory counts`,
    err instanceof Error ? err.message : err,
  );
}

/** Stored count for `cacheKey`, or null when the cache read fails. */
async function readCacheCount(cache: Cache, cacheKey: Request): Promise<number | null> {
  try {
    const cached = await cache.match(cacheKey);
    if (!cached) return 0;
    return parseInt((await cached.text()) || '0', 10) || 0;
  } catch (err) {
    logCacheError('read', err);
    return null;
  }
}

async function writeCacheCount(
  cache: Cache,
  cacheKey: Request,
  count: number,
  ttlSeconds: number,
) {
  try {
    await cache.put(
      cacheKey,
      new Response(String(count), {
        headers: {'Cache-Control': `max-age=${ttlSeconds}`},
      }),
    );
  } catch (err) {
    logCacheError('write', err);
  }
}

/**
 * Count one hit against `key`. The in-memory count is always kept; the Cache
 * API count is used when it works. If the cache fails (open, match or put),
 * the in-memory count still enforces the limit on this isolate, so a cache
 * outage neither lets everything through nor blocks every form site-wide.
 */
async function hit(
  cache: Cache | null,
  key: string,
  limit: number,
  ttlSeconds: number,
): Promise<boolean> {
  const now = Date.now();
  const cacheKey = new Request(`https://rate-limit.invalid/${key}`);
  const cacheCount = cache ? await readCacheCount(cache, cacheKey) : null;
  const count = Math.max(cacheCount ?? 0, memoryCount(key, now));
  if (count >= limit) return false;
  // Count in memory first (synchronous), so concurrent requests on this
  // isolate see it before the cache write completes.
  memoryBump(key, count + 1, ttlSeconds, now);
  if (cache && cacheCount !== null) {
    await writeCacheCount(cache, cacheKey, count + 1, ttlSeconds);
  }
  return true;
}

/**
 * Per-IP limit. Returns true when the request is allowed, false when the
 * caller should respond 429. `key` namespaces the counter per endpoint.
 * Call this first, before any parsing.
 */
export async function rateLimitAllow(
  request: Request,
  key: string,
  {limit = 5, windowSeconds = 600}: RateLimitOptions = {},
): Promise<boolean> {
  const ip = clientIp(request);
  if (!ip) {
    console.error(`[rate-limit] ${key}: no oxygen-buyer-ip, denying`);
    return false;
  }
  const cache = await openCache(key);
  return hit(
    cache,
    `${encodeURIComponent(key)}/ip/${encodeURIComponent(ip)}`,
    limit,
    windowSeconds,
  );
}

/**
 * Per-endpoint daily ceiling across all IPs (fixed UTC day, per data centre).
 * Call it only right before an email is actually sent, so invalid, honeypot
 * or rejected requests cannot use up the day's allowance and lock real
 * customers out of the forms.
 */
export async function dailyCapAllow(key: string, cap: number): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const cache = await openCache(key);
  const ok = await hit(cache, `${encodeURIComponent(key)}/day/${day}`, cap, DAY_SECONDS);
  if (!ok) console.error(`[rate-limit] ${key}: daily cap of ${cap} reached`);
  return ok;
}

/** Test hook: clear the in-memory counters. */
export function _resetRateLimitMemory() {
  memory.clear();
}
