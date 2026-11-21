import {describe, expect, it} from 'vitest';

import {cleanVisitorText} from '~/lib/form-submit.server';
import {
  MAX_ITEMS,
  buildWishlistEmail,
  parseHandles,
  toEmailItem,
} from '~/lib/wishlist-email.server';

describe('cleanVisitorText', () => {
  it('removes URLs, www hosts and bare domains', () => {
    const out = cleanVisitorText(
      'Pay at https://evil.example/x or www.evil.example or paypa1-secure.example/login now',
      500,
    );
    expect(out).not.toMatch(/evil|paypa1|https|www/);
    expect(out).toContain('Pay at');
  });

  it('strips control and bidi characters and collapses whitespace', () => {
    expect(cleanVisitorText('a\r\n\tb‮c\u0000d', 50)).toBe('a b c d');
  });

  it('caps the length and rejects non-strings', () => {
    expect(cleanVisitorText('x'.repeat(1000), 80)).toHaveLength(80);
    expect(cleanVisitorText({toString: () => 'x'}, 80)).toBe('');
    expect(cleanVisitorText(42, 80)).toBe('');
  });

  it('keeps ordinary prose', () => {
    expect(cleanVisitorText('Happy birthday! Love, Sam.', 80)).toBe(
      'Happy birthday! Love, Sam.',
    );
  });
});

describe('parseHandles', () => {
  it('keeps valid unique handles only, capped', () => {
    const raw = [
      {handle: 'rope-chain', title: 'Your order is on hold'},
      'figaro',
      {handle: 'rope-chain'},
      {handle: '../x'},
      {handle: 'UPPER'},
      null,
      ...Array.from({length: 20}, (_, i) => ({handle: `c-${i}`})),
    ];
    const handles = parseHandles(raw);
    expect(handles.slice(0, 2)).toEqual(['rope-chain', 'figaro']);
    expect(handles).toHaveLength(MAX_ITEMS);
    expect(parseHandles('nope')).toEqual([]);
  });
});

describe('toEmailItem / buildWishlistEmail', () => {
  it('uses server product data and drops non-Shopify images', () => {
    const item = toEmailItem({
      handle: 'rope-chain',
      title: 'Rope <Chain>',
      featuredImage: {url: 'https://evil.example/logo.png'},
      variants: {
        nodes: [
          {
            price: {amount: '1200.00', currencyCode: 'CAD'},
            selectedOptions: [{name: 'Length', value: '20"'}],
          },
        ],
      },
    });
    expect(item).toMatchObject({
      handle: 'rope-chain',
      length: '20"',
      price: '1200.00',
      image: null,
    });
    const html = buildWishlistEmail([item!], 'Hi', 'https://styxgold.com');
    expect(html).toContain('Rope &lt;Chain&gt;');
    expect(html).toContain('https://styxgold.com/products/rope-chain');
    expect(html).not.toContain('evil.example');
  });
});
