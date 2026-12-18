import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, type Mock, vi } from 'vitest';
import {
  assertListenerSecurity,
  createHttpSecurityMiddleware,
  DEFAULT_ALLOWED_HOSTS,
  getValidatedHost,
  isOriginAllowed,
  normalizeHttpOrigin,
} from './http-security.js';

function nextMock(): NextFunction & Mock {
  return vi.fn() as unknown as NextFunction & Mock;
}

function requestWithHeaders(host?: string, origin?: string): Request {
  return {
    get(name: string): string | undefined {
      if (name.toLowerCase() === 'host') {
        return host;
      }
      if (name.toLowerCase() === 'origin') {
        return origin;
      }
      return undefined;
    },
  } as Request;
}

function responseMock(): Response {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res as unknown as Response;
}

describe('Host allowlisting', () => {
  it.each([
    ['localhost', 'localhost'],
    ['LOCALHOST.:8080', 'localhost:8080'],
    ['localhost:08080', 'localhost:8080'],
    ['127.0.0.1:3000', '127.0.0.1:3000'],
    ['[::1]:8080', '[::1]:8080'],
  ])('normalizes the default local host %s', (host, expected) => {
    expect(getValidatedHost(host, DEFAULT_ALLOWED_HOSTS)).toBe(expected);
  });

  it('matches exact configured hostnames and explicit ports', () => {
    expect(getValidatedHost('Example.COM.:8443', ['example.com:8443'])).toBe('example.com:8443');
    expect(getValidatedHost('example.com:8080', ['example.com'])).toBe('example.com:8080');
    expect(getValidatedHost('example.com:8080', ['example.com:8443'])).toBeNull();
    expect(getValidatedHost('sub.example.com', ['example.com'])).toBeNull();
  });

  it.each([
    undefined,
    '',
    'localhost.evil.example',
    'evil-localhost',
    '127.1',
    '2130706433',
    '0x7f000001',
    'localhost@evil.example',
    'evil.example@localhost',
    'http://localhost',
    'localhost/path',
    'localhost:abc',
    'localhost:8080:9000',
    '[::1',
    'example.com..',
  ])('rejects a missing, lookalike, credential-bearing, or malformed Host: %s', (host) => {
    expect(getValidatedHost(host, DEFAULT_ALLOWED_HOSTS)).toBeNull();
  });

  it('rejects malformed configured hosts instead of broadening the allowlist', () => {
    expect(() => createHttpSecurityMiddleware({ allowedHosts: ['https://example.com'] })).toThrow(
      /ALLOWED_HOSTS/,
    );
  });
});

describe('Origin allowlisting', () => {
  it('normalizes HTTP(S) origins and default ports', () => {
    expect(normalizeHttpOrigin('HTTPS://APP.EXAMPLE.COM:443')).toBe('https://app.example.com');
    expect(normalizeHttpOrigin('http://app.example.com:80')).toBe('http://app.example.com');
    expect(normalizeHttpOrigin('https://app.example.com:8443')).toBe(
      'https://app.example.com:8443',
    );
  });

  it('allows only exact configured origins', () => {
    const origins = ['https://app.example.com'];
    expect(isOriginAllowed('https://app.example.com', origins)).toBe(true);
    expect(isOriginAllowed('https://APP.EXAMPLE.COM.:443', origins)).toBe(true);
    expect(isOriginAllowed('http://app.example.com', origins)).toBe(false);
    expect(isOriginAllowed('https://app.example.com.evil.test', origins)).toBe(false);
    expect(isOriginAllowed('https://app.example.com@evil.test', origins)).toBe(false);
    expect(isOriginAllowed('null', origins)).toBe(false);
  });

  it('rejects malformed configured origins', () => {
    expect(() =>
      createHttpSecurityMiddleware({
        allowedHosts: ['example.com'],
        allowedOrigins: ['https://example.com/path'],
      }),
    ).toThrow(/ALLOWED_ORIGINS/);
  });
});

describe('HTTP security middleware', () => {
  it('rejects a disallowed Host before calling the next middleware', () => {
    const middleware = createHttpSecurityMiddleware({ allowedHosts: ['example.com'] });
    const next = nextMock();
    const res = responseMock();

    middleware(requestWithHeaders('evil.example'), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('denies every Origin by default', () => {
    const middleware = createHttpSecurityMiddleware({ allowedHosts: ['localhost'] });
    const next = nextMock();
    const res = responseMock();

    middleware(requestWithHeaders('localhost', 'https://app.example.com'), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('allows requests without Origin and requests with an exact configured Origin', () => {
    const middleware = createHttpSecurityMiddleware({
      allowedHosts: ['example.com'],
      allowedOrigins: ['https://app.example.com'],
    });

    for (const origin of [undefined, 'https://app.example.com']) {
      const next = nextMock();
      middleware(requestWithHeaders('example.com', origin), responseMock(), next);
      expect(next).toHaveBeenCalledOnce();
    }
  });
});

describe('listener security', () => {
  it.each(['localhost', 'LOCALHOST.', '127.0.0.1', '127.0.0.2', '::1', '[::1]'])(
    'allows a loopback listener without remote access: %s',
    (host) => {
      expect(() => assertListenerSecurity({ host, allowRemoteAccess: false })).not.toThrow();
    },
  );

  it('requires explicit remote access for a non-loopback listener', () => {
    expect(() => assertListenerSecurity({ host: '192.0.2.10', allowRemoteAccess: false })).toThrow(
      /ALLOW_REMOTE_ACCESS/,
    );
    expect(() =>
      assertListenerSecurity({ host: '192.0.2.10', allowRemoteAccess: true }),
    ).not.toThrow();
  });

  it.each(['0.0.0.0', '::', '[::]', '0:0:0:0:0:0:0:0'])(
    'requires remote access and explicit allowed hosts for wildcard listener %s',
    (host) => {
      expect(() => assertListenerSecurity({ host, allowRemoteAccess: false })).toThrow(
        /ALLOW_REMOTE_ACCESS/,
      );
      expect(() => assertListenerSecurity({ host, allowRemoteAccess: true })).toThrow(
        /ALLOWED_HOSTS/,
      );
      expect(() =>
        assertListenerSecurity({ host, allowRemoteAccess: true, allowedHosts: [] }),
      ).toThrow(/ALLOWED_HOSTS/);
      expect(() =>
        assertListenerSecurity({
          host,
          allowRemoteAccess: true,
          allowedHosts: ['example.com'],
        }),
      ).not.toThrow();
    },
  );
});
