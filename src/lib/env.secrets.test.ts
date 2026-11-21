import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NAMES = ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET', 'BOOTSTRAP_TOKEN'] as const;

/** What Docker Compose handed the container for each line of the old `.env.example`. */
const OLD_TEMPLATE_VALUES: Record<(typeof NAMES)[number], string> = {
  SESSION_SECRET: '# 32-byte random base64 — server-side session signing',
  JWS_SIGNING_TOKEN_SECRET: '# 32-byte random base64 — signs recipient signing tokens',
  JWS_RESET_TOKEN_SECRET: '# 32-byte random base64 — signs password-reset/email-verify tokens',
  BOOTSTRAP_TOKEN: '# auto-generated on first boot if blank',
};

const fresh = (name: string) => randomBytes(name === 'BOOTSTRAP_TOKEN' ? 24 : 32).toString('base64url');

let dir: string;

function goodEnv(): Record<string, string> {
  return {
    PUBLIC_URL: 'https://docuridge.example.com/DocuRidge',
    DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/docuridge',
    SECRETS_DIR: dir,
    ...Object.fromEntries(NAMES.map((name) => [name, fresh(name)])),
  };
}

async function loadEnv(overrides: Record<string, string>) {
  for (const [k, v] of Object.entries({ ...goodEnv(), ...overrides })) vi.stubEnv(k, v);
  vi.resetModules();
  const { getEnv } = await import('./env');
  return getEnv;
}

function message(getEnv: () => unknown): string {
  try {
    getEnv();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
}

function store(name: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
}

beforeEach(() => {
  vi.unstubAllEnvs();
  dir = path.join(mkdtempSync(path.join(tmpdir(), 'env-secrets-')), 'secrets');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(path.dirname(dir), { recursive: true, force: true });
});

describe('secret env validation', () => {
  it.each(NAMES.slice(0, 3))('refuses to boot when %s is the old template comment text', async (name) => {
    const getEnv = await loadEnv({ [name]: OLD_TEMPLATE_VALUES[name] });
    expect(() => getEnv()).toThrow(new RegExp(`${name} \\(set in the environment\\) starts with "# "`));
  });

  // The token guards only the one-time /setup. An instance that finished
  // setup long ago must start whatever the token is; while setup is pending,
  // the entrypoint and setupAction refuse an empty one.
  it.each([
    ['the old template comment text', OLD_TEMPLATE_VALUES.BOOTSTRAP_TOKEN],
    ['words someone typed', 'our-setup-token-for-the-admin'],
  ])('starts with BOOTSTRAP_TOKEN set to %s, but never hands that value out', async (_label, value) => {
    const env = (await loadEnv({ BOOTSTRAP_TOKEN: value }))();
    expect(env.BOOTSTRAP_TOKEN).toBe('');
  });

  it('refuses a value that is not in a generator format, naming the formats and the command', async () => {
    // Random, but with punctuation: not what `openssl rand` writes. Not
    // called a template comment either, which it is not.
    const text = message(await loadEnv({ SESSION_SECRET: `#${randomBytes(32).toString('base64url')}` }));
    expect(text).toMatch(/SESSION_SECRET \(set in the environment\) is not in a format a secret generator writes\./);
    expect(text).toContain('openssl rand -base64 32');
    expect(text).not.toMatch(/comment from the env template/);
  });

  it('refuses words someone typed, whatever the words', async () => {
    const getEnv = await loadEnv({ JWS_SIGNING_TOKEN_SECRET: 'signing_token_secret_for_our_docuridge' });
    expect(message(getEnv)).toMatch(/JWS_SIGNING_TOKEN_SECRET \(set in the environment\) reads as words someone typed/);
  });

  it('never repeats the refused value in the error', async () => {
    const getEnv = await loadEnv({ SESSION_SECRET: `leaked value ${'q'.repeat(40)}` });
    const text = message(getEnv);
    expect(text).toMatch(/SESSION_SECRET /);
    expect(text).not.toContain('leaked');
    expect(text).not.toContain('qqqq');
  });

  it.each([
    ['base64 (openssl rand -base64 32)', () => randomBytes(32).toString('base64')],
    ['base64url (the entrypoint)', () => randomBytes(32).toString('base64url')],
    ['hex (openssl rand -hex 32)', () => randomBytes(32).toString('hex')],
  ])('boots with random %s secrets', async (_label, make) => {
    const getEnv = await loadEnv(Object.fromEntries(NAMES.map((name) => [name, make()])));
    expect(getEnv().SESSION_SECRET.length).toBeGreaterThanOrEqual(32);
  });
});

// A process started with `docker exec` (the backfill, a check) has the
// container's configured environment, where a generated secret is empty. It
// must still see the value the app runs with.
describe('secrets left empty in the environment', () => {
  const blank = Object.fromEntries(NAMES.map((name) => [name, '']));

  it('are read from the secrets directory', async () => {
    const values = Object.fromEntries(NAMES.map((name) => [name, fresh(name)]));
    for (const name of NAMES) store(name, `${values[name]}\n`);
    const env = (await loadEnv(blank))();
    for (const name of NAMES) expect(env[name]).toBe(values[name]);
  });

  it('prefer a value that is set, one secret at a time', async () => {
    const mine = fresh('SESSION_SECRET');
    const values = Object.fromEntries(NAMES.map((name) => [name, fresh(name)]));
    for (const name of NAMES) store(name, `${values[name]}\n`);
    const env = (await loadEnv({ ...blank, SESSION_SECRET: mine }))();
    expect(env.SESSION_SECRET).toBe(mine);
    expect(env.JWS_SIGNING_TOKEN_SECRET).toBe(values.JWS_SIGNING_TOKEN_SECRET);
  });

  it('take a file saved with a Windows line ending as the same value', async () => {
    const values = Object.fromEntries(NAMES.map((name) => [name, fresh(name)]));
    for (const name of NAMES) store(name, `${values[name]}\r\n`);
    const env = (await loadEnv(blank))();
    for (const name of NAMES) expect(env[name]).toBe(values[name]);
  });

  it('say which file is missing when nothing is stored', async () => {
    const text = message(await loadEnv(blank));
    for (const name of NAMES.slice(0, 3)) {
      expect(text).toContain(`${name} is not set, and no generated value is stored in ${path.join(dir, name)}`);
    }
    expect(text).not.toMatch(/Required|must be at least/);
  });

  it('refuse a stored file that is not a whole secret, naming the file and the way out', async () => {
    for (const name of NAMES) store(name, `${fresh(name)}\n`);
    const file = store('JWS_SIGNING_TOKEN_SECRET', '');
    const text = message(await loadEnv(blank));
    expect(text).toContain(`JWS_SIGNING_TOKEN_SECRET (stored in ${file}) is empty`);
    expect(text).toContain(`The file ${file} was not written whole, or was changed by hand`);
    expect(text).toMatch(/with every container on this volume stopped, delete it and start again/);
  });
});

describe('a setting written empty', () => {
  it('means the default, for every setting that has one', async () => {
    vi.resetModules();
    const { ENV_NAMES } = await import('./env');
    const required = new Set<string>(['PUBLIC_URL', 'DATABASE_URL', ...NAMES]);
    const baseline = { ...(await loadEnv({}))() } as Record<string, unknown>;
    expect(ENV_NAMES.length).toBeGreaterThan(40);
    for (const name of ENV_NAMES) {
      if (required.has(name) || name === 'NODE_ENV') continue;
      vi.unstubAllEnvs();
      const getEnv = await loadEnv({ [name]: '' });
      const env = getEnv() as unknown as Record<string, unknown>;
      expect(env[name], name).toEqual(baseline[name]);
    }
  });

  it('is reported as missing when the setting is required', async () => {
    expect(message(await loadEnv({ PUBLIC_URL: '' }))).toMatch(/PUBLIC_URL: Required/);
  });
});
