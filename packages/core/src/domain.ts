import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';

const BLOCKED_IPV4_RANGES = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const;

const BLOCKED_IPV6_RANGES = [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const;

function ipv4ToNumber(address: string): number {
  return address.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0) >>> 0;
}

function ipv6ToBigInt(address: string): bigint {
  let normalized = address.toLowerCase().split('%')[0] ?? address;
  const ipv4Start = normalized.lastIndexOf(':');
  if (normalized.includes('.')) {
    const ipv4 = ipv4ToNumber(normalized.slice(ipv4Start + 1));
    normalized = `${normalized.slice(0, ipv4Start + 1)}${(ipv4 >>> 16).toString(16)}:${(
      ipv4 & 0xffff
    ).toString(16)}`;
  }

  const [head = '', tail = ''] = normalized.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  const parts = [...headParts, ...Array.from({ length: missing }, () => '0'), ...tailParts];

  return parts.reduce((value, part) => (value << 16n) | BigInt(`0x${part || '0'}`), 0n);
}

function isInIpv4Range(value: number, network: string, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (ipv4ToNumber(network) & mask);
}

function isUnsafeIpv4Number(value: number): boolean {
  return BLOCKED_IPV4_RANGES.some(([network, prefix]) => isInIpv4Range(value, network, prefix));
}

function isInIpv6Range(value: bigint, network: string, prefix: number): boolean {
  const remainingBits = BigInt(128 - prefix);
  const mask = ((1n << 128n) - 1n) ^ ((1n << remainingBits) - 1n);
  return (value & mask) === (ipv6ToBigInt(network) & mask);
}

function isUnsafeIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return isUnsafeIpv4Number(ipv4ToNumber(address));
  }
  if (family !== 6) {
    return true;
  }

  const value = ipv6ToBigInt(address);
  if (isInIpv6Range(value, '::ffff:0:0', 96)) {
    return isUnsafeIpv4Number(Number(value & 0xffffffffn));
  }

  return BLOCKED_IPV6_RANGES.some(([network, prefix]) => isInIpv6Range(value, network, prefix));
}

function endpointHostname(url: URL): string {
  return url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

function isSsrfSafeUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    const hostname = endpointHostname(parsed);
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
      return false;
    }

    return isIP(hostname) === 0 || !isUnsafeIp(hostname);
  } catch {
    return false;
  }
}

export type SafeEndpointResolution = {
  url: URL;
  hostname: string;
  address: string;
  family: 4 | 6;
};

export async function resolveSafeEndpoint(endpoint: string | URL): Promise<SafeEndpointResolution> {
  const parsed = endpoint instanceof URL ? new URL(endpoint.href) : new URL(endpoint);
  if (!isSsrfSafeUrl(parsed.href)) {
    throw new Error(`Endpoint URL is not allowed: unsafe protocol, hostname, or IP address`);
  }

  const hostname = endpointHostname(parsed);
  const literalFamily = isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url: parsed, hostname, address: hostname, family: literalFamily };
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(`Endpoint URL is not allowed: DNS resolution failed for ${hostname}`, {
      cause: error,
    });
  }

  if (!Array.isArray(addresses)) {
    throw new Error(`Endpoint URL is not allowed: DNS returned no addresses for ${hostname}`);
  }

  for (const { address } of addresses) {
    if (isUnsafeIp(address)) {
      throw new Error(
        `Endpoint URL is not allowed: ${hostname} resolves to a private or unsafe IP`,
      );
    }
  }

  const selected = addresses[0];
  if (!selected) {
    throw new Error(`Endpoint URL is not allowed: DNS returned no addresses for ${hostname}`);
  }
  const family = isIP(selected.address);
  if (family !== 4 && family !== 6) {
    throw new Error(`Endpoint URL is not allowed: DNS returned an invalid address for ${hostname}`);
  }

  return { url: parsed, hostname, address: selected.address, family };
}

export async function assertSafeEndpoint(endpoint: string | URL): Promise<void> {
  await resolveSafeEndpoint(endpoint);
}

export const IncomingRequestSchema = z.object({
  input: z.string().min(1, 'input is required').max(10000, 'input too long'),
  employee_id: z.string().optional(),
  display_name: z.string().optional(),
  entry_point: z.string().optional(),
  session_id: z.string().uuid().optional(),
  locale: z.string().optional(),
  user_id: z.string().optional(),
  slack_user_id: z.string().optional(),
  // Host-defined passthrough (e.g. multi-tenant `orgId`). agent-mesh does not
  // interpret it; it rides through ContextPacket/SessionRecord to the agent.
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type IncomingRequest = z.infer<typeof IncomingRequestSchema>;

export const EmployeeProfileSchema = z.object({
  employee_id: z.string(),
  display_name: z.string(),
  email: z.string().email(),
  department: z.string().optional(),
  title: z.string().optional(),
  locale: z.string().optional(),
});

export type EmployeeProfile = z.infer<typeof EmployeeProfileSchema>;

export const ClassifierOutputSchema = z.object({
  agent_id: z.string(),
  confidence: z.number().min(0).max(1),
  ambiguous: z.boolean().default(false),
  detected_language: z.string().default('en'),
  intent_summary: z.string(),
  entities: z.record(z.string(), z.unknown()).default({}),
});

export type ClassifierOutput = z.infer<typeof ClassifierOutputSchema>;

// Canonical agent config — the single source of truth. The registry package
// re-exports this (it owns only the AgentRegistry array schema + invariants).
export const AgentConfigSchema = z
  .object({
    agent_id: z
      .string()
      .min(1, 'agent_id is required')
      .regex(/^[a-z0-9-]+$/, 'agent_id must be lowercase alphanumeric with hyphens'),
    display_name: z.string().min(1, 'display_name is required').max(200),
    description: z
      .string()
      .min(1, 'description is required')
      .max(5000, 'description too long (max 5000 chars)'),
    endpoint: z.string().url().optional(),
    type: z.enum(['mcp', 'inprocess']).default('mcp'),
    is_default: z.boolean().default(false),
    confidence_threshold: z.number().min(0).max(1).default(0),
    clarification_required: z.boolean().default(false),
    clarification_context: z.string().max(500).optional(),
    examples: z
      .array(z.string().min(1).max(500))
      .min(1, 'at least one example is required')
      .max(20, 'maximum 20 examples allowed'),
  })
  .superRefine((config, context) => {
    if (config.type !== 'mcp') {
      return;
    }
    if (!config.endpoint) {
      context.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message: 'endpoint is required for mcp agents',
      });
    } else if (!isSsrfSafeUrl(config.endpoint)) {
      context.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message:
          'Endpoint URL is not allowed: local, private, and otherwise unsafe destinations are rejected for SSRF protection.',
      });
    }
  });

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export const ContextPacketSchema = z.object({
  session_id: z.string().uuid(),
  request_id: z.string().uuid(),
  employee_id: z.string(),
  display_name: z.string(),
  raw_input: z.string(),
  intent_summary: z.string(),
  entities: z.record(z.string(), z.unknown()).default({}),
  detected_language: z.string(),
  turn_history: z
    .array(
      z.object({
        role: z.enum(['user', 'agent']),
        content: z.string(),
        timestamp: z.string().datetime(),
        intent_summary: z.string().optional(),
      }),
    )
    .default([]),
  workflow_state: z.record(z.string(), z.unknown()).default({}),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type ContextPacket = z.infer<typeof ContextPacketSchema>;

export const AgentResponseSchema = z.object({
  content: z.string().min(1, 'content is required'),
  workflow_complete: z.boolean().default(false),
  workflow_state: z.record(z.string(), z.unknown()).optional(),
});

export type AgentResponse = z.infer<typeof AgentResponseSchema>;

export type ConfidenceAction = 'route' | 'clarify' | 'fallback';

export const ConfidenceDecisionSchema = z.object({
  action: z.enum(['route', 'clarify', 'fallback']),
  agent_id: z.string(),
  clarification_question: z.string().optional(),
  confidence: z.number(),
  reason: z.string(),
});

export type ConfidenceDecision = z.infer<typeof ConfidenceDecisionSchema>;

export type SessionStatus = 'active' | 'completed' | 'abandoned' | 'error';

export const TurnEntrySchema = z.object({
  role: z.enum(['user', 'agent']),
  content: z.string(),
  timestamp: z.string().datetime(),
  intent_summary: z.string().optional(),
});

export type TurnEntry = z.infer<typeof TurnEntrySchema>;

export const SessionRecordSchema = z.object({
  session_id: z.string().uuid(),
  user_id: z.string(),
  employee_id: z.string(),
  status: z.enum(['active', 'completed', 'abandoned', 'error']),
  active_agent: z.string(),
  turn_history: z.array(TurnEntrySchema).default([]),
  workflow_state: z.record(z.string(), z.unknown()).default({}),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  ttl: z.date(),
});

export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export const CircuitBreakerStateSchema = z.object({
  agent_id: z.string(),
  state: z.enum(['CLOSED', 'OPEN', 'HALF_OPEN']),
  failure_count: z.number().default(0),
  success_count: z.number().default(0),
  last_failure_time: z.number().optional(),
  last_state_change: z.number(),
  half_open_calls: z.number().default(0),
  backoff_multiplier: z.number().default(1),
});

export type CircuitBreakerState = z.infer<typeof CircuitBreakerStateSchema>;

export const HealthStatusSchema = z.object({
  status: z.enum(['healthy', 'unhealthy', 'degraded']),
  version: z.string(),
  uptime_ms: z.number(),
  checks: z
    .record(
      z.string(),
      z.object({
        status: z.enum(['pass', 'fail', 'warn']),
        message: z.string().optional(),
        latency_ms: z.number().optional(),
      }),
    )
    .default({}),
});

export type HealthStatus = z.infer<typeof HealthStatusSchema>;
