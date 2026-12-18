import type { SessionRecord, SessionStatus, SessionStore, TurnEntry } from '@reaatech/agent-mesh';
import { env } from '@reaatech/agent-mesh';
import type { Pool } from 'pg';

const TABLE = 'agent_mesh_sessions';
const DEFAULT_OWNER = { principalId: 'default', tenantId: 'default' };

export interface SessionOwner {
  principalId: string;
  tenantId: string;
}

interface OwnedSessionRecord extends SessionRecord {
  principal_id: string;
  tenant_id: string;
}

interface SessionRow {
  session_id: string;
  user_id: string;
  employee_id: string;
  status: SessionStatus;
  active_agent: string;
  turn_history: TurnEntry[];
  workflow_state: Record<string, unknown>;
  metadata: Record<string, unknown> | null;
  principal_id?: string | null;
  tenant_id?: string | null;
  created_at: string;
  updated_at: string;
  ttl: Date | null;
}

function recordOwner(record: SessionRecord): SessionOwner {
  const owned = record as SessionRecord & Partial<OwnedSessionRecord>;
  return {
    principalId: owned.principal_id ?? DEFAULT_OWNER.principalId,
    tenantId: owned.tenant_id ?? DEFAULT_OWNER.tenantId,
  };
}

function mapRow(row: SessionRow): OwnedSessionRecord {
  return {
    session_id: row.session_id,
    user_id: row.user_id,
    employee_id: row.employee_id,
    status: row.status,
    active_agent: row.active_agent,
    turn_history: row.turn_history ?? [],
    workflow_state: row.workflow_state ?? {},
    metadata: row.metadata ?? undefined,
    principal_id: row.principal_id ?? DEFAULT_OWNER.principalId,
    tenant_id: row.tenant_id ?? DEFAULT_OWNER.tenantId,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ttl: row.ttl ?? new Date(0),
  };
}

export class PostgresSessionStore implements SessionStore {
  constructor(private readonly pool: Pool) {}

  async create(record: SessionRecord): Promise<void> {
    const owner = recordOwner(record);
    await this.pool.query(
      `INSERT INTO ${TABLE}
        (session_id, user_id, employee_id, status, active_agent, turn_history, workflow_state, metadata, principal_id, tenant_id, created_at, updated_at, ttl)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13)`,
      [
        record.session_id,
        record.user_id,
        record.employee_id,
        record.status,
        record.active_agent,
        JSON.stringify(record.turn_history),
        JSON.stringify(record.workflow_state),
        record.metadata ? JSON.stringify(record.metadata) : null,
        owner.principalId,
        owner.tenantId,
        record.created_at,
        record.updated_at,
        record.ttl,
      ],
    );
  }

  async get(sessionId: string, owner: SessionOwner = DEFAULT_OWNER): Promise<SessionRecord | null> {
    const res = await this.pool.query<SessionRow>(
      `SELECT * FROM ${TABLE}
       WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3 AND ttl > now()`,
      [sessionId, owner.principalId, owner.tenantId],
    );
    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async getActiveByUser(
    userId: string,
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<SessionRecord | null> {
    const res = await this.pool.query<SessionRow>(
      `SELECT * FROM ${TABLE}
       WHERE user_id = $1 AND principal_id = $2 AND tenant_id = $3
         AND status = 'active' AND ttl > now()
       ORDER BY updated_at DESC LIMIT 1`,
      [userId, owner.principalId, owner.tenantId],
    );
    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async appendTurn(
    sessionId: string,
    turn: TurnEntry,
    opts: { maxTurns: number; ttlMs: number },
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<{ turn_history: TurnEntry[] }>(
        `SELECT turn_history FROM ${TABLE}
         WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3 AND ttl > now()
         FOR UPDATE`,
        [sessionId, owner.principalId, owner.tenantId],
      );
      if (res.rowCount === 0) {
        await client.query('ROLLBACK');
        throw new Error('Session not found');
      }
      const current = (res.rows[0]?.turn_history ?? []).slice(-opts.maxTurns + 1);
      const next = [...current, turn];
      await client.query(
        `UPDATE ${TABLE} SET turn_history = $4::jsonb, updated_at = $5, ttl = $6
         WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3`,
        [
          sessionId,
          owner.principalId,
          owner.tenantId,
          JSON.stringify(next),
          new Date().toISOString(),
          new Date(Date.now() + opts.ttlMs),
        ],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateWorkflowState(
    sessionId: string,
    workflowState: Record<string, unknown>,
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${TABLE} SET workflow_state = $4::jsonb, updated_at = $5
       WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3 AND ttl > now()`,
      [
        sessionId,
        owner.principalId,
        owner.tenantId,
        JSON.stringify(workflowState),
        new Date().toISOString(),
      ],
    );
  }

  async seed(
    sessionId: string,
    data: { turn_history: TurnEntry[]; workflow_state: Record<string, unknown> },
    owner: SessionOwner = DEFAULT_OWNER,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${TABLE} SET turn_history = $4::jsonb, workflow_state = $5::jsonb, updated_at = $6
       WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3 AND ttl > now()`,
      [
        sessionId,
        owner.principalId,
        owner.tenantId,
        JSON.stringify(data.turn_history),
        JSON.stringify(data.workflow_state),
        new Date().toISOString(),
      ],
    );
  }

  async close(
    sessionId: string,
    status: Exclude<SessionStatus, 'active'>,
    opts?: { ttlMs: number; owner?: SessionOwner },
  ): Promise<void> {
    const owner = opts?.owner ?? DEFAULT_OWNER;
    const ttlMs = opts?.ttlMs ?? env.SESSION_TTL_MINUTES * 60 * 1000;
    await this.pool.query(
      `UPDATE ${TABLE} SET status = $4, updated_at = $5, ttl = $6
       WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3 AND ttl > now()`,
      [
        sessionId,
        owner.principalId,
        owner.tenantId,
        status,
        new Date().toISOString(),
        new Date(Date.now() + ttlMs),
      ],
    );
  }
}
