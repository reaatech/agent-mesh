import { env } from '@reaatech/agent-mesh';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { httpsRedirectMiddleware } from './tls.middleware.js';

vi.mock('@reaatech/agent-mesh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@reaatech/agent-mesh')>();
  return { ...actual, env: { ...actual.env, NODE_ENV: 'production' } };
});

function nextMock(): NextFunction & Mock {
  return vi.fn() as unknown as NextFunction & Mock;
}

function requestForHost(host: string, path = '/v1/request?x=1'): Request {
  return {
    secure: false,
    headers: {},
    path: path.split('?')[0],
    originalUrl: path,
    get(name: string): string | undefined {
      return name.toLowerCase() === 'host' ? host : undefined;
    },
  } as Request;
}

function responseMock(): Response {
  const res = {
    redirect: vi.fn(),
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res as unknown as Response;
}

describe('HTTPS redirect Host validation', () => {
  const publicBaseUrl = env.PUBLIC_BASE_URL;

  beforeEach(() => {
    env.NODE_ENV = 'production';
    env.PUBLIC_BASE_URL = undefined;
  });

  afterEach(() => {
    env.PUBLIC_BASE_URL = publicBaseUrl;
  });

  it('redirects with a normalized, validated Host', () => {
    const res = responseMock();
    const next = nextMock();

    httpsRedirectMiddleware(requestForHost('LOCALHOST.:8080'), res, next);

    expect(res.redirect).toHaveBeenCalledWith(301, 'https://localhost:8080/v1/request?x=1');
    expect(next).not.toHaveBeenCalled();
  });

  it('prefers PUBLIC_BASE_URL without using the request Host', () => {
    env.PUBLIC_BASE_URL = 'https://public.example.com/base/';
    const res = responseMock();

    httpsRedirectMiddleware(requestForHost('evil.example'), res, vi.fn());

    expect(res.redirect).toHaveBeenCalledWith(
      301,
      'https://public.example.com/base/v1/request?x=1',
    );
  });

  it.each(['evil.example', 'localhost@evil.example', 'localhost:bad'])(
    'never interpolates the unvalidated Host %s',
    (host) => {
      const res = responseMock();
      const next = nextMock();

      httpsRedirectMiddleware(requestForHost(host), res, next);

      expect(res.redirect).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    },
  );

  it('preserves local health probes without redirecting them', () => {
    const res = responseMock();
    const next = nextMock();

    httpsRedirectMiddleware(requestForHost('localhost:8080', '/health'), res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.redirect).not.toHaveBeenCalled();
  });
});
