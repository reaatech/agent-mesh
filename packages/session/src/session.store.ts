import type {
  SessionStore as CoreSessionStore,
  SessionRecord,
  SessionStatus,
  TurnEntry,
} from '@reaatech/agent-mesh';
import { env } from '@reaatech/agent-mesh';
import { getFirestore } from './firestoreClient.js';
import {
  getSessionRecordOwner,
  isSessionOwnedBy,
  type OwnedSessionRecord,
  resolveSessionOwner,
  type SessionOwner,
} from './session.ownership.js';

export interface SessionStore extends CoreSessionStore {
  get(sessionId: string, owner?: SessionOwner): Promise<SessionRecord | null>;
  getActiveByUser(userId: string, owner?: SessionOwner): Promise<SessionRecord | null>;
  appendTurn(
    sessionId: string,
    turn: TurnEntry,
    opts: { maxTurns: number; ttlMs: number },
    owner?: SessionOwner,
  ): Promise<void>;
  updateWorkflowState(
    sessionId: string,
    workflowState: Record<string, unknown>,
    owner?: SessionOwner,
  ): Promise<void>;
  seed(
    sessionId: string,
    data: { turn_history: TurnEntry[]; workflow_state: Record<string, unknown> },
    owner?: SessionOwner,
  ): Promise<void>;
  close(
    sessionId: string,
    status: Exclude<SessionStatus, 'active'>,
    opts?: { ttlMs: number; owner?: SessionOwner },
  ): Promise<void>;
}

const SESSIONS_COLLECTION = 'sessions';

async function timestampFromDate(date: Date) {
  const { Timestamp } = await import('@google-cloud/firestore');
  return Timestamp.fromDate(date);
}

function mapSessionSnapshot(id: string, data: Record<string, unknown>): OwnedSessionRecord {
  const ttlValue = data.ttl as { toDate?: () => Date } | Date | undefined;
  const ttl = ttlValue instanceof Date ? ttlValue : (ttlValue?.toDate?.() ?? new Date(0));
  const owner = getSessionRecordOwner(data as unknown as SessionRecord);

  return {
    session_id: id,
    user_id: String(data.user_id ?? ''),
    employee_id: String(data.employee_id ?? ''),
    status: data.status as SessionStatus,
    active_agent: String(data.active_agent ?? ''),
    turn_history: (data.turn_history as TurnEntry[] | undefined) ?? [],
    workflow_state: (data.workflow_state as Record<string, unknown> | undefined) ?? {},
    created_at: String(data.created_at ?? new Date().toISOString()),
    updated_at: String(data.updated_at ?? new Date().toISOString()),
    metadata: data.metadata as Record<string, unknown> | undefined,
    principal_id: owner.principalId,
    tenant_id: owner.tenantId,
    ttl,
  };
}

function isLive(record: SessionRecord): boolean {
  return record.ttl.getTime() > Date.now();
}

export class FirestoreSessionStore implements SessionStore {
  async create(record: SessionRecord): Promise<void> {
    const { session_id, ttl, ...rest } = record;
    const owner = getSessionRecordOwner(record);
    await (await getFirestore())
      .collection(SESSIONS_COLLECTION)
      .doc(session_id)
      .create({
        ...rest,
        principal_id: owner.principalId,
        tenant_id: owner.tenantId,
        ttl: await timestampFromDate(ttl),
      });
  }

  async get(sessionId: string, owner = resolveSessionOwner()): Promise<SessionRecord | null> {
    const snapshot = await (await getFirestore())
      .collection(SESSIONS_COLLECTION)
      .doc(sessionId)
      .get();
    if (!snapshot.exists) {
      return null;
    }
    const data = snapshot.data();
    if (!data) {
      return null;
    }
    const record = mapSessionSnapshot(snapshot.id, data as Record<string, unknown>);
    return isSessionOwnedBy(record, owner) && isLive(record) ? record : null;
  }

  async getActiveByUser(
    userId: string,
    owner = resolveSessionOwner(),
  ): Promise<SessionRecord | null> {
    const snapshot = await (await getFirestore())
      .collection(SESSIONS_COLLECTION)
      .where('user_id', '==', userId)
      .where('principal_id', '==', owner.principalId)
      .where('tenant_id', '==', owner.tenantId)
      .where('status', '==', 'active')
      .where('ttl', '>', await timestampFromDate(new Date()))
      .limit(1)
      .get();

    const docSnapshot = snapshot.docs[0];
    if (snapshot.empty || !docSnapshot) {
      return null;
    }
    return mapSessionSnapshot(docSnapshot.id, docSnapshot.data() as Record<string, unknown>);
  }

  async appendTurn(
    sessionId: string,
    turn: TurnEntry,
    opts: { maxTurns: number; ttlMs: number },
    owner = resolveSessionOwner(),
  ): Promise<void> {
    const firestore = await getFirestore();
    const docRef = firestore.collection(SESSIONS_COLLECTION).doc(sessionId);

    await firestore.runTransaction(async (transaction) => {
      const doc = await transaction.get(docRef);
      if (!doc.exists) {
        throw new Error('Session not found');
      }
      const current = mapSessionSnapshot(doc.id, doc.data() as Record<string, unknown>);
      if (!isSessionOwnedBy(current, owner) || !isLive(current)) {
        throw new Error('Session not found');
      }

      const currentHistory = current.turn_history.slice(-opts.maxTurns + 1);
      transaction.update(docRef, {
        turn_history: [...currentHistory, turn],
        updated_at: new Date().toISOString(),
        ttl: await timestampFromDate(new Date(Date.now() + opts.ttlMs)),
      });
    });
  }

  async updateWorkflowState(
    sessionId: string,
    workflowState: Record<string, unknown>,
    owner = resolveSessionOwner(),
  ): Promise<void> {
    if (!(await this.get(sessionId, owner))) {
      return;
    }
    await (await getFirestore()).collection(SESSIONS_COLLECTION).doc(sessionId).update({
      workflow_state: workflowState,
      updated_at: new Date().toISOString(),
    });
  }

  async seed(
    sessionId: string,
    data: { turn_history: TurnEntry[]; workflow_state: Record<string, unknown> },
    owner = resolveSessionOwner(),
  ): Promise<void> {
    if (!(await this.get(sessionId, owner))) {
      return;
    }
    await (await getFirestore()).collection(SESSIONS_COLLECTION).doc(sessionId).update({
      turn_history: data.turn_history,
      workflow_state: data.workflow_state,
      updated_at: new Date().toISOString(),
    });
  }

  async close(
    sessionId: string,
    status: Exclude<SessionStatus, 'active'>,
    opts?: { ttlMs: number; owner?: SessionOwner },
  ): Promise<void> {
    const owner = resolveSessionOwner(opts?.owner);
    if (!(await this.get(sessionId, owner))) {
      return;
    }
    const ttlMs = opts?.ttlMs ?? env.SESSION_TTL_MINUTES * 60 * 1000;
    await (await getFirestore())
      .collection(SESSIONS_COLLECTION)
      .doc(sessionId)
      .update({
        status,
        updated_at: new Date().toISOString(),
        ttl: await timestampFromDate(new Date(Date.now() + ttlMs)),
      });
  }
}

export class InMemorySessionStore implements SessionStore {
  private readonly records = new Map<string, OwnedSessionRecord>();

  async create(record: SessionRecord): Promise<void> {
    const owner = getSessionRecordOwner(record);
    this.records.set(record.session_id, {
      ...record,
      principal_id: owner.principalId,
      tenant_id: owner.tenantId,
    });
  }

  async get(sessionId: string, owner = resolveSessionOwner()): Promise<SessionRecord | null> {
    const record = this.records.get(sessionId);
    if (!record || !isSessionOwnedBy(record, owner)) {
      return null;
    }
    if (!isLive(record)) {
      this.records.delete(sessionId);
      return null;
    }
    return { ...record };
  }

  async getActiveByUser(
    userId: string,
    owner = resolveSessionOwner(),
  ): Promise<SessionRecord | null> {
    for (const record of this.records.values()) {
      if (
        record.user_id === userId &&
        isSessionOwnedBy(record, owner) &&
        record.status === 'active' &&
        isLive(record)
      ) {
        return { ...record };
      }
    }
    return null;
  }

  async appendTurn(
    sessionId: string,
    turn: TurnEntry,
    opts: { maxTurns: number; ttlMs: number },
    owner = resolveSessionOwner(),
  ): Promise<void> {
    const record = this.records.get(sessionId);
    if (!record || !isSessionOwnedBy(record, owner) || !isLive(record)) {
      throw new Error('Session not found');
    }
    const currentHistory = record.turn_history.slice(-opts.maxTurns + 1);
    record.turn_history = [...currentHistory, turn];
    record.updated_at = new Date().toISOString();
    record.ttl = new Date(Date.now() + opts.ttlMs);
  }

  async updateWorkflowState(
    sessionId: string,
    workflowState: Record<string, unknown>,
    owner = resolveSessionOwner(),
  ): Promise<void> {
    const record = this.records.get(sessionId);
    if (!record || !isSessionOwnedBy(record, owner) || !isLive(record)) {
      return;
    }
    record.workflow_state = workflowState;
    record.updated_at = new Date().toISOString();
  }

  async seed(
    sessionId: string,
    data: { turn_history: TurnEntry[]; workflow_state: Record<string, unknown> },
    owner = resolveSessionOwner(),
  ): Promise<void> {
    const record = this.records.get(sessionId);
    if (!record || !isSessionOwnedBy(record, owner) || !isLive(record)) {
      return;
    }
    record.turn_history = data.turn_history;
    record.workflow_state = data.workflow_state;
    record.updated_at = new Date().toISOString();
  }

  async close(
    sessionId: string,
    status: Exclude<SessionStatus, 'active'>,
    opts?: { ttlMs: number; owner?: SessionOwner },
  ): Promise<void> {
    const owner = resolveSessionOwner(opts?.owner);
    const record = this.records.get(sessionId);
    if (!record || !isSessionOwnedBy(record, owner) || !isLive(record)) {
      return;
    }
    const ttlMs = opts?.ttlMs ?? env.SESSION_TTL_MINUTES * 60 * 1000;
    record.status = status;
    record.updated_at = new Date().toISOString();
    record.ttl = new Date(Date.now() + ttlMs);
  }
}

let activeStore: SessionStore | null = null;

export function setSessionStore(store: SessionStore): void {
  activeStore = store;
}

export function getSessionStore(): SessionStore {
  if (!activeStore) {
    activeStore = new FirestoreSessionStore();
  }
  return activeStore;
}

export function resetSessionStore(): void {
  activeStore = null;
}
