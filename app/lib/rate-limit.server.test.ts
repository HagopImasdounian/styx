import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  _resetRateLimitMemory,
  dailyCapAllow,
  rateLimitAllow,
} from '~/lib/rate-limit.server';

/** Cache stub whose put resolves late, to model the non-atomic race. */
function slowCaches() {
  const store = new Map<string, string>();
  return {
    open: async () => ({
      match: async (req: Request) =>
        store.has(req.url) ? new Response(store.get(req.url)) : undefined,
      put: async (req: Request, res: Response) => {
        const body = await res.text();
        await new Promise((r) => setTimeout(r, 5));
        store.set(req.url, body);
      },
    }),
  };
}

const req = (headers: Record<string, string> = {'oxygen-buyer-ip': '198.51.100.1'}) =>
  new Request('https://styxgold.com/api/x', {method: 'POST', headers});

beforeEach(() => {
  _resetRateLimitMemory();
  vi.stubGlobal('caches', slowCaches());
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('rateLimitAllow (S-3)', () => {
  it('blocks after the limit', async () => {
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await rateLimitAllow(req(), 'k', {limit: 3}));
    expect(results).toEqual([true, true, true, false]);
  });

  it('counts parallel requests before the cache write lands', async () => {
    const results = await Promise.all(
      Array.from({length: 10}, () => rateLimitAllow(req(), 'k', {limit: 3})),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
  });

  it('keeps limiting from memory when the cache cannot be opened', async () => {
    vi.stubGlobal('caches', {open: async () => Promise.reject(new Error('down'))});
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await rateLimitAllow(req(), 'k', {limit: 3}));
    // Review 2026-11-21: a cache outage must not block every form site-wide,
    // and must not let everything through either.
    expect(results).toEqual([true, true, true, false]);
  });

  it('keeps limiting from memory when cache reads and writes throw', async () => {
    vi.stubGlobal('caches', {
      open: async () => ({
        match: async () => Promise.reject(new Error('read down')),
        put: async () => Promise.reject(new Error('write down')),
      }),
    });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await rateLimitAllow(req(), 'k', {limit: 3}));
    expect(results).toEqual([true, true, true, false]);
  });

  it('ignores X-Forwarded-For and denies without oxygen-buyer-ip', async () => {
    expect(await rateLimitAllow(req({'x-forwarded-for': '1.2.3.4'}), 'k')).toBe(false);
  });

  it('enforces a daily cap across IPs', async () => {
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await dailyCapAllow('k', 3));
    expect(results).toEqual([true, true, true, false, false]);
  });

  it('per-IP checks do not use up the daily cap', async () => {
    for (let i = 0; i < 10; i++) {
      await rateLimitAllow(req({'oxygen-buyer-ip': `10.0.1.${i}`}), 'k', {limit: 5});
    }
    expect(await dailyCapAllow('k', 1)).toBe(true);
  });
});
