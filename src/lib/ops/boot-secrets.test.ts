import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { main, resolveSecrets } from './boot-secrets';

const NAMES = ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET', 'BOOTSTRAP_TOKEN'];

/** What Compose handed the container for the old `.env.example`, copied unchanged. */
const OLD_TEMPLATE_ENV = {
  SESSION_SECRET: '# 32-byte random base64 — server-side session signing',
  JWS_SIGNING_TOKEN_SECRET: '# 32-byte random base64 — signs recipient signing tokens',
  JWS_RESET_TOKEN_SECRET: '# 32-byte random base64 — signs password-reset/email-verify tokens',
  BOOTSTRAP_TOKEN: '# auto-generated on first boot if blank',
};

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'boot-secrets-'));
  dir = path.join(root, 'secrets');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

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
    for (const name of NAMES) {
      expect(r.err.join('\n')).toMatch(new RegExp(`${name} \\(set in the environment\\) starts with "#"`));
    }
    expect(r.err.join('\n')).toContain('DEPLOYMENT.md §6');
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
    // Only the four files: no temporary file is left behind.
    expect(readdirSync(dir).sort()).toEqual([...NAMES].sort());
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const values = Object.fromEntries(NAMES.map((n) => [n, stored(n)]));
    for (const name of NAMES) {
      expect(statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
      expect(values[name]).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      expect(first.out.join('\n')).toContain(`${name}: generated, stored in ${path.join(dir, name)}`);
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

  describe('a stored file that is not a usable secret', () => {
    // What a crash or a full disk between "create" and "write" left behind
    // before generation was atomic: an empty or cut-off file.
    it.each([
      ['empty', '', /is empty/],
      ['cut off', 'kT9x', /must be at least 32 characters/],
      ['edited by hand', 'change me please, this is not a secret\n', /contains whitespace/],
    ])('%s: refuses, names the file and the way out, and leaves the file alone', (_label, content, reason) => {
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'JWS_SIGNING_TOKEN_SECRET');
      writeFileSync(file, content);
      const r = run({});
      expect(r.code).toBe(1);
      const text = r.err.join('\n');
      expect(text).toMatch(new RegExp(`JWS_SIGNING_TOKEN_SECRET \\(stored in ${file}\\) `));
      expect(text).toMatch(reason);
      expect(text).toContain(`The file ${file} was not written whole, or was changed by hand`);
      expect(text).toMatch(/restore the file from a backup of the\s+data volume/);
      expect(text).toMatch(/Otherwise delete it and restart to have a new one generated/);
      // The .env advice would be wrong here: the operator already left it empty.
      expect(text).not.toMatch(/Empty JWS_SIGNING_TOKEN_SECRET in \.env/);
      expect(readFileSync(file, 'utf8')).toBe(content);
      expect(readdirSync(dir)).toEqual(['JWS_SIGNING_TOKEN_SECRET']);
    });
  });

  it('accepts a stored file saved with a Windows line ending, as every reader does', () => {
    expect(run({}).code).toBe(0);
    const file = path.join(dir, 'JWS_RESET_TOKEN_SECRET');
    const value = stored('JWS_RESET_TOKEN_SECRET');
    writeFileSync(file, `${value}\r\n`);
    expect(run({}).code).toBe(0);
    expect(run({}, ['--check']).out.join('\n')).toMatch(/JWS_RESET_TOKEN_SECRET: ok/);
  });

  it('stops when a generated value cannot be stored', () => {
    const blocker = path.join(root, 'file');
    writeFileSync(blocker, '');
    const lines: string[] = [];
    const code = main([], {
      env: { SECRETS_DIR: path.join(blocker, 'secrets') },
      out: () => undefined,
      err: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/SESSION_SECRET .*is empty and a generated value could not be stored/);
  });

  it('says so when the environment overrides a different stored value', () => {
    expect(run({}).code).toBe(0);
    const before = stored('SESSION_SECRET');
    const r = run({ SESSION_SECRET: randomBytes(32).toString('base64url') });
    expect(r.code).toBe(0);
    expect(r.out.join('\n')).toMatch(/SESSION_SECRET: set in the environment; a different generated value is also stored/);
    expect(stored('SESSION_SECRET')).toBe(before);
    // The same value in both places is nothing to warn about.
    expect(run({ SESSION_SECRET: before }).out.join('\n')).not.toMatch(/different generated value/);
  });

  describe('--check', () => {
    it('reports each source without changing anything', () => {
      const r = run({ SESSION_SECRET: randomBytes(32).toString('base64url') }, ['--check']);
      expect(r.code).toBe(0);
      expect(r.out).toContain('SESSION_SECRET: ok (in use: the value set in the environment)');
      expect(r.out.join('\n')).toMatch(/BOOTSTRAP_TOKEN: not set, and nothing is stored in .*: one is generated at the next start/);
      expect(() => readdirSync(dir)).toThrow();
    });

    it('passes on a healthy mix of configured and generated secrets', () => {
      const env = { SESSION_SECRET: randomBytes(32).toString('base64url') };
      expect(run(env).code).toBe(0);
      const r = run(env, ['--check']);
      expect(r.code).toBe(0);
      expect(r.out).toHaveLength(4);
      expect(r.out.join('\n')).toMatch(/JWS_SIGNING_TOKEN_SECRET: ok \(in use: the value stored in /);
    });

    it('flags template text and typed words', () => {
      const r = run(OLD_TEMPLATE_ENV, ['--check']);
      expect(r.code).toBe(1);
      expect(r.out.filter((l) => /REFUSED\. .* \(set in the environment\) starts with "#"/.test(l))).toHaveLength(4);
      const typed = run({ SESSION_SECRET: 'session_secret_placeholder_value_here' }, ['--check']);
      expect(typed.code).toBe(1);
      expect(typed.out.join('\n')).toMatch(/SESSION_SECRET: REFUSED\. .*reads as words someone typed/);
    });

    it('names the source in use and warns when a different stored value is being overridden', () => {
      expect(run({}).code).toBe(0);
      const mine = randomBytes(32).toString('base64url');
      const r = run({ JWS_SIGNING_TOKEN_SECRET: mine }, ['--check']);
      expect(r.code).toBe(0);
      const text = r.out.join('\n');
      expect(text).toContain('JWS_SIGNING_TOKEN_SECRET: ok (in use: the value set in the environment)');
      expect(text).toMatch(/JWS_SIGNING_TOKEN_SECRET: WARNING: a different generated value is also stored in .*It is not in use/);
      expect(text).not.toContain(mine);
      expect(text).not.toContain(stored('JWS_SIGNING_TOKEN_SECRET'));
      expect(text.match(/WARNING/g)).toHaveLength(1);
    });
  });

  it('resolveSecrets reports a missing secret without generating when asked not to', () => {
    const secrets = resolveSecrets({ env: { SECRETS_DIR: dir }, generate: false });
    expect(secrets.map((s) => s.source)).toEqual(['missing', 'missing', 'missing', 'missing']);
  });
});

// The real bundle, as the image ships it, in real processes.
describe('boot-secrets.cjs', () => {
  const run = promisify(execFile);
  let bundleDir: string;
  let bundle: string;

  beforeAll(async () => {
    bundleDir = mkdtempSync(path.join(tmpdir(), 'boot-secrets-bundle-'));
    bundle = path.join(bundleDir, 'boot-secrets.cjs');
    await build({
      entryPoints: [path.resolve(__dirname, '../../../scripts/boot-secrets.ts')],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      outfile: bundle,
      logLevel: 'silent',
    });
    return () => rmSync(bundleDir, { recursive: true, force: true });
  });

  const env = () => ({ PATH: process.env.PATH ?? '', SECRETS_DIR: dir }) as unknown as NodeJS.ProcessEnv;

  it('boots racing on one empty volume all succeed and all end with the same four values', async () => {
    for (let round = 0; round < 5; round++) {
      rmSync(dir, { recursive: true, force: true });
      const boots = await Promise.allSettled(
        Array.from({ length: 12 }, () => run(process.execPath, [bundle], { env: env() })),
      );
      expect(boots.filter((b) => b.status === 'rejected')).toEqual([]);
      expect(readdirSync(dir).sort()).toEqual([...NAMES].sort());
      // Each process reads back what it will use: all must name the same value.
      const seen = await Promise.all(
        Array.from({ length: 4 }, () =>
          run(process.execPath, ['-e', `const { requireSecret } = require(${JSON.stringify(bundle)});
            process.stdout.write(${JSON.stringify(NAMES)}.map((n) => requireSecret(n)).join(' '))`], { env: env() }),
        ),
      );
      expect(new Set(seen.map((s) => s.stdout)).size).toBe(1);
      expect(seen[0]!.stdout.split(' ')).toEqual(NAMES.map((n) => stored(n)));
    }
  }, 60_000);

  it('required, it runs nothing and hands out the shared reader', async () => {
    const mine = randomBytes(24).toString('base64url');
    const { stdout } = await run(
      process.execPath,
      ['-e', `process.stdout.write(require(${JSON.stringify(bundle)}).requireSecret('BOOTSTRAP_TOKEN'))`],
      { env: { ...env(), BOOTSTRAP_TOKEN: mine } },
    );
    expect(stdout).toBe(mine);
    expect(() => readdirSync(dir)).toThrow();
  });
});
