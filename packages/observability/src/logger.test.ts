import { describe, expect, it } from 'vitest';
import { redactSensitiveData } from './logger.js';

describe('redactSensitiveData', () => {
  it('redacts API keys and credentials in nested identity arrays', () => {
    const result = redactSensitiveData({
      details: {
        identities: [
          { apiKey: 'secret-a', principalId: 'principal-a', tenantId: 'tenant-a' },
          { api_key: 'secret-b', principalId: 'principal-b', tenantId: 'tenant-b' },
        ],
      },
      principalId: 'principal-a',
    });

    expect(result).toEqual({
      details: {
        identities: [
          { apiKey: '[REDACTED]', principalId: 'principal-a', tenantId: 'tenant-a' },
          { api_key: '[REDACTED]', principalId: 'principal-b', tenantId: 'tenant-b' },
        ],
      },
      principalId: 'principal-a',
    });
  });

  it('redacts direct secrets and retains nonsecret context', () => {
    expect(
      redactSensitiveData({
        authorization: 'Bearer secret',
        access_token: 'secret',
        API_KEY_IDENTITIES_JSON: '[{"apiKey":"secret"}]',
        reason: 'invalid_api_key',
      }),
    ).toEqual({
      authorization: '[REDACTED]',
      access_token: '[REDACTED]',
      API_KEY_IDENTITIES_JSON: '[REDACTED]',
      reason: 'invalid_api_key',
    });
  });
});
