import { clearAuthCache, handleInternalRequest } from '@reaatech/agent-mesh-gateway';
import {
  createSession,
  InMemorySessionStore,
  resetSessionStore,
  setSessionStore,
} from '@reaatech/agent-mesh-session';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mcpMiddleware } from './mcpServer.js';

vi.mock('@reaatech/agent-mesh-gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@reaatech/agent-mesh-gateway')>();
  return { ...actual, handleInternalRequest: vi.fn() };
});

const handleInternalRequestMock = vi.mocked(handleInternalRequest);
const ownerA = { principalId: 'principal-a', tenantId: 'tenant-a' };
const ownerB = { principalId: 'principal-b', tenantId: 'tenant-b' };

interface CapturedResponse {
  status: number;
  body: Record<string, unknown>;
}

function message(method: string, params?: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) };
}

async function invokeMcp(
  body: Record<string, unknown>,
  apiKey?: string,
): Promise<CapturedResponse> {
  return new Promise((resolve) => {
    const req = {
      path: '/mcp',
      method: 'POST',
      headers: apiKey ? { 'x-api-key': apiKey } : {},
      body,
    } as unknown as Request;
    let status = 200;
    const res = {
      status(code: number) {
        status = code;
        return this;
      },
      json(payload: Record<string, unknown>) {
        resolve({ status, body: payload });
        return this;
      },
    } as unknown as Response;

    mcpMiddleware(req, res, () => resolve({ status, body: { next: true } }));
  });
}

describe('MCP authentication and session ownership', () => {
  beforeEach(() => {
    process.env.API_KEY_IDENTITIES_JSON = JSON.stringify([
      { apiKey: 'key-a', ...ownerA },
      { apiKey: 'key-b', ...ownerB },
    ]);
    clearAuthCache();
    setSessionStore(new InMemorySessionStore());
    handleInternalRequestMock.mockResolvedValue({
      status: 200,
      body: { response: 'ok' },
    });
  });

  afterEach(() => {
    delete process.env.API_KEY_IDENTITIES_JSON;
    clearAuthCache();
    resetSessionStore();
    vi.clearAllMocks();
  });

  it.each([
    ['tools/list', message('tools/list')],
    [
      'handle_message',
      message('tools/call', { name: 'handle_message', arguments: { input: 'hello' } }),
    ],
    [
      'get_session_status',
      message('tools/call', {
        name: 'get_session_status',
        arguments: { session_id: crypto.randomUUID() },
      }),
    ],
    ['list_agents', message('tools/call', { name: 'list_agents', arguments: {} })],
  ])('requires authentication for %s', async (_name, body) => {
    const response = await invokeMcp(body);
    expect(response.status).toBe(401);
    expect(handleInternalRequestMock).not.toHaveBeenCalled();
  });

  it('passes authenticated ownership and host metadata to dispatch', async () => {
    const metadata = { orgId: 'caller-controlled-org', region: 'us-west' };
    const response = await invokeMcp(
      message('tools/call', {
        name: 'handle_message',
        arguments: { input: 'hello', user_id: 'shared-user', metadata },
      }),
      'key-a',
    );

    expect(response.status).toBe(200);
    expect(handleInternalRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ input: 'hello', user_id: 'shared-user', metadata }),
      ownerA,
    );
  });

  it('does not expose a guessed session ID to another principal', async () => {
    const session = await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-a',
      owner: ownerA,
      metadata: { orgId: 'tenant-a-host-value' },
    });

    const crossPrincipal = await invokeMcp(
      message('tools/call', {
        name: 'get_session_status',
        arguments: { session_id: session.session_id },
      }),
      'key-b',
    );
    expect(crossPrincipal.status).toBe(200);
    expect(crossPrincipal.body.result).toMatchObject({
      structuredContent: {
        session_id: session.session_id,
        status: 'not_found',
      },
    });

    const ownerRead = await invokeMcp(
      message('tools/call', {
        name: 'get_session_status',
        arguments: { session_id: session.session_id },
      }),
      'key-a',
    );
    expect(ownerRead.body.result).toMatchObject({
      structuredContent: {
        session_id: session.session_id,
        user_id: 'shared-user',
        principal_id: 'principal-a',
        tenant_id: 'tenant-a',
        metadata: { orgId: 'tenant-a-host-value' },
      },
    });
  });
});
