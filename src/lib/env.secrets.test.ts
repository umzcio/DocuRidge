import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NAMES = ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET', 'BOOTSTRAP_TOKEN'] as const;

/** What Docker Compose handed the container for each line of the old `.env.example`. */
const OLD_TEMPLATE_VALUES: Record<(typeof NAMES)[number], string> = {
  SESSION_SECRET: '# 32-byte random base64 — server-side session signing',
  JWS_SIGNING_TOKEN_SECRET: '# 32-byte random base64 — signs recipient signing tokens',
  JWS_RESET_TOKEN_SECRET: '# 32-byte random base64 — signs password-reset/email-verify tokens',
  BOOTSTRAP_TOKEN: '# auto-generated on first boot if blank',
};

function goodEnv(): Record<string, string> {
  return {
    PUBLIC_URL: 'https://docuridge.example.com/DocuRidge',
    DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/docuridge',
    SESSION_SECRET: randomBytes(32).toString('base64url'),
    JWS_SIGNING_TOKEN_SECRET: randomBytes(32).toString('base64url'),
    JWS_RESET_TOKEN_SECRET: randomBytes(32).toString('base64url'),
    BOOTSTRAP_TOKEN: randomBytes(24).toString('base64url'),
  };
}

async function loadEnv(overrides: Record<string, string>) {
  for (const [k, v] of Object.entries({ ...goodEnv(), ...overrides })) vi.stubEnv(k, v);
  vi.resetModules();
  const { getEnv } = await import('./env');
  return getEnv;
}

beforeEach(() => vi.unstubAllEnvs());
afterEach(() => vi.unstubAllEnvs());

describe('secret env validation', () => {
  it.each(NAMES)('refuses to boot when %s is the old template comment text', async (name) => {
    const getEnv = await loadEnv({ [name]: OLD_TEMPLATE_VALUES[name] });
    expect(() => getEnv()).toThrow(new RegExp(`${name}: .*"#"`));
  });

  it('never repeats the refused value in the error', async () => {
    const getEnv = await loadEnv({ SESSION_SECRET: `leaked value ${'q'.repeat(40)}` });
    let message = '';
    try {
      getEnv();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/SESSION_SECRET: /);
    expect(message).not.toContain('leaked');
    expect(message).not.toContain('qqqq');
  });

  it.each([
    ['base64 (openssl rand -base64 32)', () => randomBytes(32).toString('base64')],
    ['base64url (the entrypoint)', () => randomBytes(32).toString('base64url')],
    ['hex (openssl rand -hex 32)', () => randomBytes(32).toString('hex')],
  ])('boots with random %s secrets', async (_label, make) => {
    const getEnv = await loadEnv({
      SESSION_SECRET: make(),
      JWS_SIGNING_TOKEN_SECRET: make(),
      JWS_RESET_TOKEN_SECRET: make(),
      BOOTSTRAP_TOKEN: make(),
    });
    expect(getEnv().SESSION_SECRET.length).toBeGreaterThanOrEqual(32);
  });
});
