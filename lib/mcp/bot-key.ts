import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * ProductionBot (the Slack bot) signs in with a fixed key instead of WorkOS: the Anthropic API calls this
 * connector on the bot's behalf and cannot do a person's Google sign-in. The key names ONE identity, always
 * read-only, and that identity may only use BOT_READ_TOOLS (create_production_order is never available to it).
 * Unset PRODUCTIONBOT_MCP_KEY = the bot is shut out.
 *
 * Env (Vercel project "inventory"):
 *   PRODUCTIONBOT_MCP_KEY  "pbot_" + at least 32 random characters; the SAME value is the Slack bot's INV_MCP_TOKEN.
 *                          Use a different value from the production connector's key.
 */
export const BOT_KEY_PREFIX = 'pbot_';
export const BOT_EMAIL = 'productionbot@1lss.com';
export const BOT_READ_TOOLS = new Set([
  'find_skus', 'get_sku_stock', 'get_sku_notes', 'low_stock', 'get_incoming', 'list_transfers', 'get_transfer',
  'list_production_orders', 'get_production_order', 'shopify_lookup', 'sku_catalog', 'count_orders',
]);

const sha = (s: string) => createHash('sha256').update(s).digest();

export function isBotKey(bearer: string, env: Record<string, string | undefined> = process.env): boolean {
  const expected = env.PRODUCTIONBOT_MCP_KEY?.trim();
  if (!expected || !expected.startsWith(BOT_KEY_PREFIX) || expected.length < BOT_KEY_PREFIX.length + 32) return false;
  if (!bearer.startsWith(BOT_KEY_PREFIX)) return false;
  return timingSafeEqual(sha(bearer), sha(expected));
}
