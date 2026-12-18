import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import type { StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ContextPacket } from '@reaatech/agent-mesh';
import type { AgentConfig } from '@reaatech/agent-mesh-registry';
import type { Agent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lookupMock = vi.hoisted(() =>
  vi.fn<
    (hostname: string, options: { all: true; verbatim: boolean }) => Promise<LookupAddress[]>
  >(),
);

const sdk = vi.hoisted(() => {
  const agentOptions: Agent.Options[] = [];
  const transports: Array<{ url: URL; options?: StreamableHTTPClientTransportOptions }> = [];
  return {
    callTool: vi.fn(),
    connect: vi.fn(),
    close: vi.fn(),
    transportClose: vi.fn(),
    destroy: vi.fn(),
    fetch: vi.fn(),
    agentOptions,
    transports,
  };
});

vi.mock('node:dns/promises', () => ({ lookup: lookupMock }));

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    callTool = sdk.callTool;
    connect = sdk.connect;
    close = sdk.close;
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    close = sdk.transportClose;

    constructor(url: URL, options?: StreamableHTTPClientTransportOptions) {
      sdk.transports.push({ url, options });
    }
  },
}));

vi.mock('undici', () => ({
  Agent: class {
    destroy = sdk.destroy;

    constructor(options?: Agent.Options) {
      if (options) {
        sdk.agentOptions.push(options);
      }
    }
  },
  fetch: sdk.fetch,
}));

import { McpClient } from './mcp.client.js';

const agent: AgentConfig = {
  agent_id: 'remote-agent',
  display_name: 'Remote agent',
  description: 'Remote agent',
  endpoint: 'https://8.8.8.8/mcp',
  type: 'mcp',
  is_default: false,
  confidence_threshold: 0,
  clarification_required: false,
  examples: ['test'],
};

const context: ContextPacket = {
  session_id: '00000000-0000-0000-0000-000000000000',
  request_id: '00000000-0000-0000-0000-000000000001',
  employee_id: 'emp-1',
  display_name: 'User',
  raw_input: 'ping',
  intent_summary: 'ping',
  entities: {},
  detected_language: 'en',
  turn_history: [],
  workflow_state: {},
  metadata: { orgId: 'org-a', custom: { preserved: true } },
};

const success = {
  structuredContent: { content: 'ok', workflow_complete: true },
};

function pinnedConnect(options: Agent.Options | undefined): {
  lookup: LookupFunction;
  servername?: string;
} {
  const connect = options?.connect;
  if (!connect || typeof connect === 'function' || !('lookup' in connect) || !connect.lookup) {
    throw new Error('Expected a pinned connection lookup');
  }
  const servername = 'servername' in connect ? connect.servername : undefined;
  return { lookup: connect.lookup, servername };
}

function invokeLookup(
  lookup: LookupFunction,
  hostname: string,
  all: boolean,
): Promise<{ address: string | LookupAddress[]; family?: number }> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all }, (error, address, family) => {
      if (error) {
        reject(error);
      } else {
        resolve({ address, family });
      }
    });
  });
}

beforeEach(() => {
  lookupMock.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  sdk.callTool.mockReset().mockResolvedValue(success);
  sdk.connect.mockReset().mockResolvedValue(undefined);
  sdk.close.mockReset().mockResolvedValue(undefined);
  sdk.transportClose.mockReset().mockResolvedValue(undefined);
  sdk.destroy.mockReset().mockResolvedValue(undefined);
  sdk.fetch.mockReset();
  sdk.agentOptions.length = 0;
  sdk.transports.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('MCP dispatch', () => {
  it('passes metadata and signal to callTool and rejects redirects', async () => {
    const controller = new AbortController();
    const client = new McpClient(agent);

    await expect(client.sendMessage(context, controller.signal)).resolves.toMatchObject({
      content: 'ok',
    });

    expect(sdk.callTool).toHaveBeenCalledWith(
      expect.objectContaining({
        arguments: expect.objectContaining({ metadata: context.metadata }),
      }),
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(sdk.transports[0]?.options?.requestInit?.redirect).toBe('error');
    expect(pinnedConnect(sdk.agentOptions[0]).servername).toBeUndefined();
    await client.close();
    expect(sdk.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects unsafe DNS resolution before connecting', async () => {
    lookupMock.mockResolvedValue([{ address: '10.0.0.8', family: 4 }]);
    const client = new McpClient({ ...agent, endpoint: 'https://agents.example/mcp' });

    await expect(client.sendMessage(context)).rejects.toThrow(/not allowed|unsafe/i);

    expect(sdk.connect).not.toHaveBeenCalled();
    expect(sdk.callTool).not.toHaveBeenCalled();
    expect(sdk.agentOptions).toHaveLength(0);
    await client.close();
  });

  it('pins the connector address when DNS changes after validation', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    const client = new McpClient({ ...agent, endpoint: 'https://agents.example/mcp' });

    await client.sendMessage(context);
    lookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const connect = pinnedConnect(sdk.agentOptions[0]);

    await expect(invokeLookup(connect.lookup, 'agents.example', true)).resolves.toEqual({
      address: [{ address: '93.184.216.34', family: 4 }],
      family: undefined,
    });
    await expect(invokeLookup(connect.lookup, 'agents.example', false)).resolves.toEqual({
      address: '93.184.216.34',
      family: 4,
    });
    await expect(invokeLookup(connect.lookup, 'other.example', false)).rejects.toThrow(
      'Unexpected MCP connection hostname',
    );
    expect(lookupMock).toHaveBeenCalledTimes(1);
    await client.close();
  });

  it('resolves once for a new connection and reuses its pinned address', async () => {
    const client = new McpClient({ ...agent, endpoint: 'https://agents.example/mcp' });

    await client.sendMessage(context);
    await client.sendMessage(context);

    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(sdk.agentOptions).toHaveLength(1);
    expect(sdk.connect).toHaveBeenCalledTimes(1);
    await client.close();
    expect(sdk.destroy).toHaveBeenCalledTimes(1);
  });

  it('revalidates DNS and destroys the dispatcher after idle eviction', async () => {
    vi.useFakeTimers();
    const client = new McpClient({ ...agent, endpoint: 'https://agents.example/mcp' });

    await client.sendMessage(context);
    await vi.advanceTimersByTimeAsync(5000);
    await client.sendMessage(context);

    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(sdk.agentOptions).toHaveLength(2);
    expect(sdk.destroy).toHaveBeenCalledTimes(1);
    await client.close();
    expect(sdk.destroy).toHaveBeenCalledTimes(2);
  });

  it('revalidates DNS and destroys the old dispatcher before a retry', async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }]);
    sdk.callTool.mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValue(success);
    const client = new McpClient({ ...agent, endpoint: 'https://agents.example/mcp' });

    await client.sendMessage(context);

    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(sdk.agentOptions).toHaveLength(2);
    expect(sdk.destroy).toHaveBeenCalledTimes(1);
    await expect(
      invokeLookup(pinnedConnect(sdk.agentOptions[1]).lookup, 'agents.example', false),
    ).resolves.toEqual({ address: '8.8.8.8', family: 4 });
    await client.close();
    expect(sdk.destroy).toHaveBeenCalledTimes(2);
  });

  it('destroys a dispatcher when connection establishment fails', async () => {
    sdk.connect.mockRejectedValueOnce(new Error('connect failed')).mockResolvedValue(undefined);
    const client = new McpClient({ ...agent, endpoint: 'https://agents.example/mcp' });

    await client.sendMessage(context);

    expect(sdk.connect).toHaveBeenCalledTimes(2);
    expect(sdk.destroy).toHaveBeenCalledTimes(1);
    await client.close();
    expect(sdk.destroy).toHaveBeenCalledTimes(2);
  });

  it('destroys a dispatcher after client and transport close failures', async () => {
    sdk.close.mockRejectedValue(new Error('client close failed'));
    sdk.transportClose.mockRejectedValue(new Error('transport close failed'));
    const client = new McpClient(agent);

    await client.sendMessage(context);
    await client.close();

    expect(sdk.transportClose).toHaveBeenCalledTimes(1);
    expect(sdk.destroy).toHaveBeenCalledTimes(1);
  });

  it('preserves URL authority and TLS SNI while forcing redirect errors', async () => {
    const endpoint = 'https://Agents.Example:8443/mcp?version=1';
    const client = new McpClient({ ...agent, endpoint });

    await client.sendMessage(context);
    const transport = sdk.transports[0];
    const pinnedFetch = transport?.options?.fetch;
    if (!transport || !pinnedFetch) {
      throw new Error('Expected a pinned transport fetch');
    }
    await pinnedFetch(transport.url, { method: 'POST', redirect: 'follow' });

    expect(transport.url.href).toBe('https://agents.example:8443/mcp?version=1');
    expect(transport.url.host).toBe('agents.example:8443');
    expect(pinnedConnect(sdk.agentOptions[0]).servername).toBe('agents.example');
    expect(sdk.fetch).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = sdk.fetch.mock.calls[0] ?? [];
    expect(requestUrl).toBe(transport.url);
    expect(requestInit.redirect).toBe('error');
    expect(requestInit.dispatcher).toBeDefined();
    expect(requestInit.headers).toBeUndefined();
    await client.close();
  });

  it('aborts the actual call and clears the timeout timer', async () => {
    vi.useFakeTimers();
    let callSignal: AbortSignal | undefined;
    sdk.callTool.mockImplementation((_params, _schema, options) => {
      callSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal.reason), {
          once: true,
        });
      });
    });
    const client = new McpClient(agent);
    const pending = client.sendMessage(context);
    const rejection = expect(pending).rejects.toThrow(/timeout/i);
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(30_000);

    await rejection;
    expect(callSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await client.close();
  });

  it('does not retry after abort', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = new McpClient(agent);

    await expect(client.sendMessage(context, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    expect(sdk.callTool).not.toHaveBeenCalled();
    await client.close();
  });

  it('makes full-pool waits abortable', async () => {
    const resolvers: Array<(value: typeof success) => void> = [];
    sdk.callTool.mockImplementation(() => {
      if (resolvers.length < 5) {
        return new Promise<typeof success>((resolve) => resolvers.push(resolve));
      }
      return Promise.resolve(success);
    });
    const client = new McpClient(agent);
    const active = Array.from({ length: 5 }, () => client.sendMessage(context));
    await vi.waitFor(() => expect(resolvers).toHaveLength(5));
    const controller = new AbortController();
    const waiting = client.sendMessage(context, controller.signal);
    const outcome = waiting.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    controller.abort();

    try {
      const result = await Promise.race([
        outcome,
        new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 100)),
      ]);
      expect(result).toMatchObject({ name: 'AbortError' });
    } finally {
      for (const resolve of resolvers.splice(0)) {
        resolve(success);
      }
      await Promise.all(active);
      await waiting.catch(() => undefined);
      await client.close();
    }
  });

  it('bounds full-pool waits without a caller signal', async () => {
    vi.useFakeTimers();
    const resolvers: Array<(value: typeof success) => void> = [];
    sdk.callTool.mockImplementation(() => {
      return new Promise<typeof success>((resolve) => resolvers.push(resolve));
    });
    const client = new McpClient(agent);
    const active = Array.from({ length: 5 }, () => client.sendMessage(context));
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(5);
    const waiting = client.sendMessage(context);
    const rejection = expect(waiting).rejects.toThrow(/pool wait timeout/i);

    try {
      await vi.advanceTimersByTimeAsync(5000);
      await rejection;
    } finally {
      for (const resolve of resolvers.splice(0)) {
        resolve(success);
      }
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(active);
      await waiting.catch(() => undefined);
      await client.close();
    }
  });
});
