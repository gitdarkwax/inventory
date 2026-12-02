/**
 * Incoming (Air/Sea in transit) is worked out from the transfer log.
 *
 * It used to be a second copy inside the inventory cache file, and a refresh
 * saving that file while a delivery was logged put delivered stock back as
 * incoming (ECFLD-BK 2026-12-01: T0601 300 + the last 50 of T0596).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { buildIncomingFromTransfers } from '@/lib/incoming';
import type { Transfer, TransferItem } from '@/lib/transfers';

const authMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({
  auth: authMock,
  canWrite: (email: string | null | undefined) => email === 'writer@example.com',
}));

const transfersData = vi.hoisted(() => ({ transfers: [] as unknown[] }));
vi.mock('@/lib/transfers', () => ({
  TransfersService: {
    loadTransfers: async () => ({ transfers: transfersData.transfers, lastUpdated: '' }),
  },
}));

const saveCacheMock = vi.hoisted(() => vi.fn());
const staleCache = vi.hoisted(() => ({
  inventory: { totalSKUs: 0, inventory: [], locationDetails: {}, locations: [], locationIds: {} },
  forecasting: { forecasting: [] },
  // What the cache file held after the 2026-12-01 overwrite.
  incomingInventory: {
    'LA Office': {
      'ECFLD-BK': {
        inboundAir: 350,
        inboundSea: 0,
        airTransfers: [
          { transferId: 'T0601', quantity: 300, note: null, createdAt: '', expectedArrivalAt: null },
          { transferId: 'T0596', quantity: 50, note: null, createdAt: '', expectedArrivalAt: null },
        ],
        seaTransfers: [],
      },
    },
  },
  lastUpdated: 'x',
}));
vi.mock('@/lib/inventory-cache', () => ({
  InventoryCacheService: class {
    loadCache = async () => staleCache;
    saveCache = saveCacheMock;
  },
}));

import { GET as incomingGET } from '@/app/api/incoming/route';
import { POST as transfersInventoryPOST } from '@/app/api/transfers/inventory/route';

function transfer(overrides: Partial<Transfer> & { id: string; items: TransferItem[] }): Transfer {
  return {
    origin: 'China WH',
    destination: 'LA Office',
    transferType: 'Air Express',
    notes: '',
    status: 'in_transit',
    createdBy: 'Test',
    createdByEmail: '',
    createdAt: '2026-11-26T20:42:14.443Z',
    updatedAt: '',
    ...overrides,
  };
}

const lines = (incoming: ReturnType<typeof buildIncomingFromTransfers>, dest: string, sku: string) => {
  const s = incoming[dest]?.[sku];
  return s && {
    air: s.inboundAir,
    sea: s.inboundSea,
    entries: [...s.airTransfers, ...s.seaTransfers].map((t) => `${t.transferId}:${t.quantity}`),
  };
};

describe('buildIncomingFromTransfers', () => {
  it('counts what is still undelivered on in-transit and partly delivered Air/Sea transfers', () => {
    const incoming = buildIncomingFromTransfers([
      transfer({ id: 'T1', items: [{ sku: 'A', quantity: 100 }], notes: 'boxes', eta: '2026-12-01' }),
      transfer({ id: 'T2', status: 'partial', items: [{ sku: 'A', quantity: 350, receivedQuantity: 300 }] }),
      transfer({ id: 'T3', transferType: 'Sea', destination: 'DTLA WH', items: [{ sku: 'A', quantity: 40 }] }),
    ]);
    expect(lines(incoming, 'LA Office', 'A')).toEqual({ air: 150, sea: 0, entries: ['T1:100', 'T2:50'] });
    expect(lines(incoming, 'DTLA WH', 'A')).toEqual({ air: 0, sea: 40, entries: ['T3:40'] });
    expect(incoming['LA Office'].A.airTransfers[0]).toEqual({
      transferId: 'T1',
      quantity: 100,
      createdAt: '2026-11-26T20:42:14.443Z',
      note: 'boxes',
      expectedArrivalAt: '2026-12-01',
    });
  });

  it('leaves out delivered, cancelled, draft, Immediate and non-SKU transfers', () => {
    const incoming = buildIncomingFromTransfers([
      transfer({ id: 'T0601', status: 'delivered', items: [{ sku: 'ECFLD-BK', quantity: 300, receivedQuantity: 300 }] }),
      transfer({ id: 'T5', status: 'cancelled', items: [{ sku: 'B', quantity: 10 }] }),
      transfer({ id: 'T6', status: 'draft', items: [{ sku: 'B', quantity: 10 }] }),
      transfer({ id: 'T7', transferType: 'Immediate', items: [{ sku: 'B', quantity: 10 }] }),
      transfer({ id: 'T8', isNonSku: true, items: [{ sku: 'Pallet of samples', quantity: 1 }] }),
    ]);
    expect(incoming).toEqual({});
  });

  it('handles the same SKU on several lines of one transfer (T0403: 250 + 50 pallets)', () => {
    const shipped = [{ sku: 'Q2T16RH', quantity: 250 }, { sku: 'Q2T16RH', quantity: 50 }];
    const before = buildIncomingFromTransfers([
      transfer({ id: 'T0176', transferType: 'Sea', destination: 'DTLA WH', items: [{ sku: 'Q2T16RH', quantity: 100 }] }),
      transfer({ id: 'T0403', transferType: 'Sea', destination: 'DTLA WH', items: shipped }),
    ]);
    expect(lines(before, 'DTLA WH', 'Q2T16RH')).toEqual({ air: 0, sea: 400, entries: ['T0176:100', 'T0403:250', 'T0403:50'] });

    // Partly delivered: the first pallet arrived.
    const partial = buildIncomingFromTransfers([
      transfer({ id: 'T0403', transferType: 'Sea', destination: 'DTLA WH', status: 'partial',
        items: [{ ...shipped[0], receivedQuantity: 250 }, shipped[1]] }),
    ]);
    expect(lines(partial, 'DTLA WH', 'Q2T16RH')).toEqual({ air: 0, sea: 50, entries: ['T0403:50'] });
  });

  it('ignores over-received lines instead of going negative', () => {
    const incoming = buildIncomingFromTransfers([
      transfer({ id: 'T9', status: 'partial', items: [{ sku: 'C', quantity: 10, receivedQuantity: 12 }, { sku: 'D', quantity: 5 }] }),
    ]);
    expect(Object.keys(incoming['LA Office'])).toEqual(['D']);
  });
});

describe('/api/incoming and rebuild_incoming read the transfer log', () => {
  const req = (url: string, init?: { method?: string; body?: unknown }) =>
    new NextRequest(`http://localhost${url}`, {
      method: init?.method ?? 'GET',
      headers: { 'content-type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });

  beforeEach(() => {
    authMock.mockResolvedValue({ user: { name: 'Writer', email: 'writer@example.com' } });
    vi.stubEnv('SHOPIFY_SHOP_DOMAIN', 'test.myshopify.com');
    vi.stubEnv('SHOPIFY_ACCESS_TOKEN', 'test-token');
    saveCacheMock.mockReset();
    transfersData.transfers = [
      transfer({ id: 'T0601', status: 'delivered', items: [{ sku: 'ECFLD-BK', quantity: 300, receivedQuantity: 300 }] }),
      transfer({ id: 'T0596', status: 'delivered', items: [{ sku: 'ECFLD-BK', quantity: 350, receivedQuantity: 350 }] }),
      transfer({ id: 'T0610', items: [{ sku: 'MBC16-BK', quantity: 200 }], eta: '2026-12-05' }),
    ];
  });

  it('a stale copy in the cache file no longer shows: delivered transfers are not incoming', async () => {
    const res = await incomingGET(req('/api/incoming'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.incomingInventory['LA Office']['ECFLD-BK']).toBeUndefined();
    expect(body.incomingInventory['LA Office']['MBC16-BK'].inboundAir).toBe(200);
  });

  it('rebuild_incoming reports the counts and writes nothing', async () => {
    const res = await transfersInventoryPOST(req('/api/transfers/inventory', { method: 'POST', body: { action: 'rebuild_incoming' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, action: 'rebuild_incoming', transfersProcessed: 1, skusTracked: 1 });
    expect(saveCacheMock).not.toHaveBeenCalled();
  });
});
