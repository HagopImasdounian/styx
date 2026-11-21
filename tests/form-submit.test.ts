import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {action} from '~/routes/api.form-submit';

type Sent = {to: string[]; subject: string; html: string};

function memoryCaches() {
  const store = new Map<string, string>();
  return {
    open: async () => ({
      match: async (req: Request) =>
        store.has(req.url) ? new Response(store.get(req.url)) : undefined,
      put: async (req: Request, res: Response) => {
        store.set(req.url, await res.text());
      },
    }),
  };
}

let sent: Sent[];

beforeEach(() => {
  sent = [];
  vi.stubGlobal('caches', memoryCaches());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as Sent);
      return new Response('{}', {status: 200});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function call(body: unknown, ip = '203.0.113.7') {
  const request = new Request('https://styxgold.com/api/form-submit', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'oxygen-buyer-ip': ip},
    body: JSON.stringify(body),
  });
  return action({
    request,
    context: {env: {RESEND_API_KEY: 'test-key'}},
    params: {},
  } as never) as Promise<{data: unknown; init: {status?: number} | null}>;
}

describe('/api/form-submit daily cap (review 2026-11-21)', () => {
  it('invalid submissions do not use up the daily cap', async () => {
    // 400 garbage posts from many IPs (more than the 300/day cap) ...
    for (let i = 0; i < 301; i++) {
      await call({email: 'not-an-email'}, `198.51.100.${i % 250}.${i}`);
    }
    // ... must not lock a real customer out.
    const res = await call(
      {formName: 'contact', email: 'real@example.com', name: 'Sam', message: 'hi'},
      '203.0.113.200',
    );
    expect(res.init?.status ?? 200).toBe(200);
    expect(sent.some((m) => m.to[0] === 'real@example.com')).toBe(true);
  });
});

describe('/api/form-submit (S-2)', () => {
  it('caps and de-links the name echoed to the submitted address', async () => {
    await call({
      formName: 'contact',
      email: 'victim@example.com',
      name: `Your order is on hold, confirm at paypa1-secure.example ${'x'.repeat(5000)}`,
      message: 'hi',
    });
    const confirmation = sent.find((m) => m.to[0] === 'victim@example.com');
    expect(confirmation).toBeDefined();
    expect(confirmation!.html).not.toContain('paypa1');
    expect(confirmation!.html).not.toContain('x'.repeat(61));
  });

  it('rejects a non-string name before any email goes out', async () => {
    const res = await call({email: 'a@example.com', name: {evil: 1}});
    expect(res.init?.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it('drops keys the site forms never send', async () => {
    await call({
      formName: 'contact',
      email: 'a@example.com',
      name: 'Sam',
      injected: 'INJECTED-FIELD',
      fields: {firstName: 'Sam', nested: {deep: 'NESTED-OBJ'}},
    });
    const owner = sent[0];
    expect(owner.html).toContain('Sam');
    expect(owner.html).not.toContain('INJECTED-FIELD');
    expect(owner.html).not.toContain('NESTED-OBJ');
  });
});
