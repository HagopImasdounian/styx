/**
 * Wishlist email helpers (audit S-1, 2026-11-21). Product data in the email
 * comes only from the Storefront API, never from the request body.
 */
export type WishlistEmailItem = {
  handle: string;
  title: string;
  length?: string | null;
  price?: string | null;
  currency?: string | null;
  image?: string | null;
};

export const MAX_ITEMS = 8;
export const MAX_NOTE_LENGTH = 500; // matches the textarea maxLength
const HANDLE_RE = /^[a-z0-9-]+$/;

/** Only allow product images served from Shopify's CDN; drop everything else. */
function sanitizeImage(image: unknown): string | null {
  if (typeof image !== 'string' || !image) return null;
  try {
    const url = new URL(image);
    if (url.protocol !== 'https:' || url.hostname !== 'cdn.shopify.com') {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function handleOf(entry: unknown): string | null {
  const handle =
    entry && typeof entry === 'object'
      ? (entry as Record<string, unknown>).handle
      : entry;
  if (typeof handle !== 'string' || handle.length > 255) return null;
  return HANDLE_RE.test(handle) ? handle : null;
}

/** Unique, valid handles from the request body, in order, max MAX_ITEMS. */
export function parseHandles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const handles: string[] = [];
  for (const entry of raw) {
    const handle = handleOf(entry);
    if (handle && !handles.includes(handle)) handles.push(handle);
    if (handles.length >= MAX_ITEMS) break;
  }
  return handles;
}

export const WISHLIST_EMAIL_PRODUCT_FRAGMENT = `
  fragment WishlistEmailProduct on Product {
    title
    handle
    featuredImage { url }
    variants(first: 1) {
      nodes {
        image { url }
        price { amount currencyCode }
        selectedOptions { name value }
      }
    }
  }
`;

export type StorefrontProduct = {
  title?: string;
  handle?: string;
  featuredImage?: {url?: string} | null;
  variants?: {
    nodes?: Array<{
      image?: {url?: string} | null;
      price?: {amount?: string; currencyCode?: string} | null;
      selectedOptions?: Array<{name?: string; value?: string}>;
    }>;
  };
};

/** Map Storefront API product data to the email item (server data only). */
export function toEmailItem(p: StorefrontProduct): WishlistEmailItem | null {
  if (!p?.handle || !HANDLE_RE.test(p.handle)) return null;
  const variant = p.variants?.nodes?.[0];
  const length =
    variant?.selectedOptions?.find((o) => o.name?.toLowerCase() === 'length')
      ?.value ?? null;
  return {
    handle: p.handle,
    title: (p.title || p.handle).slice(0, 200),
    length: length ? length.slice(0, 60) : null,
    price: variant?.price?.amount ?? null,
    currency: variant?.price?.currencyCode ?? null,
    image: sanitizeImage((p.featuredImage || variant?.image)?.url),
  };
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatPrice(item: WishlistEmailItem): string {
  if (item.price == null || item.price === '') return '';
  const amount = Number(item.price);
  if (!Number.isFinite(amount)) return esc(String(item.price));
  const currency = item.currency || 'CAD';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

export function buildWishlistEmail(
  items: WishlistEmailItem[],
  note: string,
  origin: string,
): string {
  const rows = items
    .map((item) => {
      const url = `${origin}/products/${encodeURIComponent(item.handle)}`;
      const price = formatPrice(item);
      const lengthLine = item.length
        ? `<div style="font-family:'Courier New',monospace;font-size:11px;letter-spacing:0.08em;color:#7D6A3F;margin-top:4px;text-transform:uppercase">Length · ${esc(
            item.length,
          )}</div>`
        : '';
      const priceLine = price
        ? `<div style="font-family:'Courier New',monospace;font-size:13px;color:#a8925c;margin-top:6px">${esc(
            price,
          )}</div>`
        : '';
      const thumb = item.image
        ? `<td width="72" valign="top" style="padding:0 16px 0 0">
             <img src="${esc(
               item.image,
             )}" width="72" height="90" alt="" style="display:block;width:72px;height:90px;object-fit:cover;border:1px solid #e2e2df" />
           </td>`
        : '';
      return `
        <tr>
          <td style="padding:18px 0;border-bottom:1px solid #e2e2df">
            <table cellpadding="0" cellspacing="0" border="0" width="100%">
              <tr>
                ${thumb}
                <td valign="top">
                  <a href="${url}" style="font-family:'Times New Roman',serif;font-size:15px;font-weight:600;letter-spacing:0.04em;color:#1a1b1c;text-decoration:none;text-transform:uppercase">${esc(
        item.title,
      )}</a>
                  ${lengthLine}
                  ${priceLine}
                  <div style="margin-top:8px">
                    <a href="${url}" style="font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.1em;color:#66686A;text-decoration:none;text-transform:uppercase">View piece &rarr;</a>
                  </div>
                </td>
              </tr>
            </table>
          </td>
        </tr>`;
    })
    .join('');

  const noteBlock = note
    ? `<tr><td style="padding:0 0 24px">
         <div style="font-family:'Georgia',serif;font-size:15px;font-style:italic;color:#46484A;line-height:1.6;padding:16px 20px;background:#f4f4f2;border-left:3px solid #a8925c">${esc(
           note,
         )}</div>
       </td></tr>`
    : '';

  return `
  <div style="background:#ebebe8;padding:32px 16px;font-family:'Helvetica Neue',Arial,sans-serif">
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e2df">
      <tr>
        <td style="padding:32px 32px 0;text-align:center">
          <div style="font-family:'Times New Roman',serif;font-size:22px;letter-spacing:0.2em;color:#1a1b1c;text-transform:uppercase">STYX</div>
          <div style="font-family:'Courier New',monospace;font-size:9px;letter-spacing:0.18em;color:#7D6A3F;text-transform:uppercase;margin-top:6px">Gold Chains</div>
        </td>
      </tr>
      <tr>
        <td style="padding:28px 32px 8px">
          <h1 style="font-family:'Times New Roman',serif;font-size:20px;font-weight:500;letter-spacing:0.06em;color:#1a1b1c;margin:0 0 4px;text-align:center">A Wishlist For You</h1>
          <p style="font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.12em;color:#66686A;text-transform:uppercase;text-align:center;margin:0 0 24px">${
            items.length
          } piece${items.length !== 1 ? 's' : ''} saved</p>
        </td>
      </tr>
      <tr><td style="padding:0 32px">
        <table cellpadding="0" cellspacing="0" border="0" width="100%">
          ${noteBlock}
          ${rows}
        </table>
      </td></tr>
      <tr>
        <td style="padding:32px;text-align:center">
          <a href="${origin}/collections/chains" style="display:inline-block;padding:14px 28px;background:#1a1b1c;color:#ebebe8;font-family:'Times New Roman',serif;font-size:11px;font-weight:600;letter-spacing:0.15em;text-transform:uppercase;text-decoration:none">Browse The Collection</a>
        </td>
      </tr>
      <tr>
        <td style="padding:0 32px 32px;text-align:center;border-top:1px solid #e2e2df">
          <p style="font-family:'Courier New',monospace;font-size:9px;letter-spacing:0.1em;color:#878987;text-transform:uppercase;margin:20px 0 0">Real gold, every weight in the open, styxgold.com</p>
        </td>
      </tr>
    </table>
  </div>`;
}
