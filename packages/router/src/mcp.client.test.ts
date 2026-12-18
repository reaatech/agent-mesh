import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import type { ContextPacket } from '@reaatech/agent-mesh';
import type { AgentConfig } from '@reaatech/agent-mesh-registry';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  callTool: vi.fn(),
  connect: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  transports: [] as Array<{ url: URL; options?: { requestInit?: RequestInit } }>,
}));

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    callTool = sdk.callTool;
    connect = sdk.connect;
    close = sdk.close;
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL, options?: { requestInit?: RequestInit }) {
      sdk.transports.push({ url, options });
    }
  },
}));

import { McpClient } from './mcp.client.js';

const lookupMock = vi.mocked(lookup) as unknown as Mock<
  (hostname: string, options: { all: true; verbatim: boolean }) => Promise<LookupAddress[]>
>;

const agent = {
  agent_id: 'remote-agent',
  display_name: 'Remote agent',
  description: 'Remote agent',
  endpoint: 'https://8.8.8.8/mcp',
  type: 'mcp',
  is_default: false,
  confidence_threshold: 0,
  clarification_required: false,
  examples: ['test'],
} as AgentConfig;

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

beforeEach(() => {
  lookupMock.mockReset();
  sdk.callTool.mockReset();
  sdk.connect.mockReset().mockResolvedValue(undefined);
  sdk.close.mockClear();
  sdk.transports.length = 0;
  sdk.callTool.mockResolvedValue(success);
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
    await client.close();
  });

  it('rejects unsafe DNS resolution before connecting', async () => {
    lookupMock.mockResolvedValue([{ address: '10.0.0.8', family: 4 }]);
    const client = new McpClient({ ...agent, endpoint: 'https://agents.example/mcp' });

    await expect(client.sendMessage(context)).rejects.toThrow(/not allowed|unsafe/i);

    expect(sdk.connect).not.toHaveBeenCalled();
    expect(sdk.callTool).not.toHaveBeenCalled();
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
