import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * AUDIT_CHAIN_SEAL_MAX_EVENTS / AUDIT_CHAIN_SEAL_MAX_BYTES have one parser,
 * getEnv's, and src/lib/audit/chain-budget.ts reads them through it. A value
 * that cannot be meant (not a whole number, or below the default: the
 * ceiling can only be raised) stops the boot instead of being ignored.
 */
const BASE_ENV = {
  PUBLIC_URL: 'https://docuridge.example.com/DocuRidge',
  DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/docuridge',
  SESSION_SECRET: 'Jq3vX8mT1zK6pW0bL5cN9rF2hD7sG4yA',
  JWS_SIGNING_TOKEN_SECRET: 'uE4oR9aM2xV7kB1tZ6wC0nP5jH8dS3fQ',
  JWS_RESET_TOKEN_SECRET: 'gY7bN2sK5dW9fT1xM4rP8vL0cJ3hZ6qA',
  BOOTSTRAP_TOKEN: 'k3Zp8Qw1Xn6Tb4Vm',
};

async function sealMax(settings: Record<string, string>) {
  for (const [k, v] of Object.entries({ ...BASE_ENV, ...settings })) vi.stubEnv(k, v);
  vi.resetModules();
  // The real env module and the budget module that reads through it, afresh.
  vi.doMock('./prisma', () => ({ prisma: {} }));
  const { getEnv } = await import('./env');
  getEnv();
  return (await import('./audit/chain-budget')).getChainSealMax();
}

beforeEach(() => vi.unstubAllEnvs());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('./prisma');
});

describe('the seal ceiling settings', () => {
  it('default to 10,000 events and 32 MiB, and an empty value is unset', async () => {
    expect(await sealMax({})).toEqual({ events: 10_000, bytes: 33_554_432 });
    expect(await sealMax({ AUDIT_CHAIN_SEAL_MAX_EVENTS: '', AUDIT_CHAIN_SEAL_MAX_BYTES: '' })).toEqual({ events: 10_000, bytes: 33_554_432 });
  });

  it('are read as the numbers they are, however they are written', async () => {
    // parseInt would read "2e4" as 2 and the setting would be ignored.
    expect(await sealMax({ AUDIT_CHAIN_SEAL_MAX_EVENTS: '2e4', AUDIT_CHAIN_SEAL_MAX_BYTES: '67108864' })).toEqual({
      events: 20_000, bytes: 67_108_864,
    });
    expect((await sealMax({ AUDIT_CHAIN_SEAL_MAX_EVENTS: ' 15000 ' })).events).toBe(15_000);
  });

  it.each([
    ['below the default', { AUDIT_CHAIN_SEAL_MAX_EVENTS: '2000' }],
    ['bytes below the default', { AUDIT_CHAIN_SEAL_MAX_BYTES: '1048576' }],
    ['not a number', { AUDIT_CHAIN_SEAL_MAX_EVENTS: 'lots' }],
    ['a fraction', { AUDIT_CHAIN_SEAL_MAX_EVENTS: '20000.5' }],
  ])('refuse to boot on a value %s', async (_label, settings) => {
    await expect(sealMax(settings)).rejects.toThrow(/AUDIT_CHAIN_SEAL_MAX/);
  });
});
