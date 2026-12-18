import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('environment loading', () => {
  it('imports core without credentials, environment reads, or process.exit', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
    vi.stubEnv('API_KEY', undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as typeof process.exit);

    const core = await import('./index.js');

    expect(core.SERVICE_NAME).toBe('agent-mesh');
    expect(exit).not.toHaveBeenCalled();
  });

  it('loads an explicit source without requiring standalone credentials', async () => {
    const { loadEnv } = await import('./env.js');

    const result = loadEnv({});

    expect(result.GOOGLE_CLOUD_PROJECT).toBeUndefined();
    expect(result.API_KEY).toBeUndefined();
    expect(result.HOST).toBe('127.0.0.1');
    expect(result.ALLOW_REMOTE_ACCESS).toBe(false);
  });

  it('throws descriptive validation errors without exiting', async () => {
    const { loadEnv } = await import('./env.js');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as typeof process.exit);

    expect(() => loadEnv({ PORT: '70000' })).toThrow(/Environment validation failed[\s\S]*PORT/);
    expect(exit).not.toHaveBeenCalled();
  });

  it('parses only exact true and false strings as booleans', async () => {
    const { loadEnv } = await import('./env.js');

    const result = loadEnv({
      ENABLE_SESSION_BYPASS: 'false',
      ENABLE_CLARIFICATION: 'true',
      ENABLE_CIRCUIT_BREAKER: 'false',
      ENABLE_RATE_LIMITING: 'true',
      ALLOW_REMOTE_ACCESS: 'false',
    });

    expect(result.ENABLE_SESSION_BYPASS).toBe(false);
    expect(result.ENABLE_CLARIFICATION).toBe(true);
    expect(result.ENABLE_CIRCUIT_BREAKER).toBe(false);
    expect(result.ENABLE_RATE_LIMITING).toBe(true);
    expect(result.ALLOW_REMOTE_ACCESS).toBe(false);
    expect(() => loadEnv({ ENABLE_SESSION_BYPASS: 'yes' })).toThrow(/ENABLE_SESSION_BYPASS/);
    expect(() => loadEnv({ ALLOW_REMOTE_ACCESS: '1' })).toThrow(/ALLOW_REMOTE_ACCESS/);
  });

  it('parses network lists and an optional public base URL', async () => {
    const { loadEnv } = await import('./env.js');

    const result = loadEnv({
      ALLOWED_HOSTS: 'one.example, two.example',
      ALLOWED_ORIGINS: 'https://one.example,https://two.example',
      PUBLIC_BASE_URL: 'https://public.example',
    });

    expect(result.ALLOWED_HOSTS).toEqual(['one.example', 'two.example']);
    expect(result.ALLOWED_ORIGINS).toEqual(['https://one.example', 'https://two.example']);
    expect(result.PUBLIC_BASE_URL).toBe('https://public.example');
  });

  it.each(['localhost', '127.0.0.1', '::1'])('allows loopback host %s locally', async (host) => {
    const { loadEnv } = await import('./env.js');

    expect(loadEnv({ HOST: host }).HOST).toBe(host);
  });

  it.each([
    { HOST: '0.0.0.0' },
    { HOST: '::' },
    { HOST: 'agents.internal' },
    { HOST: '0.0.0.0', ALLOW_REMOTE_ACCESS: 'true' },
    { HOST: '::', ALLOW_REMOTE_ACCESS: 'true', ALLOWED_HOSTS: '' },
  ])('rejects unsafe network configuration %j', async (source) => {
    const { loadEnv } = await import('./env.js');

    expect(() => loadEnv(source)).toThrow(/HOST|ALLOW_REMOTE_ACCESS|ALLOWED_HOSTS/);
  });

  it('allows an opted-in wildcard only with allowed hosts', async () => {
    const { loadEnv } = await import('./env.js');

    const result = loadEnv({
      HOST: '0.0.0.0',
      ALLOW_REMOTE_ACCESS: 'true',
      ALLOWED_HOSTS: 'agents.example',
    });

    expect(result.ALLOW_REMOTE_ACCESS).toBe(true);
    expect(result.ALLOWED_HOSTS).toEqual(['agents.example']);
  });
});
