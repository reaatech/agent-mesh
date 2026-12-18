import { createHmac, randomBytes } from 'node:crypto';
import { env } from '@reaatech/agent-mesh';
import type { NextFunction, Request, Response } from 'express';

interface TokenBucket {
  tokens: number;
  lastRefill: number;
}

const buckets = new Map<string, TokenBucket>();
const KEY_FINGERPRINT_SECRET = randomBytes(32);
const MAX_BUCKETS = 10000;

function evictStaleBuckets(): void {
  if (buckets.size < MAX_BUCKETS) {
    return;
  }
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (now - bucket.lastRefill > 60 * 60 * 1000) {
      buckets.delete(key);
    }
  }

  while (buckets.size >= MAX_BUCKETS) {
    let oldestKey: string | undefined;
    let oldestRefill = Number.POSITIVE_INFINITY;
    for (const [key, bucket] of buckets) {
      if (bucket.lastRefill < oldestRefill) {
        oldestKey = key;
        oldestRefill = bucket.lastRefill;
      }
    }
    if (oldestKey === undefined) {
      return;
    }
    buckets.delete(oldestKey);
  }
}

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

const defaultConfig: RateLimitConfig = {
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
};

const endpointConfigs: Record<string, RateLimitConfig> = {
  '/v1/request': {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
  },
};

function getConfigForEndpoint(path: string): RateLimitConfig {
  for (const [endpoint, config] of Object.entries(endpointConfigs)) {
    if (path.startsWith(endpoint)) {
      return config;
    }
  }
  return defaultConfig;
}

function getClientId(req: Request): string {
  const authenticatedRequest = req as Request & {
    apiKey?: unknown;
    authContext?: { principalId?: unknown };
    principalId?: unknown;
  };
  const principalId =
    authenticatedRequest.authContext?.principalId ?? authenticatedRequest.principalId;
  if (typeof principalId === 'string' && principalId.trim()) {
    return `principal:${principalId.trim()}`;
  }

  const headerApiKey = req.headers['x-api-key'];
  const apiKey =
    typeof authenticatedRequest.apiKey === 'string'
      ? authenticatedRequest.apiKey
      : typeof headerApiKey === 'string'
        ? headerApiKey
        : undefined;
  if (apiKey?.trim()) {
    const digest = createHmac('sha256', KEY_FINGERPRINT_SECRET).update(apiKey.trim()).digest('hex');
    return `key:${digest}`;
  }

  return `ip:${req.ip}`;
}

function refillBucket(bucket: TokenBucket, config: RateLimitConfig): TokenBucket {
  const now = Date.now();
  const elapsed = now - bucket.lastRefill;
  const refillRate = config.maxRequests / config.windowMs;
  const tokensToAdd = elapsed * refillRate;

  return {
    tokens: Math.min(config.maxRequests, bucket.tokens + tokensToAdd),
    lastRefill: now,
  };
}

function tryConsumeToken(
  clientId: string,
  config: RateLimitConfig,
): { allowed: boolean; bucket: TokenBucket } {
  const now = Date.now();
  let bucket = buckets.get(clientId);

  if (!bucket) {
    evictStaleBuckets();
  }

  if (!bucket) {
    bucket = {
      tokens: config.maxRequests,
      lastRefill: now,
    };
  }

  bucket = refillBucket(bucket, config);

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    buckets.set(clientId, bucket);
    return { allowed: true, bucket };
  }

  buckets.set(clientId, bucket);
  return { allowed: false, bucket };
}

function calculateRetryAfter(bucket: TokenBucket, config: RateLimitConfig): number {
  const tokensNeeded = 1 - bucket.tokens;
  const refillRate = config.maxRequests / config.windowMs;
  const secondsNeeded = Math.ceil(tokensNeeded / refillRate / 1000);
  return Math.max(1, secondsNeeded);
}

export function rateLimiterMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!env.ENABLE_RATE_LIMITING) {
    next();
    return;
  }

  const clientId = getClientId(req);
  const config = getConfigForEndpoint(req.path);
  const { allowed, bucket } = tryConsumeToken(clientId, config);

  res.set('X-RateLimit-Limit', config.maxRequests.toString());
  res.set('X-RateLimit-Remaining', Math.floor(bucket.tokens).toString());
  res.set('X-RateLimit-Reset', Math.ceil((bucket.lastRefill + config.windowMs) / 1000).toString());

  if (!allowed) {
    const retryAfter = calculateRetryAfter(bucket, config);
    res.set('Retry-After', retryAfter.toString());

    res.status(429).json({
      error: 'Rate limit exceeded',
      message: 'Too many requests. Please slow down.',
      retry_after: retryAfter,
    });
    return;
  }

  next();
}

export function clearRateLimitBuckets(): void {
  buckets.clear();
}

export function getBucketState(clientId: string): TokenBucket | undefined {
  return buckets.get(clientId);
}

export function getBucketKeys(): string[] {
  return Array.from(buckets.keys());
}
