#!/usr/bin/env python3
"""
THE canonical repricer — deterministic, idempotent, vendor-SKU-keyed.
    variant -> vendor.sku metafield -> live ShinyJewellers fetch
            -> per-length weight -> karat/hollow CAD rate -> tiered markup -> charm
Pricing (2026-10-15 — store currency CAD, rates recomputed daily from live spot):
    Retail CAD = tiered_markup(weight(g) x RATE_CAD[category]), charm-rounded.
Weight source, in order of preference (2026-10-15):
    1. Shopify variant weight — Patil's scale readings, the catalog truth  [shopify-stored]
    2. vendor variation matching the variant's length (live API)           [vendor-exact]
    -  mismatches between the two beyond TOLERANCE are flagged, stored wins.
Never guesses: variants with no resolvable weight, no karat, or price 0
(vendor-discontinued, zeroed deliberately) are reported, not repriced.
Each --apply also:
    - tags every touched product `repriced-YYYY-MM` (audit trail)
    - writes reprice-manifest-YYYY-MM-DD.json (rates, counts, exceptions)
Usage:
    python3 scripts/reprice.py             # dry run: full CSV diff + summary
    python3 scripts/reprice.py --apply     # write prices + tags to Shopify
Lives in tools/reprice/ (committed, run daily by .github/workflows/daily-reprice.yml);
scripts/reprice.py is a shim so the other local scripts keep importing it.
Supersedes: apply-prices.py + the pricing parts of audit-catalog.py/full-sync.py
(their CAD rate tables are legacy — this file is the single source of truth).

History: rebuilt 2026-10-01 from the original's recovered fragments after the
file was overwritten; behaviour verified idempotent against the live store.
"""
import csv
import json
import os
import re
import sys
import time
import urllib.request
from datetime import date

# ── Pricing config — the ONLY place rates live ─────────────────────────────
# Vendor cost, CAD per gram. ShinyJewellers prices in CAD: their formula runs on
# spot_kilo_cad, and the "USD" rates this file carried until 2026-10-15
# (10k 105.96 etc.) were that formula's CAD output frozen at 2026-06-05 spot.
# We now recompute Shiny's formula from the live CAD spot on every run, so the
# store tracks gold daily. Parameters copied from Shiny's Supabase
# pricing_formulas / pricing_settings (2026-09-30); re-copy if Shiny changes them.
#   cost/g = ((spot_kilo_cad + GOLD_PREMIUM)/1000 * purity * refine + adder) * final
SHINY_GOLD_PREMIUM = 5000      # CAD per kilo, pricing_settings.gold_premium
SHINY_FORMULA = {              # Shiny pricing category: (purity, refining, cost_adder, final_markup)
    '10k chain':         (0.417, 1.05, 3.5, 1.25),
    'chain':             (0.417, 1.05, 3.5, 1.25),
    '14k chain':         (0.585, 1.05, 4.0, 1.25),
    'hollow chain':      (0.417, 1.05, 4.5, 1.25),
    '10k adjustables':   (0.417, 1.05, 7.0, 1.25),
    '10k adjustables 2': (0.417, 1.05, 7.0, 1.25),
    '14k adjustables':   (0.585, 1.05, 7.5, 1.25),
    'import':            (0.417, 1.00, 11.0, 1.332),
    'all import':        (0.417, 1.00, 11.0, 1.332),
    '18k chain':         (0.750, 1.05, 4.5, 1.25),   # not a Shiny row; 10k/14k pattern
}
# Each product is priced on the category Shiny itself tags it with
# (pa_pricing-category). Without a vendor match, fall back by karat:
FALLBACK_CATEGORY = {'10k': '10k chain', '14k': '14k chain', '18k': '18k chain',
                     'hollow': 'hollow chain'}
FROZEN_SPOT_CAD = 5600         # last-resort spot (~2026-06) when gold-api is unreachable
TROY_OZ_G = 31.1035


def shiny_rates_cad(spot_cad_oz: float) -> dict:
    gold_per_g = (spot_cad_oz / TROY_OZ_G * 1000 + SHINY_GOLD_PREMIUM) / 1000
    return {k: round((gold_per_g * pu * rf + add) * fin, 2)
            for k, (pu, rf, add, fin) in SHINY_FORMULA.items()}


# ── Apply guards (audit S-4, 2026-11-21) ───────────────────────────────────
# The spot comes from one keyless feed. A wrong value (bug, outage page,
# tampering) must never reprice the store unattended, so --apply refuses when:
#   - the spot is outside [SPOT_MIN_CAD, SPOT_MAX_CAD],
#   - the spot moved more than MAX_SPOT_CHANGE_PCT from the last applied run
#     (when a previous manifest is available in OUT_DIR),
#   - any variant would move more than MAX_VARIANT_CHANGE_PCT, or
#   - any new price is above MAX_VARIANT_PRICE_CAD.
# A refused run writes nothing and exits non-zero so the workflow shows red.
# For a deliberate large move run by hand: REPRICE_MAX_CHANGE_PCT=<n> ... --apply
def _env_float(name, default):
    try:
        return float(os.environ.get(name, '') or default)
    except ValueError:
        sys.exit(f"ERROR: {name} must be a number")


SPOT_MIN_CAD = _env_float('REPRICE_SPOT_MIN_CAD', 2000)
SPOT_MAX_CAD = _env_float('REPRICE_SPOT_MAX_CAD', 15000)
MAX_SPOT_CHANGE_PCT = _env_float('REPRICE_MAX_SPOT_CHANGE_PCT', 5)
MAX_VARIANT_CHANGE_PCT = _env_float('REPRICE_MAX_CHANGE_PCT', 5)
MAX_VARIANT_PRICE_CAD = _env_float('REPRICE_MAX_PRICE_CAD', 100000)
# charm() rounds to the nearest $10 (…9). On a light chain (~0.9 g, ~C$150)
# one rounding step alone is 6-7%, so a normal 1% spot move could trip a pure
# percentage cap and turn the daily run red. Allow one rounding step on top.
ROUNDING_SLACK_CAD = 10


def check_spot(price, last_spot=None):
    """-> list of problems with the spot (empty = OK)."""
    problems = []
    if not (SPOT_MIN_CAD <= price <= SPOT_MAX_CAD):
        problems.append(f'spot C${price:,.2f} outside C${SPOT_MIN_CAD:,.0f}-C${SPOT_MAX_CAD:,.0f}')
    if last_spot:
        pct = abs(price - last_spot) / last_spot * 100
        if pct > MAX_SPOT_CHANGE_PCT:
            problems.append(f'spot moved {pct:.1f}% since last applied run '
                            f'(C${last_spot:,.0f} -> C${price:,.0f}), limit {MAX_SPOT_CHANGE_PCT:g}%')
    return problems


def check_rows(rows):
    """-> list of variant rows that break the per-run change cap or price ceiling."""
    bad = []
    for r in rows:
        old, new = float(r['old_price']), float(r['new_price'])
        if new > MAX_VARIANT_PRICE_CAD:
            bad.append((r, f'new price ${new:,.0f} above ceiling ${MAX_VARIANT_PRICE_CAD:,.0f}'))
        elif old > 0 and abs(new - old) > old * MAX_VARIANT_CHANGE_PCT / 100 + ROUNDING_SLACK_CAD:
            bad.append((r, f'moves {(new - old) / old * 100:+.1f}% (limit {MAX_VARIANT_CHANGE_PCT:g}%)'))
    return bad


def last_applied_spot(out_dir, max_age_days=3):
    """Spot from the newest reprice manifest in out_dir written in the last
    max_age_days days, or None (older runs are not a fair daily comparison)."""
    try:
        names = sorted(n for n in os.listdir(out_dir)
                       if re.fullmatch(r'reprice-manifest-\d{4}-\d{2}-\d{2}\.json', n))
    except OSError:
        return None
    for name in reversed(names):
        if (date.today() - date.fromisoformat(name[17:27])).days > max_age_days:
            break
        try:
            with open(os.path.join(out_dir, name)) as f:
                spot = json.load(f).get('spot_cad_oz')
            if spot:
                return float(spot)
        except (OSError, ValueError):
            continue
    return None


def fetch_spot_cad():
    req = urllib.request.Request('https://api.gold-api.com/price/XAU/CAD',
                                 headers={'User-Agent': 'styx-reprice'})
    with urllib.request.urlopen(req, timeout=10) as r:
        price = float(json.loads(r.read())['price'])
    if not (SPOT_MIN_CAD <= price <= SPOT_MAX_CAD):
        raise ValueError(f'implausible CAD spot {price}')
    return price


SPOT_CAD = None
try:
    SPOT_CAD = fetch_spot_cad()
    RATE_CAD, RATES_SOURCE = shiny_rates_cad(SPOT_CAD), f'live (spot C${SPOT_CAD:,.0f}/oz)'
except Exception as e:  # importers (tracker scripts) still work; main() refuses --apply
    RATE_CAD = shiny_rates_cad(FROZEN_SPOT_CAD)
    RATES_SOURCE = f'FROZEN spot C${FROZEN_SPOT_CAD:,} (spot fetch failed: {e})'

# Tiered markup (Hagop, 2026-06-26): taper the margin on high gold-value chains
# instead of a flat 1.6x. Applied as MARGINAL brackets on gold value (weight x
# rate), tax-bracket style, so retail stays strictly monotonic — a heavier chain
# can never end up cheaper than a lighter one at a tier boundary.
MARKUP_TIERS = [           # (upper bound of gold value CAD, markup on that slice)
    (1000,          1.60),
    (3000,          1.55),
    (6000,          1.50),
    (float('inf'),  1.45),
]
MARKUP = 1.60              # entry-tier reference (legacy field); full table in manifest
TOLERANCE_G = 0.5          # vendor vs stored weight mismatch worth flagging


def charm(usd: float) -> int:
    """$6,073 -> $6,069; $195 -> $199; tiny prices round to the dollar."""
    if usd < 20:
        return max(round(usd), 1)
    return int(round(usd / 10) * 10 - 1)


def retail_from_goldvalue(gv: float) -> float:
    """Marginal tiered markup on gold value -> retail (pre charm-round)."""
    total, lo = 0.0, 0.0
    for hi, mk in MARKUP_TIERS:
        if gv <= lo:
            break
        total += (min(gv, hi) - lo) * mk
        lo = hi
    return total


def shiny_category(karat_cat: str, vendor_cats=None) -> str:
    """Shiny's own pricing category for this product, else the karat fallback.
    Products tagged with two (e.g. 10k + 14k adjustables) take the one whose
    purity matches the variant's karat."""
    fallback = FALLBACK_CATEGORY[karat_cat]
    known = [c for c in (vendor_cats or []) if c in SHINY_FORMULA]
    if len(known) > 1:
        want = SHINY_FORMULA[fallback][0]
        known = [c for c in known if SHINY_FORMULA[c][0] == want] or known
    return known[0] if known else fallback


def price_for(weight_g: float, category: str, vendor_cats=None) -> int:
    """`category` is our karat bucket (10k/14k/18k/hollow); `vendor_cats` the
    product's Shiny pricing categories when known."""
    return charm(retail_from_goldvalue(weight_g * RATE_CAD[shiny_category(category, vendor_cats)]))


# ── env / clients ───────────────────────────────────────────────────────────
DRY = '--apply' not in sys.argv
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
WC_API = 'https://shinyjewellers.com/api'
RUN_TAG = f"repriced-{date.today():%Y-%m}"

# Credentials: environment first (GitHub Action), then tools/reprice/.env
# (local, gitignored). Audit S-9: the Admin token should NOT live in the
# repo-root .env, which `shopify hydrogen dev` / `env push` load into the
# storefront worker. The root .env is still read as a last resort, with a
# warning, until the token is moved.
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, '..', '..'))
DOMAIN = os.environ.get('PUBLIC_STORE_DOMAIN')
TOKEN = os.environ.get('SHOPIFY_ADMIN_TOKEN')


def _read_env_file(path):
    vals = {}
    with open(path) as f:
        for line in f:
            line = line.strip()
            for key in ('PUBLIC_STORE_DOMAIN', 'SHOPIFY_ADMIN_TOKEN'):
                if line.startswith(key + '='):
                    vals[key] = line.split('=', 1)[1].strip().strip('"').strip("'")
    return vals


for _env, _legacy in ((os.path.join(SCRIPT_DIR, '.env'), False),
                      (os.path.join(REPO_ROOT, '.env'), True)):
    if TOKEN or not os.path.exists(_env):
        continue
    _vals = _read_env_file(_env)
    DOMAIN = DOMAIN or _vals.get('PUBLIC_STORE_DOMAIN')
    TOKEN = _vals.get('SHOPIFY_ADMIN_TOKEN')
    if TOKEN and _legacy:
        print("WARNING: SHOPIFY_ADMIN_TOKEN read from the repo-root .env; move it to "
              "tools/reprice/.env so the storefront never loads it.", file=sys.stderr)
DOMAIN = DOMAIN or 'styxgold.myshopify.com'
if not TOKEN:
    sys.exit("ERROR: Missing SHOPIFY_ADMIN_TOKEN (env var or tools/reprice/.env)")
# Run artefacts (CSV + manifest) go to scripts/ locally (gitignored) or REPRICE_OUT.
OUT_DIR = os.environ.get('REPRICE_OUT') or (
    os.path.join(REPO_ROOT, 'scripts') if os.path.isdir(os.path.join(REPO_ROOT, 'scripts')) else SCRIPT_DIR)

def gql(query, variables=None):
    payload = {"query": query}
    if variables:
        payload["variables"] = variables
    req = urllib.request.Request(
        f"https://{DOMAIN}/admin/api/2024-10/graphql.json",
        json.dumps(payload).encode(),
        {"X-Shopify-Access-Token": TOKEN, "Content-Type": "application/json"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                resp = json.loads(r.read())
            if "errors" in resp:
                print(f"  GQL ERROR: {resp['errors']}")
            cost = resp.get("extensions", {}).get("cost", {}).get("throttleStatus", {})
            if cost.get("currentlyAvailable", 1000) < 100:
                time.sleep(2)
            return resp
        except Exception:
            if attempt < 2:
                time.sleep(2)
            else:
                raise


def parse_length(s):
    """'18"', '18 inches', '8.5"', '20 + 2 ext' -> inches as float, else None."""
    s = str(s or '').strip().lower()
    s = re.sub(r'with.*', '', s).strip()
    s = re.sub(r'inch(es)?$', '', s).strip().replace('"', '').replace('”', '').replace("'", '')
    m = re.match(r'([\d.]+)\s*\+\s*\d+', s) or re.match(r'([\d.]+)', s)
    try:
        return float(m.group(1)) if m else None
    except Exception:
        return None


# ── Shopify ─────────────────────────────────────────────────────────────────
def fetch_shopify():
    products, cursor = [], None
    while True:
        after = f', after: "{cursor}"' if cursor else ''
        q = f'''{{
          products(first: 40{after}) {{
            edges {{ cursor node {{
              id title tags status
              karat: metafield(namespace: "chain", key: "karat") {{ value }}
              construction: metafield(namespace: "chain", key: "construction") {{ value }}
              variants(first: 100) {{ edges {{ node {{
                id sku price
                selectedOptions {{ name value }}
                vendorSku: metafield(namespace: "vendor", key: "sku") {{ value }}
                inventoryItem {{ measurement {{ weight {{ value unit }} }} }}
              }} }} }}
            }} }}
            pageInfo {{ hasNextPage }}
          }}
        }}'''
        data = gql(q)
        edges = data['data']['products']['edges']
        for e in edges:
            n = e['node']
            n['variants'] = [v['node'] for v in n['variants']['edges']]
            products.append(n)
            cursor = e['cursor']
        if not data['data']['products']['pageInfo']['hasNextPage']:
            break
    return products


def stored_weight_g(v):
    w = ((v.get('inventoryItem') or {}).get('measurement') or {}).get('weight') or {}
    val, unit = w.get('value'), (w.get('unit') or 'GRAMS').upper()
    if val in (None, 0, 0.0):
        return None
    val = float(val)
    return round(val * (28.3495 if unit == 'OUNCES' else 453.592 if unit == 'POUNDS'
                        else 1000 if unit == 'KILOGRAMS' else 1), 3)


# ── Vendor (ShinyJewellers WPGraphQL, keyless) ──────────────────────────────
WC_QUERY = '''query($after: String) {
  products(first: 100, after: $after, where: {category: "chains"}) {
    nodes {
      ... on SimpleProduct { name slug sku weight attributes { nodes { name options } } }
      ... on VariableProduct {
        name slug sku weight attributes { nodes { name options } }
        variations(first: 80) {
          nodes { name sku weight attributes { nodes { name value } } }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}'''


def fetch_vendor():
    nodes, after = [], None
    while True:
        req = urllib.request.Request(WC_API, json.dumps(
            {"query": WC_QUERY, "variables": {"after": after}}).encode(),
            {"Content-Type": "application/json",
             "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                           "(KHTML, like Gecko) Chrome/130.0 Safari/537.36",
             "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read())
        prods = (data.get('data') or {}).get('products')
        if not prods:
            break
        nodes += prods['nodes']
        if not prods['pageInfo']['hasNextPage']:
            break
        after = prods['pageInfo']['endCursor']
    return [n for n in nodes if n]


def variation_length(v):
    """Length in inches from a variation's attributes, falling back to its SKU text."""
    for a in (v.get('attributes') or {}).get('nodes', []) or []:
        if 'length' in (a.get('name') or '').lower():
            L = parse_length(a.get('value') or '')
            if L:
                return L
    return parse_length(v.get('sku') or '')   # e.g. '2157A - 26"'


def _grams(w):
    try:
        g = float(str(w).replace(',', '.'))
        return g if g > 0 else None
    except Exception:
        return None


def index_vendor(nodes):
    """{parent_sku: {'weight': g, 'by_length': {...}, 'flat': bool, 'mono': bool}}, plus variation SKUs.
    flat  = every variation reports the parent's weight (vendor never weighed per length)
    mono  = per-length weights increase with length (otherwise the data is garbled,
            e.g. 20"=57g but 22"=47g, and stored weights are trusted instead)."""
    parents, variation_sku = {}, {}
    for n in nodes:
        psku = (n.get('sku') or '').strip()
        if not psku:
            continue
        by_len = {}
        for v in ((n.get('variations') or {}).get('nodes') or []):
            vsku = (v.get('sku') or '').strip()
            g, L = _grams(v.get('weight')), variation_length(v)
            if vsku:
                variation_sku[vsku] = {'parent': psku, 'weight': g, 'length': L}
            if g and L and L not in by_len:
                by_len[L] = g
        pw = _grams(n.get('weight'))
        weights = list(by_len.values())
        flat = len(weights) > 1 and len({round(w, 2) for w in weights}) == 1
        lens = sorted(by_len)
        mono = all(by_len[a] < by_len[b] for a, b in zip(lens, lens[1:])) if len(lens) > 1 else True
        pcats = [o.replace('-', ' ').strip().lower()
                 for a in ((n.get('attributes') or {}).get('nodes') or [])
                 if 'pricing' in (a.get('name') or '').lower()
                 for o in (a.get('options') or [])]
        parents[psku] = {'weight': pw, 'by_length': by_len, 'flat': flat, 'mono': mono,
                         'pricing_cats': pcats}
    return parents, variation_sku


def category_of(product):
    cons = (product.get('construction') or {}).get('value') or ''
    title = product.get('title') or ''
    if 'hollow' in cons.lower() or 'hollow' in title.lower():
        return 'hollow'
    karat = (product.get('karat') or {}).get('value') or ''
    m = re.search(r'(\d+)', str(karat)) or re.search(r'(\d+)\s*[kK]\b', title)
    if m and f"{m.group(1)}k" in FALLBACK_CATEGORY:
        return f"{m.group(1)}k"
    return None


def resolve_weight(vsku, L, stored, parents, variation_sku):
    """-> (weight_g, source, flag). Vendor exact length wins unless its data is
    flat / non-monotonic / points at another length; then the stored weight wins."""
    flag = ''
    var = variation_sku.get(vsku)
    parent = parents.get(var['parent']) if var else parents.get(vsku)
    if var and var['length'] and L and abs(var['length'] - L) > 0.01:
        # vendor.sku maps to a variation of a different length → never trust it
        if stored:
            return stored, 'stored (sku-length-mismatch)', f'vendor.sku {vsku} is the {var["length"]:g}" variation'
        return None, '', f'vendor.sku {vsku} is the {var["length"]:g}" variation and no stored weight'
    if parent and parent['flat'] and stored:
        return stored, 'stored (vendor-flat)', 'vendor lists one weight for every length'
    if parent and not parent['mono'] and stored:
        return stored, 'stored (vendor-nonmono)', 'vendor per-length weights non-monotonic — verify with vendor'
    vendor_w, src = None, ''
    if var and var['weight'] and (not L or not var['length'] or abs(var['length'] - L) <= 0.01):
        vendor_w, src = var['weight'], 'vendor-exact'
    elif parent and L and L in parent['by_length']:
        vendor_w, src = parent['by_length'][L], 'vendor-length'
    # Shopify weights are Patil's scale readings (sync-tracker-stock.py /
    # apply-photo-truth.py), so a stored weight always wins; the vendor weight
    # only fills gaps, and disagreements are flagged for review.
    if stored:
        if vendor_w and abs(vendor_w - stored) > TOLERANCE_G:
            flag = f'weight drift: vendor {vendor_w:g}g vs stored {stored:g}g (stored used)'
        return stored, 'shopify-stored', flag
    if vendor_w:
        return vendor_w, src, flag
    return None, '', 'no weight (vendor has none, nothing stored)'


# ── main ────────────────────────────────────────────────────────────────────
def main():
    print(f"{'DRY RUN' if DRY else 'APPLY'} — {DOMAIN}")
    print(f"Rates CAD/g (Shiny formula), {RATES_SOURCE}: " +
          " | ".join(f"{k} ${v}" for k, v in RATE_CAD.items()))
    shop_ccy = (gql('{ shop { currencyCode } }').get('data') or {}).get('shop', {}).get('currencyCode')
    print(f"Store currency: {shop_ccy}")
    if not DRY and shop_ccy != 'CAD':
        sys.exit("REFUSING --apply: rates are CAD but the store currency is "
                 f"{shop_ccy}. Switch the store to CAD first.")
    if not DRY and SPOT_CAD is None:
        sys.exit("REFUSING --apply: live CAD spot unavailable, rates would be frozen.")
    spot_problems = check_spot(SPOT_CAD, last_applied_spot(OUT_DIR)) if SPOT_CAD else []
    for msg in spot_problems:
        print(f"GUARD: {msg}")
    if not DRY and spot_problems:
        sys.exit("REFUSING --apply: spot failed the sanity guard (see GUARD lines).")
    print("Markup tiers: " + ", ".join(f"≤${hi:,.0f} ×{mk}" if hi != float('inf') else f">×{mk}"
                                       for hi, mk in MARKUP_TIERS))
    products = fetch_shopify()
    print(f"Shopify: {len(products)} products")
    try:
        parents, variation_sku = index_vendor(fetch_vendor())
        print(f"Vendor: {len(parents)} parents, {len(variation_sku)} variations")
    except Exception as e:
        parents, variation_sku = {}, {}
        print(f"WARNING: vendor fetch failed ({e}); pricing from stored weights only")

    rows, plan, exceptions, by_src = [], {}, [], {}
    for p in products:
        cat = category_of(p)
        for v in p['variants']:
            opts = {o['name'].lower(): o['value'] for o in v.get('selectedOptions') or []}
            L = parse_length(opts.get('length'))
            vsku = ((v.get('vendorSku') or {}).get('value') or '').strip()
            cur = float(v.get('price') or 0)
            if cur == 0:
                exceptions.append({'product': p['title'], 'variant_sku': v.get('sku') or '', 'vendor_sku': vsku,
                                   'length': L, 'reason': 'price 0 (vendor-discontinued, left zeroed)'})
                continue
            if not cat:
                exceptions.append({'product': p['title'], 'variant_sku': v.get('sku') or '', 'vendor_sku': vsku,
                                   'length': L, 'reason': 'no karat / construction → no rate'})
                continue
            stored = stored_weight_g(v)
            w, src, flag = resolve_weight(vsku, L, stored, parents, variation_sku)
            if not w:
                exceptions.append({'product': p['title'], 'variant_sku': v.get('sku') or '', 'vendor_sku': vsku,
                                   'length': L, 'reason': flag or 'no weight'})
                continue
            var = variation_sku.get(vsku)
            parent = parents.get(var['parent']) if var else parents.get(vsku)
            vcats = (parent or {}).get('pricing_cats')
            scat = shiny_category(cat, vcats)
            new = price_for(w, cat, vcats)
            by_src[src] = by_src.get(src, 0) + 1
            rows.append({'product': p['title'], 'variant_sku': v.get('sku') or '', 'vendor_sku': vsku,
                         'category': scat, 'length': L, 'weight_g': w, 'weight_source': src,
                         'old_price': cur, 'new_price': new, 'delta': round(new - cur, 2), 'flag': flag})
            if new != cur:
                plan.setdefault(p['id'], []).append({'id': v['id'], 'price': f"{new:.2f}"})

    rows.sort(key=lambda r: (r['product'], r['length'] or 0, r['variant_sku']))
    out_csv = os.path.join(OUT_DIR, f"reprice-run-{date.today()}.csv")
    with open(out_csv, 'w', newline='') as f:
        wtr = csv.DictWriter(f, fieldnames=['product', 'variant_sku', 'vendor_sku', 'category', 'length',
                                            'weight_g', 'weight_source', 'old_price', 'new_price', 'delta', 'flag'])
        wtr.writeheader()
        wtr.writerows(rows)

    changed = [r for r in rows if r['delta']]
    drift = [r for r in rows if r['flag']]
    print(f"\nPriced {len(rows)} variants; {len(changed)} change on {len(plan)} products; "
          f"{len(exceptions)} exceptions; {len(drift)} weight flags")
    print("Weight sources: " + ", ".join(f"{k} {n}" for k, n in sorted(by_src.items(), key=lambda x: -x[1])))
    if changed:
        up = sum(1 for r in changed if r['delta'] > 0)
        print(f"  {up} up, {len(changed) - up} down; biggest moves:")
        for r in sorted(changed, key=lambda r: -abs(r['delta']))[:8]:
            print(f"    {r['product']} {r['variant_sku']}: ${r['old_price']:,.0f} → ${r['new_price']:,} ({r['delta']:+,.0f})")
    for e in exceptions[:12]:
        print(f"  skip: {e['product']} {e['variant_sku']}: {e['reason']}")
    if len(exceptions) > 12:
        print(f"  … {len(exceptions) - 12} more exceptions in the manifest")
    print(f"CSV: {out_csv}")

    bad = check_rows(changed)
    if bad:
        print(f"\nGUARD: {len(bad)} variant(s) break the per-run cap:")
        for r, why in bad[:12]:
            print(f"    {r['product']} {r['variant_sku']}: ${r['old_price']:,.0f} → ${r['new_price']:,} {why}")
    if DRY:
        if bad:
            print("\nDRY RUN — an --apply run would be REFUSED by the guard above.")
        print("\nDRY RUN — nothing written. Re-run with --apply to push prices + tags.")
        return
    if bad:
        sys.exit("REFUSING --apply: price changes exceed the per-run cap; nothing written. "
                 "Review the CSV; for a deliberate move set REPRICE_MAX_CHANGE_PCT.")

    PRICE_MUT = '''mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        userErrors { field message } } }'''
    TAG_MUT = '''mutation($id: ID!, $tags: [String!]!) {
      tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }'''
    errors = 0
    for i, (pid, variants) in enumerate(plan.items(), 1):
        r = gql(PRICE_MUT, {'productId': pid, 'variants': variants})
        ue = ((r.get('data') or {}).get('productVariantsBulkUpdate') or {}).get('userErrors') or []
        if ue:
            errors += 1
            print(f"  ERROR {pid}: {ue}")
            continue
        r = gql(TAG_MUT, {'id': pid, 'tags': [RUN_TAG]})
        ue = ((r.get('data') or {}).get('tagsAdd') or {}).get('userErrors') or []
        if ue:
            print(f"  tag error {pid}: {ue}")
        if i % 10 == 0:
            print(f"  {i}/{len(plan)} products updated")
            time.sleep(0.5)

    manifest = {
        'date': str(date.today()), 'tag': RUN_TAG,
        'currency': 'CAD', 'rates_cad_per_g': RATE_CAD, 'rates_source': RATES_SOURCE,
        'spot_cad_oz': SPOT_CAD, 'shiny_formula': SHINY_FORMULA, 'shiny_gold_premium': SHINY_GOLD_PREMIUM,
        'markup_tiers': [[None if hi == float('inf') else hi, mk] for hi, mk in MARKUP_TIERS],
        'variants_priced': len(rows), 'variants_changed': len(changed),
        'products_touched': len(plan), 'errors': errors, 'weight_sources': by_src,
        'weight_drift_flags': len(drift), 'exceptions': exceptions,
    }
    mpath = os.path.join(OUT_DIR, f"reprice-manifest-{date.today()}.json")
    with open(mpath, 'w') as f:
        json.dump(manifest, f, indent=2)
    print(f"\nDONE — products tagged '{RUN_TAG}', manifest: {mpath}")


if __name__ == '__main__':
    main()
