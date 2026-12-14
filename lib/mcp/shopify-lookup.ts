/**
 * Live, read-only Shopify look-up for products and stock that the hourly snapshot leaves out
 * (products without the "inventoried" tag, drafts, newly added SKUs).
 *
 * It reads products, variants and inventory levels only: never orders, customers or anything personal.
 * "committed" is the number of units on open (unfulfilled) orders at a location.
 */

export const LOOKUP_API_VERSION = '2026-01';

const QUANTITIES = ['available', 'committed', 'on_hand', 'incoming'] as const;

/** A Shopify search string for the words given: a SKU-looking word matches SKUs, other words match titles. */
export function buildLookupQuery(text: string): string | null {
  const words = text
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z0-9\-_.]/g, ''))
    .filter((w) => w.length >= 2)
    .slice(0, 4);
  if (!words.length) return null;
  const skuLike = (w: string) => /\d/.test(w) || /-/.test(w) || (w === w.toUpperCase() && w.length >= 3);
  if (words.length === 1 && skuLike(words[0])) return `sku:${words[0]}*`;
  return words.map((w) => `title:*${w}*`).join(' AND ');
}

export const LOOKUP_QUERY = `query Lookup($q: String!) {
  productVariants(first: 25, query: $q) {
    nodes {
      sku
      title
      product { title status tags }
      inventoryItem {
        tracked
        inventoryLevels(first: 10) {
          nodes { location { name } quantities(names: ["available", "committed", "on_hand", "incoming"]) { name quantity } }
        }
      }
    }
  }
}`;

type Qty = { name: string; quantity: number };
type VariantNode = {
  sku?: string | null;
  title?: string | null;
  product?: { title?: string; status?: string; tags?: string[] } | null;
  inventoryItem?: {
    tracked?: boolean;
    inventoryLevels?: { nodes?: { location?: { name?: string }; quantities?: Qty[] }[] };
  } | null;
};

export type LookupRow = {
  sku: string;
  product: string;
  variant: string;
  status: string;
  inInventoryApp: boolean;
  tracked: boolean;
  totals: Record<(typeof QUANTITIES)[number], number>;
  locations: { location: string; available: number; committed: number; on_hand: number; incoming: number }[];
};

/** Shapes the GraphQL answer; locations with nothing at all are left out. */
export function shapeLookup(data: { productVariants?: { nodes?: VariantNode[] } } | null | undefined): LookupRow[] {
  return (data?.productVariants?.nodes ?? []).map((v) => {
    const locations = (v.inventoryItem?.inventoryLevels?.nodes ?? []).map((l) => {
      const q = Object.fromEntries((l.quantities ?? []).map((x) => [x.name, x.quantity]));
      return {
        location: l.location?.name ?? '?',
        available: q.available ?? 0,
        committed: q.committed ?? 0,
        on_hand: q.on_hand ?? 0,
        incoming: q.incoming ?? 0,
      };
    });
    const totals = Object.fromEntries(QUANTITIES.map((k) => [k, locations.reduce((n, l) => n + l[k], 0)])) as LookupRow['totals'];
    const tags = (v.product?.tags ?? []).map((t) => t.toLowerCase());
    return {
      sku: v.sku ?? '',
      product: v.product?.title ?? '',
      variant: v.title ?? '',
      status: (v.product?.status ?? '').toLowerCase(),
      inInventoryApp: tags.includes('inventoried'),
      tracked: !!v.inventoryItem?.tracked,
      totals,
      locations: locations.filter((l) => l.available || l.committed || l.on_hand || l.incoming),
    };
  });
}

export async function shopifyLookup(text: string, fetchImpl: typeof fetch = fetch, env = process.env) {
  const q = buildLookupQuery(text);
  if (!q) throw new Error('Give a SKU or one to four words from the product name.');
  const shop = env.SHOPIFY_SHOP_DOMAIN;
  const token = env.SHOPIFY_ACCESS_TOKEN;
  if (!shop || !token) throw new Error('Shopify is not configured for the inventory app.');
  const r = await fetchImpl(`https://${shop}/admin/api/${LOOKUP_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: LOOKUP_QUERY, variables: { q } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Shopify look-up failed (${r.status}).`);
  const body = await r.json();
  if (body.errors) throw new Error('Shopify look-up failed (query error).');
  const rows = shapeLookup(body.data);
  return {
    searched: q,
    source: 'Shopify, live (products and stock only)',
    note: 'committed = units on open, unfulfilled orders. available = on hand minus committed (negative means oversold).',
    count: rows.length,
    results: rows,
  };
}
