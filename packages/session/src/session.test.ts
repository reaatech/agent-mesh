import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFirestore, resetFirestore } from './index.js';
import {
  appendTurn,
  closeSession,
  createSession,
  getActiveSession,
  getSessionById,
  resumeSession,
} from './session.service.js';
import { InMemorySessionStore, resetSessionStore, setSessionStore } from './session.store.js';

describe('@reaatech/agent-mesh-session', () => {
  it('should export firestore client factory', () => {
    expect(typeof getFirestore).toBe('function');
  });

  it('should export reset function', () => {
    expect(typeof resetFirestore).toBe('function');
  });
});

describe('SessionStore (injected InMemory backend)', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetSessionStore();
  });

  it('drives the full session lifecycle through the service functions', async () => {
    setSessionStore(new InMemorySessionStore());

    const created = await createSession({
      userId: 'user-1',
      employeeId: 'emp-1',
      activeAgent: 'agent-a',
    });
    expect(created.status).toBe('active');

    const active = await getActiveSession('user-1');
    expect(active?.session_id).toBe(created.session_id);

    await appendTurn(created.session_id, {
      role: 'user',
      content: 'hello',
      timestamp: new Date().toISOString(),
    });
    const withTurn = await getSessionById(created.session_id);
    expect(withTurn?.turn_history).toHaveLength(1);

    const resumed = await resumeSession(created.session_id);
    expect(resumed?.session_id).not.toBe(created.session_id);
    expect(resumed?.turn_history).toHaveLength(1);

    // prior session is closed → no longer the active one
    const priorClosed = await getSessionById(created.session_id);
    expect(priorClosed?.status).toBe('completed');
    await closeSession(resumed?.session_id ?? '', 'completed');
    expect(await getActiveSession('user-1')).toBeNull();
  });

  it('isolates identical user IDs and guessed IDs by principal and tenant', async () => {
    setSessionStore(new InMemorySessionStore());
    const ownerA = { principalId: 'principal-a', tenantId: 'tenant-a' };
    const ownerB = { principalId: 'principal-b', tenantId: 'tenant-b' };
    const sessionA = await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-a',
      owner: ownerA,
      metadata: { orgId: 'untrusted-host-org' },
    });
    const sessionB = await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-b',
      owner: ownerB,
    });

    expect((await getActiveSession('shared-user', ownerA))?.session_id).toBe(sessionA.session_id);
    expect((await getActiveSession('shared-user', ownerB))?.session_id).toBe(sessionB.session_id);
    expect(await getSessionById(sessionA.session_id, ownerB)).toBeNull();
    expect(await resumeSession(sessionA.session_id, ownerB)).toBeNull();
    await expect(
      appendTurn(
        sessionA.session_id,
        { role: 'user', content: 'cross-principal write', timestamp: new Date().toISOString() },
        ownerB,
      ),
    ).rejects.toThrow('Session not found');
    expect((await getSessionById(sessionA.session_id, ownerA))?.turn_history).toHaveLength(0);
    expect((await getSessionById(sessionA.session_id, ownerA))?.metadata).toEqual({
      orgId: 'untrusted-host-org',
    });
  });

  it('retains closed sessions for the normal TTL and then expires them', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    setSessionStore(new InMemorySessionStore());
    const owner = { principalId: 'principal-a', tenantId: 'tenant-a' };
    const session = await createSession({
      userId: 'user-1',
      employeeId: 'employee-1',
      activeAgent: 'agent-a',
      owner,
    });

    await closeSession(session.session_id, 'completed', owner);
    const closed = await getSessionById(session.session_id, owner);
    expect(closed?.status).toBe('completed');
    expect(closed?.ttl.toISOString()).toBe('2026-01-01T00:30:00.000Z');

    vi.advanceTimersByTime(30 * 60 * 1000 + 1);
    expect(await getSessionById(session.session_id, owner)).toBeNull();
  });
});
