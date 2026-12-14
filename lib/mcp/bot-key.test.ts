import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({ getUserRole: () => null }));

import { BOT_READ_TOOLS, isBotKey } from './bot-key';
import { verifyConnectorToken } from './auth';

const KEY = `pbot_${'i'.repeat(40)}`;
afterEach(() => vi.unstubAllEnvs());

describe('ProductionBot key (inventory)', () => {
  it('accepts only the configured key, as a read-only agent', async () => {
    vi.stubEnv('PRODUCTIONBOT_MCP_KEY', KEY);
    const info = await verifyConnectorToken(new Request('https://inventory.magbak.ai/api/mcp'), KEY);
    expect(info?.extra?.user).toMatchObject({ email: 'productionbot@1lss.com', role: 'readonly', agent: true });
    expect(await verifyConnectorToken(new Request('https://x'), `${KEY}x`)).toBeUndefined();
  });
  it('is shut out with no key or a short key', () => {
    expect(isBotKey(KEY, {})).toBe(false);
    expect(isBotKey('pbot_short', { PRODUCTIONBOT_MCP_KEY: 'pbot_short' })).toBe(false);
  });
  it('never lists the write tool', () => {
    expect(BOT_READ_TOOLS.size).toBe(11);
    expect(BOT_READ_TOOLS.has('create_production_order')).toBe(false);
  });
});
