/**
 * Incoming Inventory API Route
 * Returns incoming (Air/Sea in-transit) inventory, worked out from the
 * transfer log on every request (see lib/incoming.ts). Not from Shopify.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireApiActor } from '@/lib/api-actor';
import { loadIncomingInventory } from '@/lib/incoming';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const result = await requireApiActor(request);
    if (!result.ok) return result.response;

    const incomingInventory = await loadIncomingInventory();

    return NextResponse.json({
      success: true,
      incomingInventory,
    });
  } catch (error) {
    console.error('❌ Failed to get incoming inventory:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
