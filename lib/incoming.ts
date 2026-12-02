/**
 * Incoming (in-transit) inventory, worked out from the transfer log.
 *
 * The transfer log is the only record of what is on its way. Incoming used to
 * be kept as a second copy inside the inventory cache file, but every refresh
 * rewrites that whole file, so a delivery saved while a refresh was running
 * could be put back as "still incoming" (ECFLD-BK, 2026-12-01). Working it out
 * from the transfers on every read means it can't drift from the log.
 */
import type { IncomingInventoryCache } from './inventory-cache';
import type { Transfer } from './transfers';
import { TransfersService } from './transfers';

/**
 * Air and Sea transfers that are in transit or partly delivered count as
 * incoming at their destination, for whatever has not been received yet.
 * Immediate and non-SKU transfers never count.
 */
export function buildIncomingFromTransfers(transfers: Transfer[]): IncomingInventoryCache {
  const incoming: IncomingInventoryCache = {};

  for (const transfer of transfers) {
    if (transfer.status !== 'in_transit' && transfer.status !== 'partial') continue;
    if (transfer.isNonSku) continue;

    const isAir = transfer.transferType === 'Air Express' || transfer.transferType === 'Air Slow';
    const isSea = transfer.transferType === 'Sea';
    if (!isAir && !isSea) continue;

    for (const item of transfer.items || []) {
      const remaining = item.quantity - (item.receivedQuantity || 0);
      if (!(remaining > 0)) continue;

      const byDestination = (incoming[transfer.destination] ??= {});
      const skuData = (byDestination[item.sku] ??= {
        inboundAir: 0,
        inboundSea: 0,
        airTransfers: [],
        seaTransfers: [],
      });

      const detail = {
        transferId: transfer.id,
        quantity: remaining,
        createdAt: transfer.createdAt,
        note: transfer.notes || null,
        expectedArrivalAt: transfer.eta || null,
      };

      if (isAir) {
        skuData.inboundAir += remaining;
        skuData.airTransfers.push(detail);
      } else {
        skuData.inboundSea += remaining;
        skuData.seaTransfers.push(detail);
      }
    }
  }

  return incoming;
}

/** Load the transfer log and work out incoming from it. Throws if the log can't be read. */
export async function loadIncomingInventory(): Promise<IncomingInventoryCache> {
  const { transfers } = await TransfersService.loadTransfers();
  return buildIncomingFromTransfers(transfers);
}
