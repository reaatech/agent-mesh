import { isIP } from 'node:net';
import { env } from '@reaatech/agent-mesh';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export const DEFAULT_ALLOWED_HOSTS = ['localhost', '127.0.0.1', '[::1]'] as const;

interface ParsedHost {
  hostname: string;
  port?: number;
}

export interface HttpSecurityOptions {
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
}

export interface ListenerSecurityOptions {
  host: string;
  allowRemoteAccess: boolean;
  allowedHosts?: readonly string[];
}

function parsePort(value: string): number | undefined {
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  return port;
}

function parseHost(value: string): ParsedHost | null {
  if (!value || value !== value.trim() || /[\s/\\@?#,%]/.test(value)) {
    return null;
  }

  let hostname = value;
  let port: number | undefined;

  if (value.startsWith('[')) {
    const closingBracket = value.indexOf(']');
    if (closingBracket < 0) {
      return null;
    }
    hostname = value.slice(0, closingBracket + 1);
    const remainder = value.slice(closingBracket + 1);
    if (remainder) {
      if (!remainder.startsWith(':')) {
        return null;
      }
      port = parsePort(remainder.slice(1));
      if (port === undefined) {
        return null;
      }
    }
  } else {
    const firstColon = value.indexOf(':');
    const lastColon = value.lastIndexOf(':');
    if (firstColon !== lastColon) {
      return null;
    }
    if (firstColon >= 0) {
      hostname = value.slice(0, firstColon);
      port = parsePort(value.slice(firstColon + 1));
      if (port === undefined) {
        return null;
      }
    }
  }

  if (hostname.endsWith('.') && !hostname.startsWith('[')) {
    hostname = hostname.slice(0, -1);
  }
  if (!hostname || hostname.endsWith('.')) {
    return null;
  }

  let normalizedHostname: string;
  try {
    normalizedHostname = new URL(`http://${hostname}`).hostname.toLowerCase();
  } catch {
    return null;
  }

  if (normalizedHostname.startsWith('[')) {
    if (isIP(normalizedHostname.slice(1, -1)) !== 6) {
      return null;
    }
  } else if (isIP(normalizedHostname) === 4) {
    if (hostname !== normalizedHostname) {
      return null;
    }
  } else {
    const labels = normalizedHostname.split('.');
    if (
      normalizedHostname.length > 253 ||
      labels.some(
        (label) =>
          !label ||
          label.length > 63 ||
          !/^[a-z0-9-]+$/.test(label) ||
          label.startsWith('-') ||
          label.endsWith('-'),
      )
    ) {
      return null;
    }
  }

  return port === undefined
    ? { hostname: normalizedHostname }
    : { hostname: normalizedHostname, port };
}

function formatHost(host: ParsedHost): string {
  return host.port === undefined ? host.hostname : `${host.hostname}:${host.port}`;
}

function parseAllowedHosts(allowedHosts: readonly string[]): ParsedHost[] {
  return allowedHosts.map((host) => {
    const parsed = parseHost(host);
    if (!parsed) {
      throw new Error('ALLOWED_HOSTS contains an invalid host');
    }
    return parsed;
  });
}

function matchHost(host: string | undefined, allowedHosts: readonly ParsedHost[]): string | null {
  if (!host) {
    return null;
  }
  const parsed = parseHost(host);
  if (!parsed) {
    return null;
  }

  const allowed = allowedHosts.some(
    (candidate) =>
      candidate.hostname === parsed.hostname &&
      (candidate.port === undefined || candidate.port === parsed.port),
  );
  return allowed ? formatHost(parsed) : null;
}

export function getValidatedHost(
  host: string | undefined,
  allowedHosts: readonly string[] = env.ALLOWED_HOSTS ?? DEFAULT_ALLOWED_HOSTS,
): string | null {
  return matchHost(host, parseAllowedHosts(allowedHosts));
}

export function normalizeHttpOrigin(origin: string): string | null {
  if (!origin || origin !== origin.trim() || /\s/.test(origin)) {
    return null;
  }

  try {
    const url = new URL(origin);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    const host = parseHost(url.host);
    return host ? `${url.protocol}//${formatHost(host)}` : null;
  } catch {
    return null;
  }
}

function parseAllowedOrigins(allowedOrigins: readonly string[]): Set<string> {
  const origins = new Set<string>();
  for (const origin of allowedOrigins) {
    const normalized = normalizeHttpOrigin(origin);
    if (!normalized) {
      throw new Error('ALLOWED_ORIGINS contains an invalid HTTP(S) origin');
    }
    origins.add(normalized);
  }
  return origins;
}

export function isOriginAllowed(origin: string, allowedOrigins: readonly string[]): boolean {
  const normalized = normalizeHttpOrigin(origin);
  return normalized !== null && parseAllowedOrigins(allowedOrigins).has(normalized);
}

export function createHttpSecurityMiddleware(options: HttpSecurityOptions = {}): RequestHandler {
  const allowedHosts = parseAllowedHosts(
    options.allowedHosts ?? env.ALLOWED_HOSTS ?? DEFAULT_ALLOWED_HOSTS,
  );
  const allowedOrigins = parseAllowedOrigins(options.allowedOrigins ?? env.ALLOWED_ORIGINS ?? []);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!matchHost(req.get('Host'), allowedHosts)) {
      res.status(400).json({ error: 'Invalid Host header' });
      return;
    }

    const origin = req.get('Origin');
    if (origin !== undefined) {
      const normalizedOrigin = normalizeHttpOrigin(origin);
      if (!normalizedOrigin || !allowedOrigins.has(normalizedOrigin)) {
        res.status(403).json({ error: 'Origin not allowed' });
        return;
      }
    }

    next();
  };
}

export function assertListenerSecurity(options: ListenerSecurityOptions): void {
  const listenerHost = options.host.trim().toLowerCase();
  const hostForParsing = isIP(listenerHost) === 6 ? `[${listenerHost}]` : listenerHost;
  const parsed = parseHost(hostForParsing);
  if (!parsed || parsed.port !== undefined) {
    throw new Error('HOST must be a valid IP address or hostname without a port');
  }

  const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const isLoopback =
    hostname === 'localhost' ||
    hostname === '::1' ||
    (isIP(hostname) === 4 && hostname.startsWith('127.'));
  const isWildcard = hostname === '0.0.0.0' || hostname === '::';

  if (!isLoopback && !options.allowRemoteAccess) {
    throw new Error(
      'ALLOW_REMOTE_ACCESS=true is required for non-loopback or wildcard HOST values',
    );
  }
  if (isWildcard && (!options.allowedHosts || options.allowedHosts.length === 0)) {
    throw new Error('Wildcard HOST values require explicit ALLOWED_HOSTS');
  }
  if (options.allowedHosts) {
    parseAllowedHosts(options.allowedHosts);
  }
}

export const httpSecurityMiddleware: RequestHandler = createHttpSecurityMiddleware();
