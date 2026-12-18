import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnv } from '@reaatech/agent-mesh';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertStandaloneConfig, createApp } from './index.js';

let server: Server | undefined;

beforeEach(async () => {
  server = await new Promise<Server>((resolve) => {
    const listener = createApp().listen(0, '127.0.0.1', () => resolve(listener));
  });
});

afterEach(async () => {
  const activeServer = server;
  server = undefined;
  if (!activeServer) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    activeServer.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
});

function get(
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number | undefined;
  body: string;
}> {
  if (!server) {
    throw new Error('Test server is not listening');
  }
  const address = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port: address.port,
        path,
        headers: { Host: `localhost:${address.port}`, ...headers },
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode, body }));
      },
    );
    request.on('error', reject);
    request.end();
  });
}

describe('orchestrator HTTP security', () => {
  it('exports an app factory and preserves local health probes', async () => {
    expect(typeof createApp).toBe('function');
    const response = await get('/health');

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).status).toBe('healthy');
  });

  it('accepts a canonicalized local Host with a trailing dot and port', async () => {
    if (!server) {
      throw new Error('Test server is not listening');
    }
    const address = server.address() as AddressInfo;
    const response = await get('/health', { Host: `LOCALHOST.:${address.port}` });

    expect(response.status).toBe(200);
  });

  it('rejects a Host lookalike', async () => {
    const response = await get('/health', { Host: 'localhost.evil.example' });

    expect(response.status).toBe(400);
  });

  it('denies Origin by default even on a valid Host', async () => {
    const response = await get('/health', { Origin: 'https://app.example.com' });

    expect(response.status).toBe(403);
  });

  it('requires standalone credentials without affecting the app factory', () => {
    expect(() => assertStandaloneConfig(loadEnv({ NODE_ENV: 'test' }))).toThrow(
      'GOOGLE_CLOUD_PROJECT',
    );
    expect(() =>
      assertStandaloneConfig(loadEnv({ NODE_ENV: 'test', GOOGLE_CLOUD_PROJECT: 'project' })),
    ).toThrow('authentication requires');
    expect(() =>
      assertStandaloneConfig(
        loadEnv({ NODE_ENV: 'test', GOOGLE_CLOUD_PROJECT: 'project', API_KEY: 'test-key' }),
      ),
    ).not.toThrow();
  });
});
