import type { AgentConfig } from '@reaatech/agent-mesh-registry';
import { circuitBreaker } from '@reaatech/agent-mesh-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchToAgent, registerInProcessAgent, resetInProcessAgents } from './index.js';

const agent = {
  agent_id: 'tenant-agent',
  display_name: 'Tenant agent',
  description: 'Tenant agent',
  type: 'inprocess',
  is_default: false,
  confidence_threshold: 0,
  clarification_required: false,
  examples: ['test'],
} as AgentConfig;

function input(orgId?: string, tenantId?: string) {
  return {
    sessionId: '00000000-0000-0000-0000-000000000000',
    employeeId: 'emp-1',
    displayName: 'User',
    rawInput: 'ping',
    intentSummary: 'ping',
    entities: {},
    detectedLanguage: 'en',
    turnHistory: [],
    workflowState: {},
    metadata: orgId ? { orgId, nested: { preserved: true } } : { nested: { preserved: true } },
    tenantId,
  };
}

afterEach(() => {
  resetInProcessAgents();
  circuitBreaker.clear();
  vi.restoreAllMocks();
});

describe('dispatch security and cancellation', () => {
  it('passes metadata unchanged and a first-class signal in process', async () => {
    const controller = new AbortController();
    const request = input('org-a');
    const handler = vi.fn((context, _agent, signal) => {
      expect(context.metadata).toBe(request.metadata);
      expect(signal).toBe(controller.signal);
      return { content: 'ok', workflow_complete: true };
    });
    registerInProcessAgent(agent.agent_id, handler);

    await dispatchToAgent(agent, request, controller.signal);

    expect(handler).toHaveBeenCalledOnce();
  });

  it('isolates circuit breakers by metadata orgId and explicit tenantId', async () => {
    registerInProcessAgent(agent.agent_id, (context) => {
      if (context.metadata?.orgId === 'org-a') {
        throw new Error('provider failure');
      }
      return { content: 'ok', workflow_complete: true };
    });

    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(dispatchToAgent(agent, input('org-a'))).rejects.toThrow('provider failure');
    }

    await expect(dispatchToAgent(agent, input('org-a'))).rejects.toThrow(/Circuit breaker OPEN/);
    await expect(dispatchToAgent(agent, input('org-b'))).resolves.toMatchObject({ content: 'ok' });
    const canCall = vi.spyOn(circuitBreaker, 'canCall');
    await expect(dispatchToAgent(agent, input('org-c', 'tenant-b'))).resolves.toBeDefined();
    expect(canCall).toHaveBeenCalledWith(`tenant-b:${agent.agent_id}`);
  });

  it('preserves the legacy per-agent breaker for callers without a tenant', async () => {
    registerInProcessAgent(agent.agent_id, () => {
      throw new Error('provider failure');
    });

    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(dispatchToAgent(agent, input())).rejects.toThrow('provider failure');
    }

    expect(circuitBreaker.getState(agent.agent_id).state).toBe('OPEN');
  });

  it('does not call handlers or record cancellation as a provider failure', async () => {
    const controller = new AbortController();
    controller.abort();
    const handler = vi.fn();
    registerInProcessAgent(agent.agent_id, handler);

    await expect(
      dispatchToAgent(agent, input('org-abort'), controller.signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });

    expect(handler).not.toHaveBeenCalled();
    expect(circuitBreaker.getState(`org-abort:${agent.agent_id}`).failure_count).toBe(0);
  });

  it('does not record an in-flight cancellation as a provider failure', async () => {
    const controller = new AbortController();
    registerInProcessAgent(agent.agent_id, (_context, _agent, signal) => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const pending = dispatchToAgent(agent, input('org-in-flight'), controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();

    await rejection;

    expect(circuitBreaker.getState(`org-in-flight:${agent.agent_id}`).failure_count).toBe(0);
  });
});
