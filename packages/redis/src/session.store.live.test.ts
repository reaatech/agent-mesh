import { randomUUID } from 'node:crypto';
import type { SessionRecord, TurnEntry } from '@reaatech/agent-mesh';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisSessionStore, type SessionOwner } from './session.store.js';

const redisUrl = process.env.REDIS_URL;
const describeLive = describe.skipIf(!redisUrl);
const runPrefix = `agent-mesh:live:${process.pid}:${randomUUID()}:`;
const redis = redisUrl ? new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 }) : null;

type OwnedSessionRecord = SessionRecord & { principal_id: string; tenant_id: string };

function makeSession(
  owner: SessionOwner,
  overrides: Partial<SessionRecord> = {},
): OwnedSessionRecord {
  const now = new Date();
  return {
    session_id: randomUUID(),
    user_id: 'shared-user',
    employee_id: 'employee-1',
    status: 'active',
    active_agent: 'agent-1',
    turn_history: [],
    workflow_state: {},
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    ttl: new Date(now.getTime() + 60_000),
    principal_id: owner.principalId,
    tenant_id: owner.tenantId,
    ...overrides,
  };
}

function sessionKey(prefix: string, owner: SessionOwner, sessionId: string): string {
  return `${prefix}tenant:${encodeURIComponent(owner.tenantId)}:principal:${encodeURIComponent(owner.principalId)}:session:${encodeURIComponent(sessionId)}`;
}

async function cleanupPrefix(client: Redis, prefix: string): Promise<void> {
  let cursor = '0';
  const keys: string[] = [];
  do {
    const result = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
    cursor = result[0];
    keys.push(...result[1]);
  } while (cursor !== '0');
  if (keys.length > 0) {
    await client.del(...keys);
  }
}

async function withStore(
  run: (store: RedisSessionStore, prefix: string, client: Redis) => Promise<void>,
): Promise<void> {
  if (!redis) {
    throw new Error('REDIS_URL is required for live Redis tests');
  }
  const prefix = `${runPrefix}${randomUUID()}:`;
  const store = new RedisSessionStore(redis, { keyPrefix: prefix });
  try {
    await run(store, prefix, redis);
  } finally {
    await cleanupPrefix(redis, prefix);
  }
}

async function waitForExpiry(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_500;
  while (!(await check())) {
    if (Date.now() >= deadline) {
      throw new Error('Backend entry did not expire before the test deadline');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describeLive('RedisSessionStore live ownership and expiry', () => {
  beforeAll(async () => {
    await redis?.connect();
  });

  afterAll(async () => {
    if (!redis) {
      return;
    }
    try {
      await cleanupPrefix(redis, runPrefix);
    } finally {
      if (redis.status === 'ready') {
        await redis.quit();
      } else {
        redis.disconnect();
      }
    }
  });

  it('isolates active lookups and guessed session IDs for the same user', async () => {
    await withStore(async (store) => {
      const ownerA = { principalId: 'principal-a', tenantId: 'tenant-a' };
      const ownerB = { principalId: 'principal-b', tenantId: 'tenant-b' };
      const sessionA = makeSession(ownerA);
      const sessionB = makeSession(ownerB);
      await store.create(sessionA);
      await store.create(sessionB);

      expect((await store.getActiveByUser('shared-user', ownerA))?.session_id).toBe(
        sessionA.session_id,
      );
      expect((await store.getActiveByUser('shared-user', ownerB))?.session_id).toBe(
        sessionB.session_id,
      );
      expect((await store.get(sessionA.session_id, ownerA))?.user_id).toBe('shared-user');
      expect((await store.get(sessionB.session_id, ownerB))?.user_id).toBe('shared-user');
      expect(await store.get(sessionA.session_id, ownerB)).toBeNull();
      expect(await store.get(sessionB.session_id, ownerA)).toBeNull();
    });
  });

  it('allows owned updates and rejects cross-principal mutations', async () => {
    await withStore(async (store) => {
      const ownerA = { principalId: 'principal-a', tenantId: 'tenant-a' };
      const ownerB = { principalId: 'principal-b', tenantId: 'tenant-b' };
      const sessionA = makeSession(ownerA);
      const sessionB = makeSession(ownerB);
      await store.create(sessionA);
      await store.create(sessionB);
      const turn: TurnEntry = {
        role: 'user',
        content: 'owner A turn',
        timestamp: new Date().toISOString(),
      };

      await store.appendTurn(sessionA.session_id, turn, { maxTurns: 10, ttlMs: 60_000 }, ownerA);
      await store.updateWorkflowState(sessionA.session_id, { step: 'owned-update' }, ownerA);
      await expect(
        store.appendTurn(sessionA.session_id, turn, { maxTurns: 10, ttlMs: 60_000 }, ownerB),
      ).rejects.toThrow('Session not found');
      await store.updateWorkflowState(sessionA.session_id, { step: 'cross-owner' }, ownerB);
      await store.close(sessionA.session_id, 'completed', { ttlMs: 60_000, owner: ownerB });

      const updatedA = await store.get(sessionA.session_id, ownerA);
      expect(updatedA?.status).toBe('active');
      expect(updatedA?.turn_history).toEqual([turn]);
      expect(updatedA?.workflow_state).toEqual({ step: 'owned-update' });
      expect((await store.get(sessionB.session_id, ownerB))?.turn_history).toEqual([]);
    });
  });

  it('keeps a closed session readable until its real Redis TTL expires', async () => {
    await withStore(async (store, prefix, client) => {
      const owner = { principalId: 'principal-a', tenantId: 'tenant-a' };
      const session = makeSession(owner);
      await store.create(session);
      await store.close(session.session_id, 'completed', { ttlMs: 500, owner });

      const key = sessionKey(prefix, owner, session.session_id);
      expect((await store.get(session.session_id, owner))?.status).toBe('completed');
      expect(await store.getActiveByUser('shared-user', owner)).toBeNull();
      const backendTtl = await client.pttl(key);
      expect(backendTtl).toBeGreaterThan(0);
      expect(backendTtl).toBeLessThanOrEqual(500);

      await waitForExpiry(async () => (await client.get(key)) === null);
      expect(await client.pttl(key)).toBe(-2);
      expect(await store.get(session.session_id, owner)).toBeNull();
    });
  });
});
