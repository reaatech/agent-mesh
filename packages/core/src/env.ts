import { z } from 'zod';

const exactBoolean = z.preprocess(
  (value) => {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return value;
  },
  z.boolean({ error: 'Expected true or false' }),
);

const commaSeparatedList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  )
  .optional();

const EnvironmentSchema = z
  .object({
    PORT: z.coerce.number().min(1).max(65535).default(8080),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

    HOST: z.string().min(1).default('127.0.0.1'),
    ALLOW_REMOTE_ACCESS: exactBoolean.default(false),
    ALLOWED_HOSTS: commaSeparatedList,
    ALLOWED_ORIGINS: commaSeparatedList,
    PUBLIC_BASE_URL: z.string().url().optional(),

    GOOGLE_CLOUD_PROJECT: z.string().min(1).optional(),
    GOOGLE_CLOUD_REGION: z.string().default('us-central1'),

    FIRESTORE_DATABASE: z.string().default('(default)'),

    VERTEX_AI_LOCATION: z.string().default('us-central1'),
    VERTEX_AI_MODEL: z.string().default('gemini-2.0-flash'),

    API_KEY: z.string().min(1).optional(),
    API_KEY_SECRET_NAME: z.string().optional(),
    SLACK_BOT_TOKEN: z.string().optional(),

    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

    CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce.number().min(1).default(5),
    CIRCUIT_BREAKER_RESET_TIMEOUT_MS: z.coerce.number().min(1000).default(30000),
    CIRCUIT_BREAKER_HALF_OPEN_MAX_CALLS: z.coerce.number().min(1).default(3),
    CIRCUIT_BREAKER_HALF_OPEN_TIMEOUT_MS: z.coerce.number().min(1000).default(60000),
    CB_SYNC_INTERVAL_MS: z.coerce.number().min(1000).default(5000),
    CB_LEADER_LEASE_MS: z.coerce.number().min(1000).default(15000),
    CB_LEADER_RENEWAL_MS: z.coerce.number().min(1000).default(5000),

    SESSION_TTL_MINUTES: z.coerce.number().min(1).max(1440).default(30),
    SESSION_MAX_TURNS: z.coerce.number().min(1).max(1000).default(100),

    RATE_LIMIT_WINDOW_MS: z.coerce.number().min(1000).default(900000),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().min(1).default(100),

    AGENT_REGISTRY_DIR: z.string().default('./agents'),

    MCP_REQUEST_TIMEOUT_MS: z.coerce.number().min(1000).default(30000),
    MCP_MAX_RETRIES: z.coerce.number().min(0).max(5).default(3),

    ENABLE_SESSION_BYPASS: exactBoolean.default(true),
    ENABLE_CLARIFICATION: exactBoolean.default(true),
    ENABLE_CIRCUIT_BREAKER: exactBoolean.default(true),
    ENABLE_RATE_LIMITING: exactBoolean.default(true),
  })
  .superRefine((config, context) => {
    const host = config.HOST.toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
    const isWildcard = host === '0.0.0.0' || host === '::' || host === '0:0:0:0:0:0:0:0';

    if (!isLoopback && !config.ALLOW_REMOTE_ACCESS) {
      context.addIssue({
        code: 'custom',
        path: ['ALLOW_REMOTE_ACCESS'],
        message: `HOST ${config.HOST} is not loopback; ALLOW_REMOTE_ACCESS=true is required`,
      });
    }

    if (isWildcard && config.ALLOW_REMOTE_ACCESS && !config.ALLOWED_HOSTS?.length) {
      context.addIssue({
        code: 'custom',
        path: ['ALLOWED_HOSTS'],
        message: 'Wildcard HOST with remote access requires at least one allowed host',
      });
    }
  });

export type Env = z.infer<typeof EnvironmentSchema>;
export type EnvSource = Record<string, unknown>;

export function loadEnv(source: EnvSource = process.env): Env {
  const result = EnvironmentSchema.safeParse(source);

  if (!result.success) {
    const errors = result.error.issues
      .map((issue) => `  ${issue.path.join('.') || 'environment'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Environment validation failed:\n${errors}`, { cause: result.error });
  }

  return result.data;
}

let cachedEnv: Env | undefined;

function getEnv(): Env {
  cachedEnv ??= loadEnv();
  return cachedEnv;
}

export const env = new Proxy({} as Env, {
  get: (_target, property) => Reflect.get(getEnv(), property),
  has: (_target, property) => Reflect.has(getEnv(), property),
  ownKeys: () => Reflect.ownKeys(getEnv()),
  getOwnPropertyDescriptor: (_target, property) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(getEnv(), property);
    return descriptor ? { ...descriptor, configurable: true } : undefined;
  },
});
