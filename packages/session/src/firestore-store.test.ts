import { type Firestore, Timestamp } from '@google-cloud/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFirestore } from './firestoreClient.js';
import { FirestoreSessionStore } from './session.store.js';

vi.mock('./firestoreClient.js', () => ({ getFirestore: vi.fn() }));

const getFirestoreMock = vi.mocked(getFirestore);
const owner = { principalId: 'principal-a', tenantId: 'tenant-a' };

describe('FirestoreSessionStore ownership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('includes principal and tenant in active-session queries', async () => {
    const filters: unknown[][] = [];
    const query = {
      where(field: string, operator: string, value: unknown) {
        filters.push([field, operator, value]);
        return this;
      },
      limit() {
        return this;
      },
      async get() {
        return { empty: true, docs: [] };
      },
    };
    getFirestoreMock.mockResolvedValue({
      collection: () => query,
    } as unknown as Firestore);

    const store = new FirestoreSessionStore();
    expect(await store.getActiveByUser('shared-user', owner)).toBeNull();
    expect(filters).toEqual(
      expect.arrayContaining([
        ['principal_id', '==', 'principal-a'],
        ['tenant_id', '==', 'tenant-a'],
        ['user_id', '==', 'shared-user'],
      ]),
    );
  });

  it('sets close-time TTL without deleting the field', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const now = new Date();
      const data = {
        user_id: 'user-1',
        employee_id: 'employee-1',
        status: 'active',
        active_agent: 'agent-a',
        turn_history: [],
        workflow_state: {},
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        principal_id: owner.principalId,
        tenant_id: owner.tenantId,
        ttl: Timestamp.fromDate(new Date(now.getTime() + 60_000)),
      };
      const update = vi.fn(async (_data: Record<string, unknown>) => undefined);
      const document = {
        async get() {
          return { exists: true, id: 'session-1', data: () => data };
        },
        update,
      };
      getFirestoreMock.mockResolvedValue({
        collection: () => ({ doc: () => document }),
      } as unknown as Firestore);

      const store = new FirestoreSessionStore();
      await store.close('session-1', 'completed', { ttlMs: 30 * 60 * 1000, owner });

      const updateData = update.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(updateData.status).toBe('completed');
      expect(updateData.ttl).toBeInstanceOf(Timestamp);
      expect((updateData.ttl as Timestamp).toDate().toISOString()).toBe('2026-01-01T00:30:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });
});
