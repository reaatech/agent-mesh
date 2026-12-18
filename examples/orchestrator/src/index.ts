/**
 * agent-mesh — Multi-agent orchestrator
 * Main entry point
 */

import { pathToFileURL } from 'node:url';
import './otel.js';
import {
  type Env,
  env,
  MAX_REQUEST_BODY_SIZE,
  SERVICE_NAME,
  SERVICE_VERSION,
} from '@reaatech/agent-mesh';
import {
  assertListenerSecurity,
  authMiddleware,
  deepHealthCheck,
  handleRequest,
  healthCheck,
  httpSecurityMiddleware,
  rateLimiterMiddleware,
  tlsMiddleware,
} from '@reaatech/agent-mesh-gateway';
import { mcpMiddleware, messageHandler, sseHandler } from '@reaatech/agent-mesh-mcp-server';
import { logger } from '@reaatech/agent-mesh-observability';
import { initRegistry, setupSighupHandler } from '@reaatech/agent-mesh-registry';
import {
  startCircuitBreakerPersistence,
  stopCircuitBreakerPersistence,
} from '@reaatech/agent-mesh-utils';
import express from 'express';
import { rateLimit } from 'express-rate-limit';

function assertSecureListener(): void {
  assertListenerSecurity({
    host: env.HOST,
    allowRemoteAccess: env.ALLOW_REMOTE_ACCESS,
    allowedHosts: env.ALLOWED_HOSTS,
  });
}

export function createApp(): express.Express {
  assertSecureListener();

  const app = express();

  app.set('trust proxy', 1);
  app.use(httpSecurityMiddleware);
  app.use(tlsMiddleware);

  app.use(express.json({ limit: MAX_REQUEST_BODY_SIZE }));
  app.use(express.urlencoded({ extended: true, limit: MAX_REQUEST_BODY_SIZE }));
  app.use(rateLimiterMiddleware);
  app.use(
    '/mcp',
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit: env.RATE_LIMIT_MAX_REQUESTS,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
    }),
  );
  app.use(
    '/v1/request',
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit: env.RATE_LIMIT_MAX_REQUESTS,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
    }),
  );
  app.use(mcpMiddleware);

  app.get('/health', healthCheck);
  app.get('/health/deep', deepHealthCheck);

  app.get('/mcp/sse', authMiddleware, sseHandler);
  app.post('/mcp/messages', authMiddleware, messageHandler);

  app.post('/v1/request', authMiddleware, handleRequest);

  app.use((_req, res) => {
    res.status(404).json({
      error: 'Not found',
      path: _req.path,
    });
  });

  app.use(
    (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      logger.error('Unhandled error', { err, service: SERVICE_NAME });
      res.status(500).json({
        error: 'Internal server error',
        message: env.NODE_ENV === 'development' ? err.message : 'An error occurred',
      });
    },
  );

  return app;
}

export function assertStandaloneConfig(config: Env = env): void {
  if (!config.GOOGLE_CLOUD_PROJECT) {
    throw new Error('GOOGLE_CLOUD_PROJECT is required for the standalone orchestrator');
  }
  if (!config.API_KEY && !config.API_KEY_SECRET_NAME && !process.env.API_KEY_IDENTITIES_JSON) {
    throw new Error(
      'Standalone orchestrator authentication requires API_KEY, API_KEY_SECRET_NAME, or API_KEY_IDENTITIES_JSON',
    );
  }
}

export async function main(): Promise<void> {
  assertStandaloneConfig();
  assertSecureListener();
  logger.info('Starting agent-mesh', { service: SERVICE_NAME, version: SERVICE_VERSION });

  await initRegistry();

  setupSighupHandler();

  if (env.ENABLE_CIRCUIT_BREAKER) {
    startCircuitBreakerPersistence().catch((err: Error) => {
      logger.error('Failed to start circuit breaker persistence', { err, service: SERVICE_NAME });
    });
  }

  const server = createApp().listen(env.PORT, env.HOST, () => {
    logger.info('Listening', {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      host: env.HOST,
      port: env.PORT,
      nodeEnv: env.NODE_ENV,
    });
    logger.info(`Health: http://localhost:${env.PORT}/health`, { service: SERVICE_NAME });
    logger.info(`Deep health: http://localhost:${env.PORT}/health/deep`, { service: SERVICE_NAME });
    logger.info(`API: POST http://localhost:${env.PORT}/v1/request`, { service: SERVICE_NAME });
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutting down gracefully', { service: SERVICE_NAME, signal });
    stopCircuitBreakerPersistence();
    server.close(() => {
      logger.info('Server closed', { service: SERVICE_NAME });
      process.exit(0);
    });
    setTimeout(() => {
      logger.error('Forced shutdown after timeout', { service: SERVICE_NAME });
      process.exit(1);
    }, 10000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href) {
  main().catch((err: Error) => {
    logger.error('Failed to start', { err, service: SERVICE_NAME });
    process.exit(1);
  });
}
