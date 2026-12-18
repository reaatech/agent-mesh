import { isIP } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  type AgentResponse,
  AgentResponseSchema,
  type ContextPacket,
  env,
  MCP,
  resolveSafeEndpoint,
  type SafeEndpointResolution,
} from '@reaatech/agent-mesh';
import type { AgentConfig } from '@reaatech/agent-mesh-registry';
import { Agent, fetch } from 'undici';

type McpToolResult = {
  content?: unknown;
  structuredContent?: unknown;
  text?: unknown;
};

interface PooledConnection {
  client: Client;
  transport: StreamableHTTPClientTransport;
  dispatcher: Agent;
  inUse: boolean;
  lastUsed: number;
}

const MAX_POOL_SIZE = 5;
const CONNECTION_TIMEOUT_MS = 5000;

function createPinnedDispatcher(endpoint: SafeEndpointResolution): Agent {
  return new Agent({
    connect: {
      ...(endpoint.url.protocol === 'https:' && isIP(endpoint.hostname) === 0
        ? { servername: endpoint.hostname }
        : {}),
      lookup: (requestedHostname, options, callback) => {
        if (requestedHostname !== endpoint.hostname) {
          callback(new Error('Unexpected MCP connection hostname'), '', 0);
          return;
        }
        if (options.all) {
          callback(null, [{ address: endpoint.address, family: endpoint.family }]);
        } else {
          callback(null, endpoint.address, endpoint.family);
        }
      },
    },
  });
}

function createPinnedFetch(dispatcher: Agent): FetchLike {
  return (url, init) =>
    fetch(url, {
      ...init,
      dispatcher,
      redirect: 'error',
    });
}

function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true ||
    (typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError')
  );
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class McpClient {
  private readonly agent: AgentConfig;
  private connectionPool: PooledConnection[] = [];
  private poolInitialized = false;
  private pendingConnections = 0;
  private closed = false;
  private readonly poolWaiters = new Set<() => void>();

  constructor(agent: AgentConfig) {
    this.agent = agent;
  }

  private notifyPoolWaiters(): void {
    for (const notify of [...this.poolWaiters]) {
      notify();
    }
  }

  private async closeConnection(conn: PooledConnection): Promise<void> {
    try {
      await conn.client.close();
    } catch {
      await conn.transport.close().catch(() => undefined);
    } finally {
      await conn.dispatcher.destroy().catch(() => undefined);
    }
  }

  private discardConnection(conn: PooledConnection): Promise<void> {
    const index = this.connectionPool.indexOf(conn);
    if (index >= 0) {
      this.connectionPool.splice(index, 1);
    }
    this.poolInitialized = this.connectionPool.length > 0;
    this.notifyPoolWaiters();
    return this.closeConnection(conn);
  }

  private removeExpiredConnections(now: number): void {
    const expired = this.connectionPool.filter(
      (conn) => !conn.inUse && now - conn.lastUsed >= CONNECTION_TIMEOUT_MS,
    );
    for (const conn of expired) {
      const index = this.connectionPool.indexOf(conn);
      if (index >= 0) {
        this.connectionPool.splice(index, 1);
      }
      void this.closeConnection(conn);
    }
    if (expired.length > 0) {
      this.poolInitialized = this.connectionPool.length > 0;
    }
  }

  private waitForPoolChange(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.poolWaiters.delete(onAvailable);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAvailable = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`MCP connection pool wait timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      this.poolWaiters.add(onAvailable);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
      }
    });
  }

  private async createConnection(signal?: AbortSignal): Promise<PooledConnection> {
    if (!this.agent.endpoint) {
      throw new Error(`Agent ${this.agent.agent_id} has no endpoint (mcp transport requires one)`);
    }

    this.pendingConnections += 1;
    let client: Client | undefined;
    let transport: StreamableHTTPClientTransport | undefined;
    let dispatcher: Agent | undefined;
    try {
      const endpoint = await resolveSafeEndpoint(this.agent.endpoint);
      signal?.throwIfAborted();
      dispatcher = createPinnedDispatcher(endpoint);
      transport = new StreamableHTTPClientTransport(endpoint.url, {
        fetch: createPinnedFetch(dispatcher),
        requestInit: { redirect: 'error' },
      });
      client = new Client({
        name: 'agent-mesh-orchestrator',
        version: '1.0.0',
      });

      await client.connect(transport as Transport, {
        signal,
        timeout: CONNECTION_TIMEOUT_MS,
      });
      signal?.throwIfAborted();
      if (this.closed) {
        throw new Error(`MCP client for agent ${this.agent.agent_id} is closed`);
      }

      const pooledConn = {
        client,
        transport,
        dispatcher,
        inUse: true,
        lastUsed: Date.now(),
      };
      this.connectionPool.push(pooledConn);
      this.poolInitialized = true;
      return pooledConn;
    } catch (error) {
      try {
        if (client) {
          await client.close().catch(() => undefined);
        } else if (transport) {
          await transport.close().catch(() => undefined);
        }
      } finally {
        await dispatcher?.destroy().catch(() => undefined);
      }
      throw error;
    } finally {
      this.pendingConnections -= 1;
      this.notifyPoolWaiters();
    }
  }

  private async getPooledConnection(signal?: AbortSignal): Promise<PooledConnection> {
    const deadline = Date.now() + CONNECTION_TIMEOUT_MS;

    while (true) {
      signal?.throwIfAborted();
      if (this.closed) {
        throw new Error(`MCP client for agent ${this.agent.agent_id} is closed`);
      }

      const now = Date.now();
      this.removeExpiredConnections(now);
      const available = this.connectionPool.find((conn) => !conn.inUse);
      if (available) {
        available.inUse = true;
        return available;
      }

      if (this.connectionPool.length + this.pendingConnections < MAX_POOL_SIZE) {
        return this.createConnection(signal);
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`MCP connection pool wait timeout after ${CONNECTION_TIMEOUT_MS}ms`);
      }
      await this.waitForPoolChange(remaining, signal);
    }
  }

  private releaseConnection(conn: PooledConnection): void {
    if (!this.connectionPool.includes(conn)) {
      return;
    }
    conn.inUse = false;
    conn.lastUsed = Date.now();
    this.notifyPoolWaiters();
  }

  private async callTool(
    conn: PooledConnection,
    context: ContextPacket,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<McpToolResult> {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', forwardAbort, { once: true });

    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => reject(controller.signal.reason ?? new Error('MCP request aborted')),
        { once: true },
      );
    });
    const timeoutError = new Error(`MCP request timeout after ${timeoutMs}ms`);
    timeoutError.name = 'TimeoutError';
    const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);

    try {
      const call = conn.client.callTool(
        {
          name: MCP.HANDLE_MESSAGE_TOOL,
          arguments: {
            session_id: context.session_id,
            request_id: context.request_id,
            employee_id: context.employee_id,
            display_name: context.display_name,
            raw_input: context.raw_input,
            intent_summary: context.intent_summary,
            entities: context.entities,
            detected_language: context.detected_language,
            turn_history: context.turn_history,
            workflow_state: context.workflow_state,
            metadata: context.metadata,
          },
        },
        undefined,
        { signal: controller.signal, timeout: timeoutMs },
      );
      return (await Promise.race([call, aborted])) as McpToolResult;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  }

  async sendMessage(context: ContextPacket, signal?: AbortSignal): Promise<AgentResponse> {
    signal?.throwIfAborted();
    const maxAttempts = Math.max(1, env.MCP_MAX_RETRIES + 1);
    const timeoutMs = env.MCP_REQUEST_TIMEOUT_MS;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal?.throwIfAborted();
      let pooledConn: PooledConnection | null = null;

      try {
        pooledConn = await this.getPooledConnection(signal);
        const result = await this.callTool(pooledConn, context, signal, timeoutMs);
        this.releaseConnection(pooledConn);
        pooledConn = null;
        return this.parseAgentResponse(result, context.workflow_state);
      } catch (error) {
        if (pooledConn) {
          await this.discardConnection(pooledConn);
          pooledConn = null;
        }

        lastError = asError(error);
        if (
          isCancellation(error, signal) ||
          attempt === maxAttempts ||
          lastError.name === 'TimeoutError' ||
          lastError.message.toLowerCase().includes('timeout') ||
          lastError.message.toLowerCase().includes('timed out')
        ) {
          break;
        }
      }
    }

    if (signal?.aborted) {
      signal.throwIfAborted();
    }
    throw lastError ?? new Error(`Failed to dispatch request to agent ${this.agent.agent_id}`);
  }

  private parseAgentResponse(
    result: McpToolResult,
    currentWorkflowState: Record<string, unknown>,
  ): AgentResponse {
    const candidates: unknown[] = [];

    if (result.structuredContent !== undefined) {
      candidates.push(result.structuredContent);
    }

    if (Array.isArray(result.content)) {
      for (const block of result.content) {
        if (typeof block === 'object' && block !== null && 'text' in block) {
          candidates.push((block as { text?: unknown }).text);
        }
      }
    } else if (result.content !== undefined) {
      candidates.push(result.content);
    }

    if (result.text !== undefined) {
      candidates.push(result.text);
    }

    for (const candidate of candidates) {
      const parsed = this.tryParseCandidate(candidate, currentWorkflowState);
      if (parsed) {
        return parsed;
      }
    }

    throw new Error('Agent response did not match AgentResponseSchema');
  }

  private tryParseCandidate(
    candidate: unknown,
    currentWorkflowState: Record<string, unknown>,
  ): AgentResponse | null {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const structured = AgentResponseSchema.safeParse(candidate);
      if (structured.success) {
        return structured.data;
      }
    }

    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (!trimmed) {
        return null;
      }

      try {
        const parsedJson = JSON.parse(trimmed) as unknown;
        const structured = AgentResponseSchema.safeParse(parsedJson);
        if (structured.success) {
          return structured.data;
        }
      } catch {
        return AgentResponseSchema.parse({
          content: trimmed,
          workflow_complete: false,
          workflow_state: currentWorkflowState,
        });
      }
    }

    return null;
  }

  async close(): Promise<void> {
    this.closed = true;
    const connections = this.connectionPool.splice(0);
    this.poolInitialized = false;
    this.notifyPoolWaiters();
    await Promise.all(connections.map((conn) => this.closeConnection(conn)));
  }

  isConnected(): boolean {
    return this.poolInitialized && this.connectionPool.some((conn) => conn.inUse);
  }
}

class McpClientFactory {
  private clients = new Map<string, McpClient>();

  getClient(agent: AgentConfig): McpClient {
    const existing = this.clients.get(agent.agent_id);
    if (existing) {
      return existing;
    }

    const client = new McpClient(agent);
    this.clients.set(agent.agent_id, client);
    return client;
  }

  async closeAll(): Promise<void> {
    await Promise.all(Array.from(this.clients.values()).map((client) => client.close()));
    this.clients.clear();
  }

  removeClient(agentId: string): void {
    const client = this.clients.get(agentId);
    if (!client) {
      return;
    }

    client.close().catch(() => undefined);
    this.clients.delete(agentId);
  }
}

export const mcpClientFactory = new McpClientFactory();
