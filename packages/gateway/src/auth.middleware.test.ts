import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authMiddleware, clearAuthCache, getAuthContext } from './auth.middleware.js';

interface AuthResult {
  status: number;
  body?: Record<string, unknown>;
  next: boolean;
  req: Request;
}

async function authenticate(
  apiKey: string,
  configuredIdentities?: string,
  clearCache = true,
): Promise<AuthResult> {
  if (configuredIdentities === undefined) {
    delete process.env.API_KEY_IDENTITIES_JSON;
  } else {
    process.env.API_KEY_IDENTITIES_JSON = configuredIdentities;
  }
  if (clearCache) {
    clearAuthCache();
  }
  const req = { headers: { 'x-api-key': apiKey } } as unknown as Request;
  let status = 200;
  let body: Record<string, unknown> | undefined;
  let next = false;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  const nextFn = (() => {
    next = true;
  }) as NextFunction;

  await authMiddleware(req, res, nextFn);
  return { status, body, next, req };
}

describe('authMiddleware principal identities', () => {
  beforeEach(() => clearAuthCache());
  afterEach(() => {
    delete process.env.API_KEY_IDENTITIES_JSON;
    clearAuthCache();
    vi.restoreAllMocks();
  });

  it('retains API_KEY as the default nonsecret identity', async () => {
    const result = await authenticate('test-key');
    expect(result.next).toBe(true);
    expect(getAuthContext(result.req)).toEqual({ principalId: 'default', tenantId: 'default' });
    expect(result.req).not.toHaveProperty('apiKey');
  });

  it('attaches distinct principal and tenant contexts for configured keys', async () => {
    const identities = JSON.stringify([
      { apiKey: 'key-a', principalId: 'principal-a', tenantId: 'tenant-a' },
      { apiKey: 'key-b', principalId: 'principal-b', tenantId: 'tenant-b' },
    ]);
    const first = await authenticate('key-a', identities);
    const second = await authenticate('key-b', identities);

    expect(getAuthContext(first.req)).toEqual({
      principalId: 'principal-a',
      tenantId: 'tenant-a',
    });
    expect(getAuthContext(second.req)).toEqual({
      principalId: 'principal-b',
      tenantId: 'tenant-b',
    });
  });

  it.each([
    ['invalid JSON', '{'],
    ['a non-array', '{}'],
    ['a missing principal', JSON.stringify([{ apiKey: 'key-a', tenantId: 'tenant-a' }])],
    [
      'duplicate keys',
      JSON.stringify([
        { apiKey: 'key-a', principalId: 'principal-a', tenantId: 'tenant-a' },
        { apiKey: 'key-a', principalId: 'principal-b', tenantId: 'tenant-b' },
      ]),
    ],
  ])('fails closed for %s', async (_name, configured) => {
    const result = await authenticate('test-key', configured);
    expect(result.status).toBe(503);
    expect(result.next).toBe(false);
    expect(getAuthContext(result.req)).toBeNull();
  });

  it('invalidates a cached identity when the configuration removes its key', async () => {
    const keyA = { apiKey: 'key-a', principalId: 'principal-a', tenantId: 'tenant-a' };
    const keyB = { apiKey: 'key-b', principalId: 'principal-b', tenantId: 'tenant-b' };
    expect((await authenticate('key-a', JSON.stringify([keyA, keyB]))).next).toBe(true);

    const removed = await authenticate('key-a', JSON.stringify([keyB]), false);
    expect(removed.status).toBe(401);
    expect(removed.next).toBe(false);
  });

  it('rejects unknown keys without attaching a context', async () => {
    const result = await authenticate(
      'unknown-key',
      JSON.stringify([{ apiKey: 'key-a', principalId: 'principal-a', tenantId: 'tenant-a' }]),
    );
    expect(result.status).toBe(401);
    expect(result.next).toBe(false);
    expect(getAuthContext(result.req)).toBeNull();
  });
});
