import { randomUUID } from 'node:crypto';
import type { SessionRecord, TurnEntry } from '@reaatech/agent-mesh';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureSchema } from './schema.js';
import { PostgresSessionStore, type SessionOwner } from './session.store.js';

const postgresUrl = process.env.POSTGRES_URL;
const describeLive = describe.skipIf(!postgresUrl);
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl, max: 1 }) : null;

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

async function withSchema(run: (pool: Pool, schema: string) => Promise<void>): Promise<void> {
  if (!admin || !postgresUrl) {
    throw new Error('POSTGRES_URL is required for live Postgres tests');
  }
  const schema = `agent_mesh_live_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({
    connectionString: postgresUrl,
    max: 4,
    options: `-c search_path=${schema}`,
  });
  try {
    await run(pool, schema);
  } finally {
    try {
      await pool.end();
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  }
}

async function withStore(
  run: (store: PostgresSessionStore, pool: Pool) => Promise<void>,
): Promise<void> {
  await withSchema(async (pool) => {
    await ensureSchema(pool);
    await run(new PostgresSessionStore(pool), pool);
  });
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

describeLive('PostgresSessionStore live ownership and expiry', () => {
  afterAll(async () => {
    await admin?.end();
  });

  it('adds ownership columns and backfills legacy rows with safe defaults', async () => {
    await withSchema(async (pool, schema) => {
      await pool.query(`
        CREATE TABLE agent_mesh_sessions (
          session_id text PRIMARY KEY,
          user_id text NOT NULL,
          employee_id text NOT NULL DEFAULT '',
          status text NOT NULL,
          active_agent text NOT NULL DEFAULT '',
          turn_history jsonb NOT NULL DEFAULT '[]'::jsonb,
          workflow_state jsonb NOT NULL DEFAULT '{}'::jsonb,
          metadata jsonb,
          created_at text NOT NULL,
          updated_at text NOT NULL,
          ttl timestamptz
        )
      `);
      const legacyId = randomUUID();
      await pool.query(
        `INSERT INTO agent_mesh_sessions
          (session_id, user_id, status, created_at, updated_at, ttl)
         VALUES ($1, 'legacy-user', 'active', $2, $2, now() + interval '1 hour')`,
        [legacyId, new Date().toISOString()],
      );

      await ensureSchema(pool);
      await ensureSchema(pool);

      const columns = await pool.query<{
        column_name: string;
        column_default: string;
        is_nullable: string;
      }>(
        `SELECT column_name, column_default, is_nullable
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'agent_mesh_sessions'
           AND column_name IN ('principal_id', 'tenant_id')
         ORDER BY column_name`,
        [schema],
      );
      expect(columns.rows).toEqual([
        { column_name: 'principal_id', column_default: "'default'::text", is_nullable: 'NO' },
        { column_name: 'tenant_id', column_default: "'default'::text", is_nullable: 'NO' },
      ]);
      const legacy = await pool.query<{
        session_id: string;
        principal_id: string;
        tenant_id: string;
      }>(
        'SELECT session_id, principal_id, tenant_id FROM agent_mesh_sessions WHERE session_id = $1',
        [legacyId],
      );
      expect(legacy.rows[0]).toMatchObject({ principal_id: 'default', tenant_id: 'default' });

      const defaultId = randomUUID();
      await pool.query(
        `INSERT INTO agent_mesh_sessions
          (session_id, user_id, status, created_at, updated_at, ttl)
         VALUES ($1, 'new-default-user', 'active', $2, $2, now() + interval '1 hour')`,
        [defaultId, new Date().toISOString()],
      );
      const insertedDefault = await pool.query<{ principal_id: string; tenant_id: string }>(
        'SELECT principal_id, tenant_id FROM agent_mesh_sessions WHERE session_id = $1',
        [defaultId],
      );
      expect(insertedDefault.rows[0]).toEqual({ principal_id: 'default', tenant_id: 'default' });
      const ownerIndex = await pool.query(
        `SELECT 1 FROM pg_indexes
         WHERE schemaname = $1 AND tablename = 'agent_mesh_sessions'
           AND indexname = 'idx_agent_mesh_sessions_owner_user_active'`,
        [schema],
      );
      expect(ownerIndex.rowCount).toBe(1);
    });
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

  it('keeps a closed session readable until its database TTL expires', async () => {
    await withStore(async (store, pool) => {
      const owner = { principalId: 'principal-a', tenantId: 'tenant-a' };
      const session = makeSession(owner);
      await store.create(session);
      await store.close(session.session_id, 'completed', { ttlMs: 500, owner });

      expect((await store.get(session.session_id, owner))?.status).toBe('completed');
      expect(await store.getActiveByUser('shared-user', owner)).toBeNull();
      const liveRow = await pool.query<{ status: string; live: boolean }>(
        `SELECT status, ttl > now() AS live FROM agent_mesh_sessions
         WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3`,
        [session.session_id, owner.principalId, owner.tenantId],
      );
      expect(liveRow.rows[0]).toEqual({ status: 'completed', live: true });

      await waitForExpiry(async () => {
        const result = await pool.query(
          `SELECT 1 FROM agent_mesh_sessions
           WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3 AND ttl > now()`,
          [session.session_id, owner.principalId, owner.tenantId],
        );
        return result.rowCount === 0;
      });
      expect(await store.get(session.session_id, owner)).toBeNull();
      const expiredRow = await pool.query<{ status: string; live: boolean }>(
        `SELECT status, ttl > now() AS live FROM agent_mesh_sessions
         WHERE session_id = $1 AND principal_id = $2 AND tenant_id = $3`,
        [session.session_id, owner.principalId, owner.tenantId],
      );
      expect(expiredRow.rows[0]).toEqual({ status: 'completed', live: false });
    });
  });
});
