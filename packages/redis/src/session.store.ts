import type { SessionRecord, SessionStatus, SessionStore, TurnEntry } from '@reaatech/agent-mesh';
import { env } from '@reaatech/agent-mesh';
import type { Redis } from 'ioredis';

const DEFAULT_OWNER = { principalId: 'default', tenantId: 'default' };

export interface SessionOwner {
  principalId: string;
  tenantId: string;
}

interface OwnedSessionRecord extends SessionRecord {
  principal_id: string;
  tenant_id: string;
}

function recordOwner(record: SessionRecord): SessionOwner {
  const owned = record as SessionRecord & Partial<OwnedSessionRecord>;
  return {
    principalId: owned.principal_id ?? DEFAULT_OWNER.principalId,
    tenantId: owned.tenant_id ?? DEFAULT_OWNER.tenantId,
  };
}

function ownedRecord(record: SessionRecord): OwnedSessionRecord {
  const owner = recordOwner(record);
  return { ...record, principal_id: owner.principalId, tenant_id: owner.tenantId };
}

function keyPart(value: string): string {
  return encodeURIComponent(value);
}

export class RedisSessionStore implements SessionStore {
  private readonly prefix: string;

  constructor(
    private readonly redis: Redis,
    opts: { keyPrefix?: string } = {},
  ) {
    this.prefix = opts.keyPrefix ?? 'am:';
  }

  private ownerPrefix(owner: SessionOwner): string {
    return `${this.prefix}tenant:${keyPart(owner.tenantId)}:principal:${keyPart(owner.principalId)}`;
  }

  private sessionKey(id: string, owner: SessionOwner): string {
    return `${this.ownerPrefix(owner)}:session:${keyPart(id)}`;
  }

  private userActiveKey(userId: string, owner: SessionOwner): string {
    return `${this.ownerPrefix(owner)}:user:${keyPart(userId)}:active`;
  }

  private static serialize(record: SessionRecord): string {
    const owned = ownedRecord(record);
    return JSON.stringify({ ...owned, ttl: owned.ttl.toISOString() });
  }

  private static deserialize(raw: string): OwnedSessionRecord {
    const obj = JSON.parse(raw) as Omit<SessionRecord, 'ttl'> & {
      ttl: string;
      principal_id?: string;
      tenant_id?: string;
    };
    return ownedRecord({ ...obj, ttl: new Date(obj.ttl) } as SessionRecord);
  }

  private ttlMs(record: SessionRecord): number {
    return record.ttl.getTime() - Date.now();
  }

  async create(record: SessionRecord): Promise<void> {
    const owner = recordOwner(record);
    const ttlMs = this.ttlMs(record);
    if (ttlMs <= 0) {
      return;
    }
    const value = RedisSessionStore.serialize(record);
    await this.redis.set(this.sessionKey(record.session_id, owner), value, 'PX', ttlMs);
    await this.redis.set(this.userActiveKey(record.user_id, owner), record.session_id, 'PX', ttlMs);
  }

  async get(sessionId: string, owner: SessionOwner = DEFAULT_OWNER): Promise<SessionRecord | null> {
    const raw = await this.redis.get(this.sessionKey(sessionId, owner));
    if (!raw) {
      return null;
    }
    const record = RedisSessionStore.deserialize(raw);
    if (
      record.principal_id !== owner.principalId ||
      record.tenant_id !== owner.tenantId ||
      this.ttlMs(record) <= 0
    ) {
      return null;
    }
    return record;
  }

  async getActiveByUser(
    userId: string,
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<SessionRecord | null> {
    const id = await this.redis.get(this.userActiveKey(userId, owner));
    if (!id) {
      return null;
    }
    const record = await this.get(id, owner);
    return record && record.user_id === userId && record.status === 'active' ? record : null;
  }

  async appendTurn(
    sessionId: string,
    turn: TurnEntry,
    opts: { maxTurns: number; ttlMs: number },
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<void> {
    const record = await this.get(sessionId, owner);
    if (!record) {
      throw new Error('Session not found');
    }
    record.turn_history = [...record.turn_history.slice(-opts.maxTurns + 1), turn];
    record.updated_at = new Date().toISOString();
    record.ttl = new Date(Date.now() + opts.ttlMs);
    await this.redis.set(
      this.sessionKey(sessionId, owner),
      RedisSessionStore.serialize(record),
      'PX',
      opts.ttlMs,
    );
    await this.redis.set(this.userActiveKey(record.user_id, owner), sessionId, 'PX', opts.ttlMs);
  }

  async updateWorkflowState(
    sessionId: string,
    workflowState: Record<string, unknown>,
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<void> {
    const record = await this.get(sessionId, owner);
    if (!record) {
      return;
    }
    record.workflow_state = workflowState;
    record.updated_at = new Date().toISOString();
    await this.redis.set(
      this.sessionKey(sessionId, owner),
      RedisSessionStore.serialize(record),
      'KEEPTTL',
    );
  }

  async seed(
    sessionId: string,
    data: { turn_history: TurnEntry[]; workflow_state: Record<string, unknown> },
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<void> {
    const record = await this.get(sessionId, owner);
    if (!record) {
      return;
    }
    record.turn_history = data.turn_history;
    record.workflow_state = data.workflow_state;
    record.updated_at = new Date().toISOString();
    await this.redis.set(
      this.sessionKey(sessionId, owner),
      RedisSessionStore.serialize(record),
      'KEEPTTL',
    );
  }

  async close(
    sessionId: string,
    status: Exclude<SessionStatus, 'active'>,
    opts?: { ttlMs: number; owner?: SessionOwner },
  ): Promise<void> {
    const owner = opts?.owner ?? DEFAULT_OWNER;
    const record = await this.get(sessionId, owner);
    if (!record) {
      return;
    }
    const ttlMs = opts?.ttlMs ?? env.SESSION_TTL_MINUTES * 60 * 1000;
    record.status = status;
    record.updated_at = new Date().toISOString();
    record.ttl = new Date(Date.now() + ttlMs);
    await this.redis.set(
      this.sessionKey(sessionId, owner),
      RedisSessionStore.serialize(record),
      'PX',
      ttlMs,
    );
    const activeKey = this.userActiveKey(record.user_id, owner);
    if ((await this.redis.get(activeKey)) === sessionId) {
      await this.redis.del(activeKey);
    }
  }
}
