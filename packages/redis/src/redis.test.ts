import type { CircuitBreakerState, SessionRecord } from '@reaatech/agent-mesh';
import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { RedisBreakerStore } from './breaker.store.js';
import { RedisSessionStore } from './session.store.js';

// Minimal in-memory ioredis fake — enough to exercise the adapters' logic
// (real cross-instance behaviour needs a live server; see package README).
class FakeRedis {
  store = new Map<string, string>();
  expiries = new Map<string, number>();
  // biome-ignore lint/suspicious/noExplicitAny: variadic SET modifiers (PX/NX/KEEPTTL)
  async set(key: string, value: string, ...args: any[]): Promise<'OK' | null> {
    if (args.includes('NX') && this.store.has(key)) {
      return null;
    }
    this.store.set(key, value);
    if (!args.includes('KEEPTTL')) {
      this.expiries.delete(key);
    }
    const px = args.indexOf('PX');
    if (px >= 0) {
      this.expiries.set(key, Date.now() + Number(args[px + 1]));
    }
    return 'OK';
  }
  async get(key: string): Promise<string | null> {
    const expiry = this.expiries.get(key);
    if (expiry !== undefined && expiry <= Date.now()) {
      this.store.delete(key);
      this.expiries.delete(key);
      return null;
    }
    return this.store.get(key) ?? null;
  }
  async del(key: string): Promise<number> {
    this.expiries.delete(key);
    return this.store.delete(key) ? 1 : 0;
  }
  async mget(keys: string[]): Promise<(string | null)[]> {
    return keys.map((k) => this.store.get(k) ?? null);
  }
  async pttl(key: string): Promise<number> {
    if (!this.store.has(key)) return -2;
    const expiry = this.expiries.get(key);
    return expiry === undefined ? -1 : Math.max(0, expiry - Date.now());
  }
  async scan(_cursor: string, _m: string, match: string): Promise<[string, string[]]> {
    const prefix = match.replace(/\*/g, '');
    return ['0', [...this.store.keys()].filter((k) => k.startsWith(prefix))];
  }
}

function makeSession(
  overrides: Partial<SessionRecord> & { principal_id?: string; tenant_id?: string } = {},
): SessionRecord & { principal_id?: string; tenant_id?: string } {
  const now = new Date();
  return {
    session_id: 's1',
    user_id: 'u1',
    employee_id: 'e1',
    status: 'active',
    active_agent: 'a1',
    turn_history: [],
    workflow_state: {},
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    ttl: new Date(now.getTime() + 60_000),
    ...overrides,
  };
}

describe('FakeRedis', () => {
  it('removes every wildcard from scan match prefixes', async () => {
    const redis = new FakeRedis();
    await redis.set('am:breaker:first', '{}');
    await redis.set('other:breaker:first', '{}');

    const [, keys] = await redis.scan('0', 'MATCH', 'am:*breaker:*');

    expect(keys).toEqual(['am:breaker:first']);
  });
});

describe('RedisSessionStore', () => {
  it('round-trips a session lifecycle', async () => {
    const store = new RedisSessionStore(new FakeRedis() as unknown as Redis);
    await store.create(makeSession());

    const active = await store.getActiveByUser('u1');
    expect(active?.session_id).toBe('s1');
    expect(active?.ttl).toBeInstanceOf(Date);

    await store.appendTurn(
      's1',
      { role: 'user', content: 'hi', timestamp: new Date().toISOString() },
      {
        maxTurns: 10,
        ttlMs: 60_000,
      },
    );
    expect((await store.get('s1'))?.turn_history).toHaveLength(1);

    await store.close('s1', 'completed');
    expect((await store.get('s1'))?.status).toBe('completed');
    expect(await store.getActiveByUser('u1')).toBeNull();
  });

  it('namespaces identical users and guessed IDs by principal and tenant', async () => {
    const redis = new FakeRedis();
    const store = new RedisSessionStore(redis as unknown as Redis);
    const ownerA = { principalId: 'principal-a', tenantId: 'tenant-a' };
    const ownerB = { principalId: 'principal-b', tenantId: 'tenant-b' };
    await store.create(
      makeSession({
        session_id: crypto.randomUUID(),
        user_id: 'shared-user',
        principal_id: 'principal-a',
        tenant_id: 'tenant-a',
      }),
    );
    const sessionB = makeSession({
      session_id: crypto.randomUUID(),
      user_id: 'shared-user',
      principal_id: 'principal-b',
      tenant_id: 'tenant-b',
    });
    await store.create(sessionB);

    expect((await store.getActiveByUser('shared-user', ownerB))?.session_id).toBe(
      sessionB.session_id,
    );
    expect(await store.get(sessionB.session_id, ownerA)).toBeNull();
    expect(
      [...redis.store.keys()].some(
        (key) => key.includes('tenant:tenant-b:principal:principal-b') && key.includes(':user:'),
      ),
    ).toBe(true);
  });

  it('expires a closed session after the normal TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const redis = new FakeRedis();
      const store = new RedisSessionStore(redis as unknown as Redis);
      const owner = { principalId: 'principal-a', tenantId: 'tenant-a' };
      const session = makeSession({
        principal_id: owner.principalId,
        tenant_id: owner.tenantId,
      });
      await store.create(session);
      await store.close(session.session_id, 'completed', { ttlMs: 30 * 60 * 1000, owner });

      const key = [...redis.store.keys()].find((candidate) => candidate.includes(':session:s1'));
      expect(key).toBeDefined();
      expect(await redis.pttl(key ?? '')).toBe(30 * 60 * 1000);
      expect((await store.get(session.session_id, owner))?.status).toBe('completed');

      vi.advanceTimersByTime(30 * 60 * 1000 + 1);
      expect(await store.get(session.session_id, owner)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RedisBreakerStore', () => {
  it('persists/loads state and elects a single leader', async () => {
    const redis = new FakeRedis() as unknown as Redis;
    const store = new RedisBreakerStore(redis);
    const state: CircuitBreakerState = {
      agent_id: 'a1',
      state: 'OPEN',
      failure_count: 3,
      success_count: 0,
      last_state_change: Date.now(),
      half_open_calls: 0,
      backoff_multiplier: 1,
    };
    await store.persist(state, 'inst-1');
    expect((await store.load('a1'))?.state).toBe('OPEN');
    expect((await store.loadAll()).size).toBe(1);

    const first = await store.acquireLeadership('inst-1', 30_000);
    expect(first.isLeader).toBe(true);
    const second = await store.acquireLeadership('inst-2', 30_000);
    expect(second.isLeader).toBe(false);
    expect(second.leaderId).toBe('inst-1');
  });
});
