import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The entrypoint loads the environment once before the app starts, so a
 * setting the schema refuses stops the container instead of failing requests
 * (or being quietly ignored) later.
 */
const BASE_ENV = {
  PUBLIC_URL: 'https://docuridge.example.com/DocuRidge',
  DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/docuridge',
  SESSION_SECRET: 'Jq3vX8mT1zK6pW0bL5cN9rF2hD7sG4yA',
  JWS_SIGNING_TOKEN_SECRET: 'uE4oR9aM2xV7kB1tZ6wC0nP5jH8dS3fQ',
  JWS_RESET_TOKEN_SECRET: 'gY7bN2sK5dW9fT1xM4rP8vL0cJ3hZ6qA',
  BOOTSTRAP_TOKEN: 'k3Zp8Qw1Xn6Tb4Vm',
};

async function check(settings: Record<string, string>) {
  for (const [k, v] of Object.entries({ ...BASE_ENV, ...settings })) vi.stubEnv(k, v);
  vi.resetModules();
  const lines: string[] = [];
  const code = (await import('./boot-env')).checkEnvironment({ err: (line) => lines.push(line) });
  return { code, lines };
}

beforeEach(() => vi.unstubAllEnvs());
afterEach(() => vi.unstubAllEnvs());

describe('checkEnvironment', () => {
  it('passes an environment the app can load, saying nothing', async () => {
    expect(await check({})).toEqual({ code: 0, lines: [] });
    expect((await check({ AUDIT_CHAIN_SEAL_MAX_EVENTS: '20000', TRUSTED_PROXY_HOPS: '0' })).code).toBe(0);
    expect((await check({ CLIENT_IP_HEADER: 'X-Real-IP' })).code).toBe(0);
  });

  it.each([
    ['a seal ceiling below the default', { AUDIT_CHAIN_SEAL_MAX_EVENTS: '500' }, /AUDIT_CHAIN_SEAL_MAX_EVENTS/],
    ['a seal ceiling that is not a number', { AUDIT_CHAIN_SEAL_MAX_BYTES: 'plenty' }, /AUDIT_CHAIN_SEAL_MAX_BYTES/],
    ['a negative number of proxies', { TRUSTED_PROXY_HOPS: '-1' }, /TRUSTED_PROXY_HOPS/],
    ['a header the address cannot be taken from', { CLIENT_IP_HEADER: 'forwarded' }, /CLIENT_IP_HEADER/],
  ])('SECURITY: stops the boot on %s, naming the setting', async (_what, settings, named) => {
    const { code, lines } = await check(settings);
    expect(code).toBe(1);
    expect(lines[0]).toBe('[entrypoint] refusing to start: the environment is not valid.');
    expect(lines.join('\n')).toMatch(named);
    expect(lines.every((line) => line.startsWith('[entrypoint] '))).toBe(true);
  });

  it('lists the problems without throwing or printing, for a caller that reports rather than refuses', async () => {
    for (const [k, v] of Object.entries({ ...BASE_ENV, TRUSTED_PROXY_HOPS: '-1', CLIENT_IP_HEADER: 'forwarded' })) vi.stubEnv(k, v);
    vi.resetModules();
    const problems = (await import('./boot-env')).environmentProblems();
    expect(problems.join('\n')).toMatch(/TRUSTED_PROXY_HOPS[\s\S]*CLIENT_IP_HEADER|CLIENT_IP_HEADER[\s\S]*TRUSTED_PROXY_HOPS/);
    expect(problems.every((line) => line.trim() !== '')).toBe(true);
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(BASE_ENV)) vi.stubEnv(k, v);
    vi.resetModules();
    expect((await import('./boot-env')).environmentProblems()).toEqual([]);
  });
});
