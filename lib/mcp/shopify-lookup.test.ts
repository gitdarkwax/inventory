import { describe, expect, it } from 'vitest';
import { buildLookupQuery, shapeLookup, shopifyLookup, LOOKUP_QUERY } from './shopify-lookup';
import { isSellableStatus } from '../shopify';

describe('buildLookupQuery', () => {
  it('treats one SKU-looking word as a SKU prefix', () => {
    expect(buildLookupQuery('TMPFLD-CL')).toBe('sku:TMPFLD-CL*');
    expect(buildLookupQuery('ECFLD')).toBe('sku:ECFLD*');
  });
  it('matches other words against titles, all required', () => {
    expect(buildLookupQuery('temporary duo')).toBe('title:*temporary* AND title:*duo*');
  });
  it('strips search syntax so the query cannot be widened', () => {
    expect(buildLookupQuery('duo) OR (status:archived')).toBe('title:*duo* AND title:*OR* AND title:*statusarchived*');
    expect(buildLookupQuery('  ')).toBeNull();
  });
});

describe('shapeLookup', () => {
  it('totals the locations and keeps only locations with stock or orders', () => {
    const rows = shapeLookup({
      productVariants: {
        nodes: [{
          sku: 'TMPFLD-CL', title: 'Default Title',
          product: { title: 'Temporary Case for iPhone Duo', status: 'UNLISTED', tags: ['inventoried', 'temporary-case'] },
          inventoryItem: {
            tracked: true,
            inventoryLevels: { nodes: [
              { location: { name: 'New LA Office' }, quantities: [
                { name: 'available', quantity: -1204 }, { name: 'committed', quantity: 1240 },
                { name: 'on_hand', quantity: 36 }, { name: 'incoming', quantity: 0 },
              ] },
              { location: { name: 'China Warehouse' }, quantities: [{ name: 'available', quantity: 0 }] },
            ] },
          },
        }],
      },
    });
    expect(rows).toEqual([{
      sku: 'TMPFLD-CL', product: 'Temporary Case for iPhone Duo', variant: 'Default Title', status: 'unlisted',
      inInventoryApp: true, tracked: true,
      totals: { available: -1204, committed: 1240, on_hand: 36, incoming: 0 },
      locations: [{ location: 'New LA Office', available: -1204, committed: 1240, on_hand: 36, incoming: 0 }],
    }]);
  });
});

describe('shopifyLookup', () => {
  it('asks only for products and inventory, never orders or customers', async () => {
    let sent = '';
    const fake = (async (_url: string, init: RequestInit) => {
      sent = String(init.body);
      return new Response(JSON.stringify({ data: { productVariants: { nodes: [] } } }));
    }) as unknown as typeof fetch;
    const r = await shopifyLookup('TMPFLD-CL', fake, { SHOPIFY_SHOP_DOMAIN: 'x.myshopify.com', SHOPIFY_ACCESS_TOKEN: 't' } as unknown as NodeJS.ProcessEnv);
    expect(r.count).toBe(0);
    expect(JSON.parse(sent).variables).toEqual({ q: 'sku:TMPFLD-CL*' });
    expect(LOOKUP_QUERY).not.toMatch(/\b(orders?|customers?|email|phone|address)\b/i);
  });
});

describe('isSellableStatus', () => {
  it('keeps active and unlisted, drops archived and draft', () => {
    expect(['active', 'unlisted', 'ACTIVE', 'UNLISTED'].every(isSellableStatus)).toBe(true);
    expect(['archived', 'draft'].some(isSellableStatus)).toBe(false);
  });
});
