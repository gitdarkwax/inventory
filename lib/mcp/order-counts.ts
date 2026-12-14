/**
 * Read-only order counts for ProductionBot and the connector: how many orders that contain one SKU were placed in an
 * order-date window, split by fulfillment status. It asks Shopify only for counts (ordersCount), never for an order,
 * a customer or anything personal. Edited orders keep their original order date (created_at), so an order stays in
 * the window it was placed in.
 */

import { LOOKUP_API_VERSION } from './shopify-lookup';

export const TZ = 'America/Los_Angeles';

/** UTC offset of Pacific time at a UTC instant, in minutes (e.g. -480 in winter). */
function ptOffsetMinutes(utcMs: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - utcMs) / 60000);
}

/**
 * A moment as a UTC ISO string. Accepts an ISO time with an offset or Z (used as is), or a Pacific wall-clock time:
 * "2026-11-14", "2026-11-14 10:19", "2026-11-14T10:19:40". Returns null for anything else.
 */
export function toUtcIso(input: string): string | null {
  const s = input.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString().replace('.000Z', 'Z') : null;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59 || +se > 59) return null;
  const wall = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  let utc = wall - ptOffsetMinutes(wall) * 60000;
  utc = wall - ptOffsetMinutes(utc) * 60000; // second pass settles the day the clocks change
  return new Date(utc).toISOString().replace('.000Z', 'Z');
}

export function toPacific(utcIso: string): string {
  return new Date(utcIso).toLocaleString('en-US', {
    timeZone: TZ, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
  }) + ' PT';
}

const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/;

export const COUNT_BUCKETS = ['placed', 'cancelled', 'unshipped', 'partly_shipped', 'shipped', 'on_hold'] as const;

/** The Shopify search strings for each count. Only a checked SKU and two UTC times go into them. */
export function buildCountQueries(sku: string, fromUtc: string | null, beforeUtc: string | null): Record<(typeof COUNT_BUCKETS)[number], string> {
  if (!SKU_RE.test(sku)) throw new Error('Give one SKU, e.g. ECFLD-BK.');
  const base = [`sku:${sku.toUpperCase()}`];
  if (fromUtc) base.push(`created_at:>='${fromUtc}'`);
  if (beforeUtc) base.push(`created_at:<'${beforeUtc}'`);
  const b = base.join(' ');
  return {
    placed: b,
    cancelled: `${b} status:cancelled`,
    unshipped: `${b} -status:cancelled fulfillment_status:unshipped`,
    partly_shipped: `${b} -status:cancelled fulfillment_status:partial`,
    shipped: `${b} -status:cancelled fulfillment_status:shipped`,
    on_hold: `${b} -status:cancelled fulfillment_status:on_hold`,
  };
}

export function buildCountsQuery(queries: Record<string, string>): string {
  const fields = Object.entries(queries)
    .map(([k, q]) => `  ${k}: ordersCount(query: ${JSON.stringify(q)}, limit: null) { count precision }`)
    .join('\n');
  return `query OrderCounts {\n${fields}\n}`;
}

export async function countOrders(
  args: { sku: string; ordered_from?: string; ordered_before?: string },
  fetchImpl: typeof fetch = fetch,
  env = process.env,
) {
  const from = args.ordered_from ? toUtcIso(args.ordered_from) : null;
  const before = args.ordered_before ? toUtcIso(args.ordered_before) : null;
  if (args.ordered_from && !from) throw new Error('ordered_from: use "YYYY-MM-DD HH:mm" (Pacific) or an ISO time with an offset.');
  if (args.ordered_before && !before) throw new Error('ordered_before: use "YYYY-MM-DD HH:mm" (Pacific) or an ISO time with an offset.');
  if (from && before && from >= before) throw new Error('ordered_from must be earlier than ordered_before.');
  const queries = buildCountQueries(args.sku, from, before);
  const shop = env.SHOPIFY_SHOP_DOMAIN;
  const token = env.SHOPIFY_ACCESS_TOKEN;
  if (!shop || !token) throw new Error('Shopify is not configured for the inventory app.');
  const r = await fetchImpl(`https://${shop}/admin/api/${LOOKUP_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: buildCountsQuery(queries) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`Shopify order count failed (${r.status}).`);
  const body = await r.json();
  if (body.errors) {
    const denied = JSON.stringify(body.errors).match(/access ?denied|read_orders|scope/i);
    throw new Error(denied ? 'Shopify refused the order count: the inventory app is not allowed to read orders (read_orders).'
      : 'Shopify order count failed (query error).');
  }
  const d = body.data ?? {};
  const n = (k: string) => Number(d[k]?.count ?? 0);
  const exact = COUNT_BUCKETS.every((k) => d[k]?.precision === 'EXACT');
  const placed = n('placed');
  const cancelled = n('cancelled');
  const unshipped = n('unshipped');
  const partly = n('partly_shipped');
  const shipped = n('shipped');
  const onHold = n('on_hold');
  return {
    source: 'Shopify, live (order counts only)',
    sku: args.sku.toUpperCase(),
    window: {
      from: from ? { utc: from, pacific: toPacific(from) } : 'any time',
      before: before ? { utc: before, pacific: toPacific(before) } : 'now',
      by: 'original order date (edits do not move an order)',
    },
    orders: {
      placed,
      cancelled,
      not_cancelled: placed - cancelled,
      not_yet_shipped: unshipped,
      partly_shipped: partly,
      shipped,
      on_hold: onHold,
      other: placed - cancelled - unshipped - partly - shipped - onHold,
    },
    exact,
    note:
      'Counts are orders that contain this SKU, not units. Fulfillment status is for the whole order: "partly_shipped" means ' +
      'some items on it shipped, which may or may not include this SKU. "on_hold" orders are held from fulfillment and not shipped; "other" should be 0. ' +
      'Shopify only lets the app read the last 60 days of orders unless it has read_all_orders.',
  };
}
