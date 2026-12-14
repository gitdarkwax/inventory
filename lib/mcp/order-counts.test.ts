import { describe, expect, it } from 'vitest';
import { buildCountQueries, buildCountsQuery, countOrders, toUtcIso } from './order-counts';

describe('toUtcIso', () => {
  it('reads Pacific wall-clock times, winter and summer', () => {
    expect(toUtcIso('2026-11-14 10:19:40')).toBe('2026-11-14T18:19:40Z');
    expect(toUtcIso('2026-12-01 08:48')).toBe('2026-12-01T16:48:00Z');
    expect(toUtcIso('2026-07-01')).toBe('2026-07-01T07:00:00Z');
    expect(toUtcIso('2026-11-01 12:00')).toBe('2026-11-01T20:00:00Z'); // the day the clocks go back
  });
  it('keeps times that already have an offset', () => {
    expect(toUtcIso('2026-11-14T10:19:40-08:00')).toBe('2026-11-14T18:19:40Z');
    expect(toUtcIso('2026-11-14T18:19:40Z')).toBe('2026-11-14T18:19:40Z');
  });
  it('refuses anything else', () => {
    expect(toUtcIso("2026-11-14' OR status:any")).toBeNull();
    expect(toUtcIso('Nov 14')).toBeNull();
    expect(toUtcIso('2026-13-01')).toBeNull();
  });
});

describe('buildCountQueries', () => {
  it('builds one search per bucket from a checked SKU and two UTC times', () => {
    const q = buildCountQueries('ecfld-bk', '2026-11-14T18:19:40Z', '2026-12-01T16:48:00Z');
    expect(q.placed).toBe("sku:ECFLD-BK created_at:>='2026-11-14T18:19:40Z' created_at:<'2026-12-01T16:48:00Z'");
    expect(q.unshipped).toMatch(/-status:cancelled fulfillment_status:unshipped$/);
  });
  it('refuses a SKU that could widen the search', () => {
    expect(() => buildCountQueries('ECFLD-BK OR status:any', null, null)).toThrow();
    expect(() => buildCountQueries("x'", null, null)).toThrow();
  });
  it('asks Shopify for counts only, never orders or customers', () => {
    const gql = buildCountsQuery(buildCountQueries('ECFLD-BK', null, null));
    expect(gql).toMatch(/ordersCount/);
    expect(gql.replace(/ordersCount/g, '')).not.toMatch(/\b(orders?|customers?|email|phone|address|lineItems)\b/i);
  });
});

describe('countOrders', () => {
  const env = { SHOPIFY_SHOP_DOMAIN: 'x.myshopify.com', SHOPIFY_ACCESS_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
  it('splits the orders by status', async () => {
    const c = (count: number) => ({ count, precision: 'EXACT' });
    const fake = (async () => new Response(JSON.stringify({ data: {
      placed: c(5665), cancelled: c(563), unshipped: c(4455), partly_shipped: c(23), shipped: c(604), on_hold: c(20),
    } }))) as unknown as typeof fetch;
    const r = await countOrders({ sku: 'ECFLD-BK', ordered_from: '2026-11-14 10:19:40', ordered_before: '2026-12-01 08:48' }, fake, env);
    expect(r.orders).toEqual({ placed: 5665, cancelled: 563, not_cancelled: 5102, not_yet_shipped: 4455, partly_shipped: 23, shipped: 604, on_hold: 20, other: 0 });
    expect(r.exact).toBe(true);
    expect(r.window.from).toEqual({ utc: '2026-11-14T18:19:40Z', pacific: 'Nov 14, 2026, 10:19:40 AM PT' });
  });
  it('says plainly when the app may not read orders', async () => {
    const fake = (async () => new Response(JSON.stringify({ errors: [{ message: 'Access denied for ordersCount field. Required access: `read_orders` access scope.' }] }))) as unknown as typeof fetch;
    await expect(countOrders({ sku: 'ECFLD-BK' }, fake, env)).rejects.toThrow(/read_orders/);
  });
  it('refuses a backwards window', async () => {
    await expect(countOrders({ sku: 'ECFLD-BK', ordered_from: '2026-12-01', ordered_before: '2026-11-01' }, fetch, env)).rejects.toThrow(/earlier/);
  });
});
