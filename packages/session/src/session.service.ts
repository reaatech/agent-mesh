import crypto from 'node:crypto';
import type { SessionRecord, SessionStatus, TurnEntry } from '@reaatech/agent-mesh';
import { env, PUBSUB_TOPICS } from '@reaatech/agent-mesh';
import {
  DEFAULT_SESSION_OWNER,
  isSessionOwnedBy,
  type OwnedSessionRecord,
  type SessionOwner,
} from './session.ownership.js';
import { getSessionStore } from './session.store.js';

const uuidv4 = crypto.randomUUID;

function getSessionTtlMs(): number {
  return env.SESSION_TTL_MINUTES * 60 * 1000;
}

function getSessionMaxTurns(): number {
  return env.SESSION_MAX_TURNS;
}

async function publishSessionEvent(payload: Record<string, unknown>): Promise<void> {
  if (env.NODE_ENV === 'test') {
    return;
  }
  try {
    const { PubSub } = await import('@google-cloud/pubsub');
    const pubsub = new PubSub({ projectId: env.GOOGLE_CLOUD_PROJECT });
    await pubsub.topic(PUBSUB_TOPICS.SESSION_EVENTS).publishMessage({ json: payload });
  } catch {
    // Best effort only
  }
}

export async function createSession(data: {
  userId: string;
  employeeId: string;
  activeAgent: string;
  owner?: SessionOwner;
  metadata?: Record<string, unknown>;
}): Promise<OwnedSessionRecord> {
  const now = new Date();
  const owner = data.owner ?? DEFAULT_SESSION_OWNER;
  const record: OwnedSessionRecord = {
    session_id: uuidv4(),
    user_id: data.userId,
    employee_id: data.employeeId,
    status: 'active',
    active_agent: data.activeAgent,
    turn_history: [],
    workflow_state: {},
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    metadata: data.metadata,
    principal_id: owner.principalId,
    tenant_id: owner.tenantId,
    ttl: new Date(now.getTime() + getSessionTtlMs()),
  };

  await getSessionStore().create(record);
  return record;
}

export async function getActiveSession(
  userId: string,
  owner: SessionOwner = DEFAULT_SESSION_OWNER,
): Promise<SessionRecord | null> {
  const session = await getSessionStore().getActiveByUser(userId, owner);
  return session && isSessionOwnedBy(session, owner) ? session : null;
}

export async function getSessionById(
  sessionId: string,
  owner: SessionOwner = DEFAULT_SESSION_OWNER,
): Promise<SessionRecord | null> {
  const session = await getSessionStore().get(sessionId, owner);
  return session && isSessionOwnedBy(session, owner) ? session : null;
}

export async function appendTurn(
  sessionId: string,
  turn: TurnEntry,
  owner: SessionOwner = DEFAULT_SESSION_OWNER,
): Promise<void> {
  if (!(await getSessionById(sessionId, owner))) {
    throw new Error('Session not found');
  }
  return getSessionStore().appendTurn(
    sessionId,
    turn,
    {
      maxTurns: getSessionMaxTurns(),
      ttlMs: getSessionTtlMs(),
    },
    owner,
  );
}

export async function updateWorkflowState(
  sessionId: string,
  workflowState: Record<string, unknown>,
  owner: SessionOwner = DEFAULT_SESSION_OWNER,
): Promise<void> {
  if (!(await getSessionById(sessionId, owner))) {
    return;
  }
  return getSessionStore().updateWorkflowState(sessionId, workflowState, owner);
}

export async function closeSession(
  sessionId: string,
  status: Exclude<SessionStatus, 'active'>,
  owner: SessionOwner = DEFAULT_SESSION_OWNER,
): Promise<void> {
  if (!(await getSessionById(sessionId, owner))) {
    return;
  }
  await getSessionStore().close(sessionId, status, {
    ttlMs: getSessionTtlMs(),
    owner,
  });

  await publishSessionEvent({
    session_id: sessionId,
    status,
    closed_at: new Date().toISOString(),
  });
}

export async function resumeSession(
  priorSessionId: string,
  owner: SessionOwner = DEFAULT_SESSION_OWNER,
): Promise<SessionRecord | null> {
  const priorSession = await getSessionById(priorSessionId, owner);

  if (!priorSession) {
    return null;
  }

  const newSession = await createSession({
    userId: priorSession.user_id,
    employeeId: priorSession.employee_id,
    activeAgent: priorSession.active_agent,
    owner,
    metadata: priorSession.metadata,
  });

  await getSessionStore().seed(
    newSession.session_id,
    {
      turn_history: priorSession.turn_history.slice(-getSessionMaxTurns()),
      workflow_state: priorSession.workflow_state,
    },
    owner,
  );

  await closeSession(priorSessionId, 'completed', owner);

  return getSessionById(newSession.session_id, owner);
}
