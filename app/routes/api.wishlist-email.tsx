import {type ActionFunctionArgs, data} from 'react-router';
import {
  DEFAULT_NOTIFY_EMAIL,
  EMAIL_RE,
  cleanVisitorText,
  sendResendEmail,
} from '~/lib/form-submit.server';
import {
  MAX_NOTE_LENGTH,
  WISHLIST_EMAIL_PRODUCT_FRAGMENT,
  buildWishlistEmail,
  parseHandles,
  toEmailItem,
  type StorefrontProduct,
  type WishlistEmailItem,
} from '~/lib/wishlist-email.server';
import {dailyCapAllow, rateLimitAllow} from '~/lib/rate-limit.server';

/**
 * Sends a customer's wishlist to an email address via Resend.
 *
 * POST body (JSON):
 *   to:     recipient email (required)
 *   note:   optional short message from the sender
 *   items:  [{ handle }] (max 8). Any other item field is ignored.
 *
 * Security (audit S-1, 2026-11-21): this endpoint mails a visitor-chosen
 * address from our sender domain, so nothing visitor-written may shape the
 * email beyond a short plain-text note:
 * - title, length, price, currency and image are looked up on the server from
 *   the Storefront API by handle; client-sent values are ignored.
 * - the note is stripped of control characters, URLs and domains, then capped.
 * - the link origin is ALWAYS derived from the request URL.
 */

const MAX_BODY_BYTES = 8 * 1024;

async function lookupItems(
  storefront: ActionFunctionArgs['context']['storefront'],
  handles: string[],
): Promise<WishlistEmailItem[]> {
  // Handles are validated to [a-z0-9-] above, so interpolation here is safe.
  const query = `
    query WishlistEmailProducts($country: CountryCode, $language: LanguageCode)
    @inContext(country: $country, language: $language) {
      ${handles
        .map((h, i) => `p${i}: product(handle: "${h}") { ...WishlistEmailProduct }`)
        .join('\n      ')}
    }
    ${WISHLIST_EMAIL_PRODUCT_FRAGMENT}
  `;
  const result = (await storefront.query(query, {
    variables: {
      country: storefront.i18n.country,
      language: storefront.i18n.language,
    },
    cache: storefront.CacheShort(),
  })) as Record<string, StorefrontProduct | null>;
  return handles
    .map((_, i) => result?.[`p${i}`])
    .filter((p): p is StorefrontProduct => Boolean(p))
    .map(toEmailItem)
    .filter((i): i is WishlistEmailItem => Boolean(i));
}

export async function action({request, context}: ActionFunctionArgs) {
  if (request.method !== 'POST') {
    return data({error: 'Method not allowed'}, {status: 405});
  }

  // Sends email to an arbitrary recipient, throttle per IP (spam vector).
  if (
    !(await rateLimitAllow(request, 'wishlist-email', {
      limit: 3,
      windowSeconds: 600,
    }))
  ) {
    return data(
      {error: 'Too many requests, please try again in a few minutes'},
      {status: 429},
    );
  }

  let body: {to?: unknown; note?: unknown; items?: unknown};
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return data({error: 'Request body too large'}, {status: 413});
    }
    body = JSON.parse(raw) as typeof body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return data({error: 'Invalid request body'}, {status: 400});
    }
  } catch {
    return data({error: 'Invalid request body'}, {status: 400});
  }

  const to = typeof body.to === 'string' ? body.to.trim() : '';
  const note = cleanVisitorText(body.note, MAX_NOTE_LENGTH);
  const handles = parseHandles(body.items);

  // Basic email validation
  if (!to || to.length > 254 || !EMAIL_RE.test(to)) {
    return data({error: 'A valid email address is required'}, {status: 400});
  }
  if (handles.length === 0) {
    return data({error: 'Your wishlist is empty'}, {status: 400});
  }

  const env = context.env as Record<string, string>;
  const resendKey = env.RESEND_API_KEY;
  if (!resendKey) {
    return data({error: 'Email is not configured'}, {status: 500});
  }

  let items: WishlistEmailItem[];
  try {
    items = await lookupItems(context.storefront, handles);
  } catch {
    return data({error: 'Failed to send email'}, {status: 502});
  }
  if (items.length === 0) {
    return data({error: 'Your wishlist is empty'}, {status: 400});
  }

  // Daily ceiling for the whole endpoint, counted only for real sends.
  if (!(await dailyCapAllow('wishlist-email', 100))) {
    return data({error: 'Too many requests, please try again later'}, {status: 429});
  }

  // SECURITY: never trust a client-supplied origin, derive it from the request.
  const origin = new URL(request.url).origin.replace(/\/$/, '');

  const status = await sendResendEmail(env, {
    reply_to: DEFAULT_NOTIFY_EMAIL,
    to: [to],
    subject: 'Your STYX Gold Wishlist',
    html: buildWishlistEmail(items, note, origin),
  });
  if (status !== 'sent') {
    console.error(`[wishlist-email] send failed: ${status}`);
    return data({error: 'Failed to send email'}, {status: 502});
  }

  return data({success: true});
}
