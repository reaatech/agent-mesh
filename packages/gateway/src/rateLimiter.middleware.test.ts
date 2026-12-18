import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  clearRateLimitBuckets,
  getBucketState,
  rateLimiterMiddleware,
} from './rateLimiter.middleware.js';

function nextMock(): NextFunction & Mock {
  return vi.fn() as unknown as NextFunction & Mock;
}

function requestForClient(options: {
  ip: string;
  forwardedFor?: string;
  apiKey?: string;
  authContext?: { principalId: string; tenantId: string };
}): Request {
  return {
    ip: options.ip,
    path: '/v1/request',
    headers: {
      ...(options.forwardedFor ? { 'x-forwarded-for': options.forwardedFor } : {}),
      ...(options.apiKey ? { 'x-api-key': options.apiKey } : {}),
    },
    ...(options.authContext ? { authContext: options.authContext } : {}),
  } as Request;
}

function responseMock(): Response {
  const res = {
    set: vi.fn(),
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res as unknown as Response;
}

describe('rate limiter client identity', () => {
  beforeEach(() => {
    clearRateLimitBuckets();
  });

  it('uses Express req.ip and ignores raw X-Forwarded-For values', () => {
    const next = nextMock();

    rateLimiterMiddleware(
      requestForClient({ ip: '203.0.113.10', forwardedFor: '198.51.100.99' }),
      responseMock(),
      next,
    );

    expect(getBucketState('ip:203.0.113.10')).toBeDefined();
    expect(getBucketState('ip:198.51.100.99')).toBeUndefined();
  });

  it('uses a SHA-256 digest instead of a raw API key', () => {
    const apiKey = 'secret-api-key';
    const digest = createHash('sha256').update(apiKey).digest('hex');

    rateLimiterMiddleware(
      requestForClient({ ip: '203.0.113.10', apiKey }),
      responseMock(),
      vi.fn(),
    );

    expect(getBucketState(`key:${digest}`)).toBeDefined();
    expect(getBucketState(`key:${apiKey}`)).toBeUndefined();
  });

  it('uses a non-secret authenticated principal ID when available', () => {
    rateLimiterMiddleware(
      requestForClient({
        ip: '203.0.113.10',
        apiKey: 'secret-api-key',
        authContext: { principalId: 'principal-123', tenantId: 'tenant-123' },
      }),
      responseMock(),
      vi.fn(),
    );

    expect(getBucketState('principal:principal-123')).toBeDefined();
    expect(getBucketState('key:secret-api-key')).toBeUndefined();
  });

  it('evicts fresh buckets when necessary to keep the cache bounded', () => {
    for (let i = 0; i < 10001; i += 1) {
      rateLimiterMiddleware(requestForClient({ ip: `client-${i}` }), responseMock(), vi.fn());
    }

    expect(getBucketState('ip:client-0')).toBeUndefined();
    expect(getBucketState('ip:client-10000')).toBeDefined();
  });
});
