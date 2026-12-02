/**
 * Inventory Cache Service
 * Uses Google Drive for persistent storage in production (Vercel)
 * Uses local files for development
 */

import fs from 'fs';
import path from 'path';
import { GoogleDriveCacheService } from './google-drive-cache';

// Types for cached data
export interface TransferDetailInfo {
  id: string;
  name: string;
  quantity: number;
  tags: string[];
  note: string | null;
  createdAt: string;
  expectedArrivalAt: string | null;
}

export interface InventoryByLocation {
  sku: string;
  productTitle: string;
  variantTitle: string;
  locations: Record<string, number>;
  totalAvailable: number;
  inTransit: number;
  transferDetails: TransferDetailInfo[];
}

export interface LocationDetail {
  sku: string;
  productTitle: string;
  variantTitle: string;
  inventoryItemId: string;
  available: number;
  onHand: number;
  committed: number;
  incoming: number;
  inboundAir: number;
  inboundSea: number;
  transferNotes: Array<{ id: string; note: string | null }>;
  airTransfers: TransferDetailInfo[];
  seaTransfers: TransferDetailInfo[];
  // For SKUs that map to multiple Shopify variants (e.g., MBT3Y-DG)
  variantInventoryItems?: Array<{ inventoryItemId: string; variantTitle: string; onHand: number }>;
}

export interface ForecastingItem {
  sku: string;
  productName: string;
  avgDaily7d: number;
  avgDaily21d: number;
  avgDaily90d: number;
  avgDailyLastYear30d: number;
}

export interface PurchaseOrderItem {
  sku: string;
  pendingQuantity: number;
}

// Incoming inventory tracked from app transfers (not Shopify)
export interface IncomingTransferDetail {
  transferId: string;
  quantity: number;
  note: string | null;
  createdAt: string;
  expectedArrivalAt: string | null;
}

export interface IncomingInventoryBySku {
  inboundAir: number;
  inboundSea: number;
  airTransfers: IncomingTransferDetail[];
  seaTransfers: IncomingTransferDetail[];
}

// destination -> sku -> incoming data
export type IncomingInventoryCache = Record<string, Record<string, IncomingInventoryBySku>>;

// Track low stock alerts to avoid duplicates
// sku -> alert info (type and quantity at time of alert)
export type AlertType = 'low' | 'critical' | 'zero';
export interface LowStockAlertInfo {
  type: AlertType;
  quantity: number;
}
export type LowStockAlertCache = Record<string, LowStockAlertInfo>;

export interface CachedInventoryData {
  inventory: {
    totalSKUs: number;
    totalUnits: number;
    lowStockCount: number;
    outOfStockCount: number;
    locations: string[];
    locationIds: Record<string, string>; // location display name -> Shopify location ID
    inventory: InventoryByLocation[];
    locationDetails: Record<string, LocationDetail[]>;
  };
  forecasting: {
    forecasting: ForecastingItem[];
  };
  purchaseOrders?: {
    purchaseOrders: PurchaseOrderItem[];
  };
  // Incoming (Air/Sea in transit). No longer written: the app works it out
  // from the transfer log (lib/incoming.ts). Older files still carry a copy,
  // which saveCache keeps so a rollback has something to start from.
  incomingInventory?: IncomingInventoryCache;
  // Track which SKUs have been alerted for low stock (to avoid duplicate alerts)
  lowStockAlerts?: LowStockAlertCache;
  lastUpdated: string;
  refreshedBy?: string; // User name or "hourly auto refresh"
}

export class InventoryCacheService {
  private cacheDir: string;
  private cacheFile: string;

  constructor() {
    // Use /tmp in production (Vercel), .next/cache locally
    const isProduction = process.env.NODE_ENV === 'production';
    
    if (isProduction) {
      this.cacheDir = '/tmp/cache';
    } else {
      this.cacheDir = path.join(process.cwd(), '.next', 'cache');
    }
    
    this.cacheFile = path.join(this.cacheDir, 'inventory-cache.json');
    
    // Ensure cache directory exists
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  /**
   * Save inventory data to cache
   * IMPORTANT: This preserves existing incomingInventory if not provided in data
   */
  async saveCache(data: Omit<CachedInventoryData, 'lastUpdated' | 'refreshedBy'>, refreshedBy?: string): Promise<void> {
    // Load existing cache to preserve incomingInventory
    // Retry up to 3 times if loading fails to avoid losing incoming data
    let existingCache: CachedInventoryData | null = null;
    let loadAttempts = 0;
    const maxAttempts = 3;
    
    while (loadAttempts < maxAttempts) {
      loadAttempts++;
      existingCache = await this.loadCache();
      if (existingCache) {
        console.log(`✅ Loaded existing cache on attempt ${loadAttempts}`);
        break;
      } else {
        console.warn(`⚠️ Cache load returned null (attempt ${loadAttempts}/${maxAttempts})`);
        if (loadAttempts < maxAttempts) {
          // Wait 1 second before retry
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
    }
    
    // Log what we're preserving
    const existingIncoming = existingCache?.incomingInventory;
    const hasExistingIncoming = existingIncoming && Object.keys(existingIncoming).length > 0;
    if (hasExistingIncoming) {
      const destinations = Object.keys(existingIncoming);
      const totalSkus = destinations.reduce((sum, dest) => sum + Object.keys(existingIncoming[dest] || {}).length, 0);
      console.log(`📦 Preserving existing incomingInventory: ${totalSkus} SKUs across ${destinations.length} destinations`);
    } else if (!existingCache) {
      console.warn(`⚠️ Could not load existing cache after ${maxAttempts} attempts - incomingInventory may be lost!`);
    } else {
      console.log(`📭 No existing incomingInventory to preserve`);
    }

    // If the existing cache could not be read but a cache file is there,
    // saving now would replace the in-transit (incoming) inventory with an
    // empty list. Refuse instead; the next refresh will try again.
    if (!existingCache && data.incomingInventory === undefined) {
      const fileExists = await this.cacheFileExists();
      if (fileExists) {
        throw new Error(
          'Could not read the existing inventory cache, so it was not overwritten. Please try again.'
        );
      }
    }
    
    const cacheData: CachedInventoryData = {
      ...data,
      // Preserve existing incomingInventory if not being explicitly updated
      incomingInventory: data.incomingInventory || existingCache?.incomingInventory || {},
      // Preserve existing lowStockAlerts if not being explicitly updated
      lowStockAlerts: data.lowStockAlerts || existingCache?.lowStockAlerts || {},
      lastUpdated: new Date().toISOString(),
      refreshedBy: refreshedBy || 'unknown',
    };

    const isProduction = process.env.NODE_ENV === 'production';

    if (isProduction) {
      // Use Google Drive in production
      await GoogleDriveCacheService.saveCache(cacheData);
    } else {
      // Use local file in development
      fs.writeFileSync(this.cacheFile, JSON.stringify(cacheData, null, 2), 'utf-8');
      console.log('💾 Saved inventory cache locally');
    }
  }

  /**
   * Load inventory data from cache
   */
  async loadCache(): Promise<CachedInventoryData | null> {
    const isProduction = process.env.NODE_ENV === 'production';

    if (isProduction) {
      // Use Google Drive in production
      try {
        return await GoogleDriveCacheService.loadCache<CachedInventoryData>();
      } catch (error) {
        console.error('Error loading cache from Google Drive:', error);
        return null;
      }
    } else {
      // Use local file in development
      if (!fs.existsSync(this.cacheFile)) {
        return null;
      }

      try {
        const data = fs.readFileSync(this.cacheFile, 'utf-8');
        return JSON.parse(data);
      } catch (error) {
        console.error('Error loading local cache:', error);
        return null;
      }
    }
  }

  /**
   * Whether a cache file exists. Throws if Drive cannot be checked, so a
   * failed check is never mistaken for "no cache yet".
   */
  private async cacheFileExists(): Promise<boolean> {
    if (process.env.NODE_ENV === 'production') {
      return GoogleDriveCacheService.cacheFileExists();
    }
    return fs.existsSync(this.cacheFile);
  }

  /**
   * Check if cache exists
   */
  async hasCache(): Promise<boolean> {
    const cache = await this.loadCache();
    return cache !== null;
  }

  /**
   * Get cache age in minutes
   */
  async getCacheAge(): Promise<number | null> {
    const cache = await this.loadCache();
    if (!cache?.lastUpdated) return null;
    
    const lastUpdated = new Date(cache.lastUpdated).getTime();
    return Math.floor((Date.now() - lastUpdated) / 1000 / 60);
  }

  /**
   * Save full cache (internal helper)
   */
  private async saveFullCache(cache: CachedInventoryData): Promise<void> {
    const isProduction = process.env.NODE_ENV === 'production';

    if (isProduction) {
      await GoogleDriveCacheService.saveCache(cache);
    } else {
      fs.writeFileSync(this.cacheFile, JSON.stringify(cache, null, 2), 'utf-8');
    }
  }

  /**
   * Get low stock alerts tracking data
   */
  async getLowStockAlerts(): Promise<LowStockAlertCache> {
    const cache = await this.loadCache();
    return cache?.lowStockAlerts || {};
  }

  /**
   * Set low stock alerts tracking (replaces existing alerts entirely)
   * @param alerts - Record of SKU -> quantity that was alerted
   */
  async setLowStockAlerts(alerts: LowStockAlertCache): Promise<void> {
    const cache = await this.loadCache();
    if (!cache) {
      console.warn('⚠️ Cannot set low stock alerts: cache not loaded');
      return;
    }

    // Replace entirely - this removes SKUs that are no longer low stock
    cache.lowStockAlerts = alerts;

    await this.saveFullCache(cache);
    console.log(`✅ Set low stock alerts: ${Object.keys(alerts).length} SKUs tracked`);
  }

  /**
   * Clear a low stock alert when SKU is restocked above threshold
   * @param sku - The SKU to clear
   */
  async clearLowStockAlert(sku: string): Promise<void> {
    const cache = await this.loadCache();
    if (!cache?.lowStockAlerts?.[sku]) {
      return;
    }

    delete cache.lowStockAlerts[sku];
    await this.saveFullCache(cache);
    console.log(`✅ Cleared low stock alert for ${sku}`);
  }
}
