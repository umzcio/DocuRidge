import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, resolveSecrets } from './boot-secrets';

const NAMES = ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET', 'BOOTSTRAP_TOKEN'];

/** What Compose handed the container for the old `.env.example`, copied unchanged. */
const OLD_TEMPLATE_ENV = {
  SESSION_SECRET: '# 32-byte random base64 — server-side session signing',
  JWS_SIGNING_TOKEN_SECRET: '# 32-byte random base64 — signs recipient signing tokens',
  JWS_RESET_TOKEN_SECRET: '# 32-byte random base64 — signs password-reset/email-verify tokens',
  BOOTSTRAP_TOKEN: '# auto-generated on first boot if blank',
};

let dir: string;
beforeEach(() => {
  dir = path.join(mkdtempSync(path.join(tmpdir(), 'boot-secrets-')), 'secrets');
});
afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

function run(env: Record<string, string>, argv: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { env: { ...env, SECRETS_DIR: dir }, out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err, text: [...out, ...err].join('\n') };
}

function stored(name: string): string {
  return readFileSync(path.join(dir, name), 'utf8').trim();
}

describe('boot-secrets', () => {
  it('stops the boot on the old template copied unchanged, and stores nothing', () => {
    const r = run(OLD_TEMPLATE_ENV);
    expect(r.code).toBe(1);
    for (const name of NAMES) expect(r.err.join('\n')).toMatch(new RegExp(`${name} \\(set in the environment\\) starts with "#"`));
    expect(r.err.join('\n')).toContain('SECURITY.md §3.9.2');
    expect(() => readdirSync(dir)).toThrow();
  });

  it('generates nothing while any one configured value is refused', () => {
    const r = run({ JWS_SIGNING_TOKEN_SECRET: OLD_TEMPLATE_ENV.JWS_SIGNING_TOKEN_SECRET });
    expect(r.code).toBe(1);
    expect(() => readdirSync(dir)).toThrow();
  });

  it('never prints a value, refused or generated', () => {
    const marker = `Leaked${'Q'.repeat(30)} value`;
    const refused = run({ SESSION_SECRET: marker });
    expect(refused.code).toBe(1);
    expect(refused.text).not.toContain('Leaked');

    const ok = run({});
    expect(ok.code).toBe(0);
    for (const name of NAMES) expect(ok.text).not.toContain(stored(name));
  });

  it('generates each empty secret once, privately, and reuses it on the next boot', () => {
    const first = run({ SESSION_SECRET: '', BOOTSTRAP_TOKEN: '' });
    expect(first.code).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([...NAMES].sort());
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const values = Object.fromEntries(NAMES.map((n) => [n, stored(n)]));
    for (const name of NAMES) {
      expect(statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
      expect(values[name]).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      expect(first.out.join('\n')).toContain(`generated ${name} and stored it in ${path.join(dir, name)}`);
    }
    expect(new Set(Object.values(values)).size).toBe(4);

    const second = run({});
    expect(second.code).toBe(0);
    for (const name of NAMES) expect(stored(name)).toBe(values[name]);
    expect(second.out.join('\n')).toContain('BOOTSTRAP_TOKEN: using the generated value stored in');
  });

  it('leaves an operator-set random secret alone and generates only the rest', () => {
    const mine = randomBytes(32).toString('base64');
    const r = run({ SESSION_SECRET: mine, JWS_RESET_TOKEN_SECRET: randomBytes(32).toString('hex') });
    expect(r.code).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['BOOTSTRAP_TOKEN', 'JWS_SIGNING_TOKEN_SECRET']);
  });

  it('refuses a stored value that is not usable instead of running with it', () => {
    expect(run({}).code).toBe(0);
    writeFileSync(path.join(dir, 'JWS_SIGNING_TOKEN_SECRET'), 'change-me\n');
    const r = run({});
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/JWS_SIGNING_TOKEN_SECRET \(stored in .*\) is example or placeholder text/);
  });

  it('stops when a generated value cannot be stored', () => {
    const blocker = path.join(path.dirname(dir), 'file');
    writeFileSync(blocker, '');
    const out: string[] = [];
    const code = main([], { env: { SECRETS_DIR: path.join(blocker, 'secrets') }, out: () => undefined, err: (l) => out.push(l) });
    expect(code).toBe(1);
    expect(out.join('\n')).toMatch(/SESSION_SECRET .*is empty and a generated value could not be stored/);
  });

  describe('--check', () => {
    it('reports each source without changing anything', () => {
      const r = run({ SESSION_SECRET: randomBytes(32).toString('base64url') }, ['--check']);
      expect(r.code).toBe(1);
      expect(r.out).toContain('SESSION_SECRET: ok (set in the environment)');
      expect(r.out.join('\n')).toMatch(/BOOTSTRAP_TOKEN: REFUSED: not set, and nothing is stored/);
      expect(() => readdirSync(dir)).toThrow();
    });

    it('passes on a healthy mix of configured and generated secrets', () => {
      const env = { SESSION_SECRET: randomBytes(32).toString('base64url') };
      expect(run(env).code).toBe(0);
      const r = run(env, ['--check']);
      expect(r.code).toBe(0);
      expect(r.out).toHaveLength(4);
      expect(r.out.join('\n')).toMatch(/JWS_SIGNING_TOKEN_SECRET: ok \(stored in /);
    });

    it('flags template text', () => {
      const r = run(OLD_TEMPLATE_ENV, ['--check']);
      expect(r.code).toBe(1);
      expect(r.out.filter((l) => l.includes('REFUSED (set in the environment): starts with "#"'))).toHaveLength(4);
    });
  });

  it('resolveSecrets reports a missing secret without generating when asked not to', () => {
    const statuses = resolveSecrets({ env: {}, dir, generate: false });
    expect(statuses.map((s) => s.source)).toEqual(['missing', 'missing', 'missing', 'missing']);
  });
});
