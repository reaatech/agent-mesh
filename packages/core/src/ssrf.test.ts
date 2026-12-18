import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { AgentConfigSchema, assertSafeEndpoint } from './domain.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

const lookupMock = vi.mocked(lookup) as unknown as Mock<
  (hostname: string, options: { all: true; verbatim: boolean }) => Promise<LookupAddress[]>
>;

function agentConfig(endpoint: string, type: 'mcp' | 'inprocess' = 'mcp') {
  return {
    agent_id: 'test-agent',
    display_name: 'Test agent',
    description: 'Test agent',
    endpoint,
    type,
    examples: ['test'],
  };
}

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('endpoint SSRF validation', () => {
  it.each([
    'http://0.0.0.0/mcp',
    'http://127.0.0.1/mcp',
    'http://10.0.0.1/mcp',
    'http://172.16.0.1/mcp',
    'http://192.168.1.1/mcp',
    'http://169.254.169.254/mcp',
    'http://224.0.0.1/mcp',
    'http://[::]/mcp',
    'http://[::1]/mcp',
    'http://[fc00::1]/mcp',
    'http://[fe80::1]/mcp',
    'http://[ff02::1]/mcp',
    'http://[::ffff:127.0.0.1]/mcp',
    'http://localhost/mcp',
    'http://service.localhost/mcp',
  ])('rejects unsafe literal or local endpoint %s synchronously', (endpoint) => {
    expect(AgentConfigSchema.safeParse(agentConfig(endpoint)).success).toBe(false);
  });

  it('allows public IP literals without DNS resolution', async () => {
    expect(AgentConfigSchema.safeParse(agentConfig('https://8.8.8.8/mcp')).success).toBe(true);

    await expect(assertSafeEndpoint('https://[2001:4860:4860::8888]/mcp')).resolves.toBeUndefined();
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('checks every DNS result and rejects private resolution', async () => {
    lookupMock.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.8', family: 4 },
    ]);

    await expect(assertSafeEndpoint('https://agents.example/mcp')).rejects.toThrow(
      /not allowed|private|unsafe/i,
    );
    expect(lookupMock).toHaveBeenCalledWith('agents.example', { all: true, verbatim: true });
  });

  it.each(['::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:192.168.1.1'])(
    'rejects unsafe resolved IPv6 address %s',
    async (address) => {
      lookupMock.mockResolvedValue([{ address, family: 6 }]);

      await expect(assertSafeEndpoint('https://agents.example/mcp')).rejects.toThrow(
        /not allowed|private|unsafe/i,
      );
    },
  );

  it('accepts a hostname only when all resolved addresses are public', async () => {
    lookupMock.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);

    await expect(assertSafeEndpoint('https://agents.example/mcp')).resolves.toBeUndefined();
  });

  it('keeps in-process endpoints exempt from SSRF checks', () => {
    const result = AgentConfigSchema.safeParse(agentConfig('http://127.0.0.1/mcp', 'inprocess'));

    expect(result.success).toBe(true);
  });
});
