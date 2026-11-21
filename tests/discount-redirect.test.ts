import {describe, expect, it} from 'vitest';

import {loader} from '~/routes/($locale).discount.$code';

// Review 2026-11-21: the discount route took "/<TAB>/evil.example", which a
// browser turns into "//evil.example" (off-site) when it follows Location.
function call(query: string) {
  const request = new Request(`https://styxgold.com/discount/SAVE10?${query}`);
  return loader({
    request,
    params: {},
    context: {session: {}, cart: {}},
  } as never) as Promise<Response>;
}

describe('/discount/:code redirect target', () => {
  it.each([
    'redirect=/%09/evil.example',
    'redirect=/%0A/evil.example',
    'redirect=//evil.example',
    'redirect=/%5Cevil.example',
    'return_to=https://evil.example',
  ])('falls back to "/" for %s', async (query) => {
    const res = await call(query);
    expect(res.headers.get('Location')).toBe('/?');
  });

  it('keeps a same-site path and the other query params', async () => {
    const res = await call('redirect=/collections/chains&utm_source=x');
    expect(res.headers.get('Location')).toBe('/collections/chains?utm_source=x');
  });
});
