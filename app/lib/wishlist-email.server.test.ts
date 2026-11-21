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
    expect(cleanVisitorText('a\r\n\tb \u202ec\u0000d', 50)).toBe('a b c d');
  });

  // Review 2026-11-21: links that survived the first version of the cleaner.
  it.each([
    ['fullwidth', 'pay at \uff45\uff56\uff49\uff4c\uff0e\uff43\uff4f\uff4d now'],
    ['soft hyphen', 'pay at evil\u00ad.com now'],
    ['soft hyphen in TLD', 'pay at evil.c\u00adom now'],
    ['word joiner', 'pay at evil\u2060.com now'],
    ['BOM', 'pay at evil\ufeff.com now'],
    ['ideographic full stop', 'pay at evil\u3002com now'],
    ['non-Latin TLD', 'pay at evil.\u0440\u0444/pay now'],
    ['Cyrillic domain', 'pay at \u043f\u0440\u0438\u043c\u0435\u0440.com now'],
    ['bare IPv4', 'pay at 203.0.113.9/login now'],
    ['IPv4 with port', 'pay at 203.0.113.9:8080 now'],
  ])('removes a %s link', (_label, input) => {
    expect(cleanVisitorText(input, 500)).toBe('pay at now');
  });

  it('keeps prices, dates and abbreviations', () => {
    expect(
      cleanVisitorText('Size 20", about $1,200.50 by 2026-12-01, i.e. soon. Thanks!', 200),
    ).toBe('Size 20", about $1,200.50 by 2026-12-01, i.e. soon. Thanks!');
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
