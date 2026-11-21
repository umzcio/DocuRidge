import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const BASE_ENV = {
  PUBLIC_URL: 'https://docuridge.example.com/DocuRidge',
  DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/docuridge',
  SESSION_SECRET: 'Jq3vX8mT1zK6pW0bL5cN9rF2hD7sG4yA',
  JWS_SIGNING_TOKEN_SECRET: 'uE4oR9aM2xV7kB1tZ6wC0nP5jH8dS3fQ',
  JWS_RESET_TOKEN_SECRET: 'gY7bN2sK5dW9fT1xM4rP8vL0cJ3hZ6qA',
  BOOTSTRAP_TOKEN: 'k3Zp8Qw1Xn6Tb4Vm',
};

async function loadEnv(ssoTrustedIssuers: string) {
  for (const [k, v] of Object.entries(BASE_ENV)) vi.stubEnv(k, v);
  vi.stubEnv('SSO_TRUSTED_ISSUERS', ssoTrustedIssuers);
  vi.resetModules();
  const { getEnv } = await import('./env');
  return getEnv;
}

beforeEach(() => vi.unstubAllEnvs());
afterEach(() => vi.unstubAllEnvs());

describe('SSO_TRUSTED_ISSUERS env validation', () => {
  it('accepts <org-slug>=<issuer-url> bindings and an empty value', async () => {
    expect((await loadEnv('acme=https://login.example.edu/t/v2.0, law=https://idp.example.com'))().SSO_TRUSTED_ISSUERS).toContain('acme=');
    expect((await loadEnv(''))().SSO_TRUSTED_ISSUERS).toBe('');
  });

  it.each([
    ['a bare issuer (old format)', 'https://login.example.edu/t/v2.0'],
    ['an empty slug', '=https://login.example.edu/t/v2.0'],
    ['a non-https issuer', 'acme=http://login.example.edu/t'],
    ['a slug bound twice', 'acme=https://idp.example.com/a,acme=https://idp.example.com/b'],
  ])('refuses to boot on %s', async (_label, value) => {
    const getEnv = await loadEnv(value);
    expect(() => getEnv()).toThrow(/SSO_TRUSTED_ISSUERS: invalid entry/);
  });
});
