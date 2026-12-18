import crypto from 'node:crypto';
import { env } from '@reaatech/agent-mesh';
import { logAuthRequest } from '@reaatech/agent-mesh-observability';
import { DEFAULT_SESSION_OWNER, type SessionOwner } from '@reaatech/agent-mesh-session';
import type { NextFunction, Request, Response } from 'express';

export type AuthContext = SessionOwner;

export interface AuthenticatedRequest extends Request {
  authContext?: AuthContext;
}

interface ApiKeyIdentity extends AuthContext {
  apiKey: string;
}

interface CachedKeyValidation {
  context: AuthContext | null;
  configurationFingerprint: string;
  timestamp: number;
}

const KEY_FINGERPRINT_SECRET = crypto.randomBytes(32);
const keyCache = new Map<string, CachedKeyValidation>();
const MAX_KEY_CACHE_SIZE = 10000;
const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedExpectedApiKey: { value: string; timestamp: number } | null = null;

function evictStaleKeyCacheEntries(): void {
  if (keyCache.size < MAX_KEY_CACHE_SIZE) {
    return;
  }
  const now = Date.now();
  const keysToDelete: string[] = [];
  for (const [key, entry] of keyCache) {
    if (now - entry.timestamp >= CACHE_TTL_MS) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete.slice(0, keyCache.size - MAX_KEY_CACHE_SIZE + 100)) {
    keyCache.delete(key);
  }
}

async function loadExpectedApiKey(): Promise<string | null> {
  if (cachedExpectedApiKey && Date.now() - cachedExpectedApiKey.timestamp < CACHE_TTL_MS) {
    return cachedExpectedApiKey.value;
  }

  if (env.API_KEY_SECRET_NAME) {
    const { SecretManagerServiceClient } = await import('@google-cloud/secret-manager');
    const client = new SecretManagerServiceClient();
    const [version] = await client.accessSecretVersion({
      name: env.API_KEY_SECRET_NAME,
    });
    const secret = version.payload?.data?.toString().trim();

    if (secret) {
      cachedExpectedApiKey = { value: secret, timestamp: Date.now() };
      return secret;
    }
  }

  if (env.API_KEY) {
    cachedExpectedApiKey = { value: env.API_KEY, timestamp: Date.now() };
  }
  return env.API_KEY ?? null;
}

function parseIdentities(defaultApiKey: string | null): ApiKeyIdentity[] {
  const identities: ApiKeyIdentity[] = defaultApiKey
    ? [{ apiKey: defaultApiKey, ...DEFAULT_SESSION_OWNER }]
    : [];
  const configured = process.env.API_KEY_IDENTITIES_JSON;
  if (configured === undefined) {
    if (identities.length === 0) {
      throw new Error('No API key identities configured');
    }
    return identities;
  }

  let value: unknown;
  try {
    value = JSON.parse(configured);
  } catch {
    throw new Error('API_KEY_IDENTITIES_JSON must be valid JSON');
  }
  if (!Array.isArray(value)) {
    throw new Error('API_KEY_IDENTITIES_JSON must be an array');
  }

  const fingerprints = new Set(defaultApiKey ? [keyFingerprint(defaultApiKey)] : []);
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid API key identity');
    }
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.apiKey !== 'string' ||
      !candidate.apiKey.trim() ||
      typeof candidate.principalId !== 'string' ||
      !candidate.principalId.trim() ||
      typeof candidate.tenantId !== 'string' ||
      !candidate.tenantId.trim()
    ) {
      throw new Error('Invalid API key identity');
    }

    const identity = {
      apiKey: candidate.apiKey.trim(),
      principalId: candidate.principalId.trim(),
      tenantId: candidate.tenantId.trim(),
    };
    const fingerprint = keyFingerprint(identity.apiKey);
    if (fingerprints.has(fingerprint)) {
      throw new Error('Duplicate API key identity');
    }
    fingerprints.add(fingerprint);
    identities.push(identity);
  }
  if (identities.length === 0) {
    throw new Error('No API key identities configured');
  }
  return identities;
}

function keyFingerprint(key: string): string {
  return keyDigest(key).toString('base64url');
}

function keyDigest(key: string): Buffer {
  return crypto.createHmac('sha256', KEY_FINGERPRINT_SECRET).update(key).digest();
}

function keysEqual(left: string, right: string): boolean {
  return crypto.timingSafeEqual(keyDigest(left), keyDigest(right));
}

async function validateApiKey(key: string): Promise<AuthContext | null> {
  const trimmedKey = key.trim();
  if (!trimmedKey) {
    return null;
  }

  evictStaleKeyCacheEntries();
  const identities = parseIdentities(await loadExpectedApiKey());
  const configurationFingerprint = keyFingerprint(JSON.stringify(identities));
  const fingerprint = keyFingerprint(trimmedKey);
  const cached = keyCache.get(fingerprint);
  if (
    cached &&
    cached.configurationFingerprint === configurationFingerprint &&
    Date.now() - cached.timestamp < CACHE_TTL_MS
  ) {
    return cached.context;
  }

  let context: AuthContext | null = null;
  for (const identity of identities) {
    if (keysEqual(trimmedKey, identity.apiKey)) {
      context = { principalId: identity.principalId, tenantId: identity.tenantId };
    }
  }
  keyCache.set(fingerprint, { context, configurationFingerprint, timestamp: Date.now() });
  return context;
}

export function getAuthContext(req: Request): AuthContext | null {
  const context = (req as AuthenticatedRequest).authContext;
  if (!context?.principalId || !context.tenantId) {
    return null;
  }
  return { principalId: context.principalId, tenantId: context.tenantId };
}

/**
 * Authenticates `x-api-key`. API_KEY remains the default owner. The optional
 * API_KEY_IDENTITIES_JSON value is an array of
 * `{ "apiKey": "...", "principalId": "...", "tenantId": "..." }` objects.
 */
export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const requestId = crypto.randomUUID();
  const apiKey = String(req.headers['x-api-key'] ?? '');

  if (!apiKey.trim()) {
    logAuthRequest(requestId, 'failure', { reason: 'missing_api_key' });
    res.status(401).json({
      error: 'Authentication required',
      message: 'Missing x-api-key header',
    });
    return;
  }

  let context: AuthContext | null;
  try {
    context = await validateApiKey(apiKey);
  } catch {
    logAuthRequest(requestId, 'failure', { reason: 'validation_error' });
    res.status(503).json({
      error: 'Authentication unavailable',
      message: 'Unable to validate API key at this time',
    });
    return;
  }

  if (!context) {
    logAuthRequest(requestId, 'failure', { reason: 'invalid_api_key' });
    res.status(401).json({
      error: 'Authentication failed',
      message: 'Invalid API key',
    });
    return;
  }

  logAuthRequest(requestId, 'success', {
    principalId: context.principalId,
    tenantId: context.tenantId,
  });
  (req as AuthenticatedRequest).authContext = context;
  (req as Request & { requestId: string }).requestId = requestId;
  next();
}

export function clearAuthCache(): void {
  keyCache.clear();
  cachedExpectedApiKey = null;
}
