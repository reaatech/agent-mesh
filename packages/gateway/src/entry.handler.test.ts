import {
  createSession,
  InMemorySessionStore,
  resetSessionStore,
  setSessionStore,
} from '@reaatech/agent-mesh-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleInternalRequest } from './entry.handler.js';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  classify: vi.fn(),
  agent: {
    agent_id: 'agent-a',
    display_name: 'Agent A',
    description: 'Test agent',
    type: 'inprocess' as const,
    is_default: true,
    confidence_threshold: 0,
    clarification_required: false,
    examples: ['hello'],
  },
}));
const agent = mocks.agent;

vi.mock('@reaatech/agent-mesh-router', () => ({ dispatchToAgent: mocks.dispatch }));
vi.mock('@reaatech/agent-mesh-classifier', () => ({
  classifierService: { classify: mocks.classify },
}));
vi.mock('@reaatech/agent-mesh-confidence', () => ({
  evaluateConfidenceGate: vi.fn(() => ({
    action: 'route',
    agent_id: 'agent-a',
    confidence: 1,
    reason: 'test route',
  })),
}));
vi.mock('@reaatech/agent-mesh-registry', () => ({
  registryState: {
    isLoaded: true,
    registry: [mocks.agent],
    defaultAgent: mocks.agent,
    getAgent: vi.fn(() => mocks.agent),
    getAgentIds: vi.fn(() => ['agent-a']),
  },
}));

const ownerA = { principalId: 'principal-a', tenantId: 'tenant-a' };
const ownerB = { principalId: 'principal-b', tenantId: 'tenant-b' };

describe('entry handler session authorization', () => {
  beforeEach(() => {
    setSessionStore(new InMemorySessionStore());
    mocks.dispatch.mockResolvedValue({ content: 'ok', workflow_complete: false });
    mocks.classify.mockResolvedValue({
      agent_id: 'agent-a',
      confidence: 1,
      ambiguous: false,
      detected_language: 'en',
      intent_summary: 'test intent',
      entities: {},
    });
  });

  afterEach(() => {
    resetSessionStore();
    vi.clearAllMocks();
  });

  it('rejects a guessed session ID owned by another principal', async () => {
    const session = await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-a',
      owner: ownerA,
    });

    const result = await handleInternalRequest(
      { input: 'hello', user_id: 'shared-user', session_id: session.session_id },
      ownerB,
    );

    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ status: 'not_found', session_id: session.session_id });
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('uses the supplied owned session and forwards metadata without trusting orgId', async () => {
    const requested = await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-a',
      owner: ownerA,
      metadata: { original: true },
    });
    await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-a',
      owner: ownerA,
    });
    const metadata = { orgId: 'tenant-b', hostValue: 'preserved' };

    const result = await handleInternalRequest(
      {
        input: 'continue',
        user_id: 'shared-user',
        session_id: requested.session_id,
        metadata,
      },
      ownerA,
    );

    expect(result.status).toBe(200);
    expect(result.body.session_id).toBe(requested.session_id);
    expect(mocks.dispatch).toHaveBeenCalledWith(
      agent,
      expect.objectContaining({
        sessionId: requested.session_id,
        metadata,
        tenantId: ownerA.tenantId,
      }),
    );
  });

  it('bypasses only within the authenticated principal namespace for identical users', async () => {
    const sessionA = await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-a',
      owner: ownerA,
    });
    const sessionB = await createSession({
      userId: 'shared-user',
      employeeId: 'shared-employee',
      activeAgent: 'agent-a',
      owner: ownerB,
    });

    await handleInternalRequest({ input: 'from A', user_id: 'shared-user' }, ownerA);
    await handleInternalRequest({ input: 'from B', user_id: 'shared-user' }, ownerB);

    expect(mocks.dispatch.mock.calls[0]?.[1]).toMatchObject({ sessionId: sessionA.session_id });
    expect(mocks.dispatch.mock.calls[1]?.[1]).toMatchObject({ sessionId: sessionB.session_id });
    expect(mocks.classify).not.toHaveBeenCalled();
  });
});
