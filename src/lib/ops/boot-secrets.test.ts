import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { envFileValue, main, resolveSecrets } from './boot-secrets';
import { SHIPPED_DATABASE_PASSWORDS } from '../secret-check';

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

/** A database password as `openssl rand -hex 32` writes one. */
const DB_PASSWORD = '5f0c1e9a7b3d2486ae01c9f4d7b25e386c0a9f1e2d4b7c58a3e6f9d0b1c2e4a7';

const REQUIRED_SETTINGS = {
  PUBLIC_URL: 'https://docuridge.example.com/DocuRidge',
  DATABASE_URL: `postgresql://user:${DB_PASSWORD}@db.example.com:5432/docuridge`,
};

function run(env: Record<string, string>, argv: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  // --check also loads the other settings, so the run is given the two a container always has.
  const full = { ...REQUIRED_SETTINGS, ...env, SECRETS_DIR: dir };
  const code = main(argv, { env: full, out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err, text: [...out, ...err].join('\n') };
}

function stored(name: string): string {
  return readFileSync(path.join(dir, name), 'utf8').trim();
}

describe('boot-secrets', () => {
  it('stops the boot on the old template copied unchanged, and stores nothing', () => {
    const r = run(OLD_TEMPLATE_ENV);
    expect(r.code).toBe(1);
    for (const name of NAMES.slice(0, 3)) {
      expect(r.err.join('\n')).toMatch(new RegExp(`${name} \\(set in the environment\\) starts with "# "`));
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
      expect(text).toMatch(/start this one again before changing anything/);
      expect(text).toMatch(/with every container on this volume stopped, delete it and\s+start again/);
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
      expect(r.out).toHaveLength(5);
      expect(r.out[4]).toBe('Other settings: ok');
      expect(r.out.join('\n')).toMatch(/JWS_SIGNING_TOKEN_SECRET: ok \(in use: the value stored in /);
    });

    // The check is run ahead of an upgrade, in the old container, where an
    // empty secret has no stored value (the old release kept it in memory).
    // That is not a fault: the next start generates it. The check reports,
    // and never speaks of refusing to start.
    it('passes with every secret empty and nothing stored, and says they will be generated', () => {
      const r = run({ SESSION_SECRET: '', JWS_SIGNING_TOKEN_SECRET: '', JWS_RESET_TOKEN_SECRET: '', BOOTSTRAP_TOKEN: '' }, ['--check']);
      expect(r.code).toBe(0);
      expect(r.out.filter((l) => /: not set, and nothing is stored in .*: one is generated at the next start$/.test(l))).toHaveLength(4);
      expect(r.out[4]).toBe('Other settings: ok');
      expect(r.err).toEqual([]);
      expect(r.text).not.toMatch(/refusing to start|is not valid/);
      expect(() => readdirSync(dir)).toThrow();
    });

    it('reports a setting the start would refuse, as a finding', () => {
      const r = run({ LOG_LEVEL: 'INFO', MAX_UPLOAD_BYTES: '25MB' }, ['--check']);
      expect(r.code).toBe(1);
      expect(r.out.join('\n')).toMatch(/Setting REFUSED\. LOG_LEVEL: /);
      expect(r.out.join('\n')).toMatch(/Setting REFUSED\. MAX_UPLOAD_BYTES: /);
      expect(r.text).not.toMatch(/refusing to start/);
    });

    it('flags a DATABASE_URL that carries a shipped password, and warns about a weak one, never printing either', () => {
      for (const shipped of SHIPPED_DATABASE_PASSWORDS) {
        const r = run({ DATABASE_URL: `postgresql://docuridge:${shipped}@docuridge_postgres:5432/docuridge` }, ['--check']);
        expect(r.code).toBe(1);
        expect(r.out.join('\n')).toMatch(/Setting REFUSED\. DATABASE_URL: its password is example text shipped with DocuRidge, which is public\. Set POSTGRES_PASSWORD/);
        expect(r.text).not.toContain(shipped);
      }
      const weak = run({ DATABASE_URL: 'postgresql://docuridge:Winter2026@docuridge_postgres:5432/docuridge' }, ['--check']);
      expect(weak.code).toBe(0);
      expect(weak.out.join('\n')).toMatch(/Database password: WARNING: the database password in DATABASE_URL .*DEPLOYMENT\.md §11/);
      expect(weak.text).not.toContain('Winter2026');
      // The boot says the same, and starts.
      const boot = run({ DATABASE_URL: 'postgresql://docuridge:Winter2026@docuridge_postgres:5432/docuridge' });
      expect(boot.code).toBe(0);
      expect(boot.out.join('\n')).toMatch(/\[entrypoint\] WARNING: the database password in DATABASE_URL/);
    });

    it('flags template text and typed words', () => {
      const r = run(OLD_TEMPLATE_ENV, ['--check']);
      expect(r.code).toBe(1);
      expect(r.out.filter((l) => /REFUSED\. .* \(set in the environment\) starts with "# "/.test(l))).toHaveLength(3);
      expect(r.out.join('\n')).toMatch(/BOOTSTRAP_TOKEN: NOT USABLE\. .*starts with "# ".*only while \/setup has not been completed/);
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

  // getEnv() and this step run on every start, long after /setup is done,
  // when the token no longer guards anything.
  describe('a bootstrap token that is not usable', () => {
    const typed = { BOOTSTRAP_TOKEN: 'our-setup-token-for-the-admin' };

    it('does not stop the boot here: the bootstrap step decides, knowing whether setup is pending', () => {
      const r = run(typed);
      expect(r.code).toBe(0);
      expect(r.out.join('\n')).toMatch(
        /BOOTSTRAP_TOKEN \(set in the environment\) reads as words someone typed.*only while \/setup has not been completed/,
      );
      // The other three were still generated.
      expect(readdirSync(dir).sort()).toEqual(NAMES.slice(0, 3).sort());
      expect(r.text).not.toContain(typed.BOOTSTRAP_TOKEN);
    });

    it('--check reports it without failing', () => {
      expect(run(typed).code).toBe(0);
      const r = run(typed, ['--check']);
      expect(r.code).toBe(0);
      expect(r.out.join('\n')).toMatch(/BOOTSTRAP_TOKEN: NOT USABLE\. /);
    });
  });

  describe('--check-env-file', () => {
    const good = () => randomBytes(32).toString('base64');
    const check = (text: string, viaStdin = false) => {
      const out: string[] = [];
      const err: string[] = [];
      const file = path.join(root, 'candidate.env');
      if (!viaStdin) writeFileSync(file, text);
      const code = main(['--check-env-file', viaStdin ? '-' : file], {
        env: { SECRETS_DIR: dir },
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        stdin: () => text,
      });
      return { code, out, err, text: [...out, ...err].join('\n') };
    };

    it('refuses the old template as Compose would deliver it', () => {
      const r = check(
        [
          'PUBLIC_URL=http://localhost:3737',
          'SESSION_SECRET=                 # 32-byte random base64 — server-side session signing',
          'JWS_SIGNING_TOKEN_SECRET=       # 32-byte random base64 — signs recipient signing tokens',
          'JWS_RESET_TOKEN_SECRET=         # 32-byte random base64 — signs password-reset/email-verify tokens',
          'BOOTSTRAP_TOKEN=                # auto-generated on first boot if blank',
        ].join('\n'),
      );
      expect(r.code).toBe(1);
      expect(r.out.filter((l) => /: REFUSED\. .* \(set in the file\) starts with "# "/.test(l))).toHaveLength(3);
      expect(r.out.join('\n')).toMatch(/BOOTSTRAP_TOKEN: NOT USABLE\. /);
      expect(r.out.join('\n')).toMatch(/will not start/);
    });

    it('passes the new template, random values, quotes and trailing comments, from a file or standard input', () => {
      const text = [
        'SESSION_SECRET=',
        `JWS_SIGNING_TOKEN_SECRET=${good()}`,
        `JWS_RESET_TOKEN_SECRET="${good()}"   # rotated in May`,
        `export BOOTSTRAP_TOKEN='${randomBytes(24).toString('base64url')}'`,
        `POSTGRES_PASSWORD=${randomBytes(32).toString('hex')}`,
      ].join('\r\n');
      for (const viaStdin of [false, true]) {
        const r = check(text, viaStdin);
        expect(r.code).toBe(0);
        expect(r.out).toEqual([
          'SESSION_SECRET: ok (empty: generated at the first start and kept on the data volume)',
          'JWS_SIGNING_TOKEN_SECRET: ok (set in the file)',
          'JWS_RESET_TOKEN_SECRET: ok (set in the file)',
          'BOOTSTRAP_TOKEN: ok (set in the file)',
          'POSTGRES_PASSWORD: ok (set in the file)',
        ]);
      }
      // Nothing was generated or read from the secrets directory.
      expect(() => readdirSync(dir)).toThrow();
    });

    it('refuses typed words and a value Compose would cut at a "$", and prints no value', () => {
      const typed = 'our_signing_token_secret_for_production';
      const dollar = `${randomBytes(12).toString('base64url')}$${randomBytes(12).toString('base64url')}`;
      const r = check(`JWS_SIGNING_TOKEN_SECRET=${typed}\nJWS_RESET_TOKEN_SECRET=${dollar}\nSESSION_SECRET='${dollar}'\n`);
      expect(r.code).toBe(1);
      expect(r.out.join('\n')).toMatch(/JWS_SIGNING_TOKEN_SECRET: REFUSED\. .*reads as words someone typed/);
      expect(r.out.join('\n')).toMatch(/JWS_RESET_TOKEN_SECRET: REFUSED\. .*contains "\$"/);
      // Single quotes keep a "$" literal, and a "$" is in no accepted format.
      expect(r.out.join('\n')).toMatch(/SESSION_SECRET: REFUSED\. .*is not in a format a secret generator writes/);
      expect(r.text).not.toContain(typed);
      expect(r.text).not.toContain(dollar);
    });

    // Inside double quotes Compose reads \n as a line break: the container
    // would get a different value from the one in the file.
    it('refuses a backslash inside double quotes, which Compose would turn into another character', () => {
      const half = randomBytes(12).toString('hex');
      const r = check(`SESSION_SECRET="${half}\\n${half}"\n`);
      expect(r.code).toBe(1);
      expect(r.out.join('\n')).toMatch(/SESSION_SECRET: REFUSED\. .*backslash inside double quotes/);
      expect(envFileValue(`A="${half}\\n${half}"`, 'A')).toMatchObject({ escaped: true });
      expect(envFileValue(`A='${half}\\n${half}'`, 'A')).toMatchObject({ escaped: false });
    });

    it('takes the last assignment of a name, as Compose does', () => {
      expect(envFileValue('A=one\nA=two\n', 'A')).toMatchObject({ value: 'two', dollar: false });
      expect(envFileValue('AB=one\n', 'A')).toBeNull();
      expect(envFileValue('A=   # note', 'A')).toMatchObject({ value: '# note', dollar: false });
      expect(envFileValue('A=value # note', 'A')).toMatchObject({ value: 'value', dollar: false });
    });

    describe('the database password', () => {
      const secrets = 'SESSION_SECRET=\nJWS_SIGNING_TOKEN_SECRET=\nJWS_RESET_TOKEN_SECRET=\nBOOTSTRAP_TOKEN=\n';

      it('refuses the old templates\' password, in POSTGRES_PASSWORD and in DATABASE_URL, and prints neither', () => {
        for (const shipped of SHIPPED_DATABASE_PASSWORDS) {
          const r = check(
            `${secrets}POSTGRES_PASSWORD=${shipped}\n` +
              `DATABASE_URL=postgresql://docuridge:${shipped}@docuridge_postgres:5432/docuridge?schema=public\n`,
          );
          expect(r.code).toBe(1);
          expect(r.out.join('\n')).toMatch(/POSTGRES_PASSWORD: REFUSED\. POSTGRES_PASSWORD \(in the file\) is example text shipped with DocuRidge, which is public: the stack will not start\. .*openssl rand -hex 32/);
          expect(r.out.join('\n')).toMatch(/DATABASE_URL: REFUSED\. DATABASE_URL \(set in the file\) its password is example text shipped with DocuRidge/);
          expect(r.text).not.toContain(shipped);
        }
      });

      it('refuses a file with none, as Compose would', () => {
        for (const text of [secrets, `${secrets}POSTGRES_PASSWORD=\n`]) {
          const r = check(text);
          expect(r.code).toBe(1);
          expect(r.out.join('\n')).toMatch(/POSTGRES_PASSWORD: REFUSED\. POSTGRES_PASSWORD \(in the file\) is (not set|empty): the stack will not start/);
        }
      });

      it('warns about one a generator would not write, or one a URL must escape, without refusing it', () => {
        for (const [password, why] of [
          ['Winter2026', /must be at least 32 characters|reads as words/],
          [`${randomBytes(24).toString('base64')}/+`, /characters a URL must escape/],
        ] as const) {
          const r = check(`${secrets}POSTGRES_PASSWORD=${password}\n`);
          expect(r.code).toBe(0);
          expect(r.out.join('\n')).toMatch(/POSTGRES_PASSWORD: WARNING\. POSTGRES_PASSWORD \(set in the file\) /);
          expect(r.out.join('\n')).toMatch(why);
          expect(r.text).not.toContain(password);
        }
      });
    });

    it('says so when the file cannot be read', () => {
      const lines: string[] = [];
      const code = main(['--check-env-file', path.join(root, 'absent.env')], { out: () => undefined, err: (l) => lines.push(l) });
      expect(code).toBe(2);
      expect(lines.join('\n')).toMatch(/cannot read .*absent\.env/);
    });
  });

  describe('on a volume that cannot hard-link', () => {
    it('still generates each secret whole, and never replaces one that is there', () => {
      mkdirSync(dir, { recursive: true });
      const kept = randomBytes(32).toString('base64url');
      writeFileSync(path.join(dir, 'SESSION_SECRET'), `${kept}\n`);
      const r = run({}, ['--no-hard-links']);
      expect(r.code).toBe(0);
      expect(readdirSync(dir).sort()).toEqual([...NAMES].sort());
      expect(stored('SESSION_SECRET')).toBe(kept);
      for (const name of NAMES) expect(stored(name)).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    });

    // A boot that crashed a moment ago leaves a fresh lock. The wait is
    // longer than the age at which a lock counts as abandoned, so the next
    // boot outlives it instead of failing (and restarting, and failing).
    it('waits out a lock a boot left a moment ago, then takes it over', () => {
      mkdirSync(path.join(dir, 'SESSION_SECRET.lock'), { recursive: true });
      const almostStale = new Date(Date.now() - 9_000);
      utimesSync(path.join(dir, 'SESSION_SECRET.lock'), almostStale, almostStale);
      const started = Date.now();
      expect(run({}, ['--no-hard-links']).code).toBe(0);
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(readdirSync(dir).sort()).toEqual([...NAMES].sort());
    }, 20_000);

    it('names the lock and what to do when it can be neither waited out nor removed', () => {
      const lock = path.join(dir, 'SESSION_SECRET.lock');
      mkdirSync(lock, { recursive: true });
      // Not empty, so it cannot be removed as a stale lock.
      writeFileSync(path.join(lock, 'left-behind'), '');
      const secrets = resolveSecrets({ env: { SECRETS_DIR: dir }, generate: true, hardLinks: false, lockWaitMs: 300 });
      expect(secrets[0]!.problem).toBe(
        `is empty and a generated value could not be stored in ${dir} (the lock directory ${lock} is in the way and could not be removed: delete it and start again)`,
      );
      // Nothing misleading about another boot, and no temporary file left.
      expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    });

    it('takes over a lock a dead boot left behind', () => {
      mkdirSync(path.join(dir, 'SESSION_SECRET.lock'), { recursive: true });
      const old = new Date(Date.now() - 5 * 60_000);
      utimesSync(path.join(dir, 'SESSION_SECRET.lock'), old, old);
      expect(run({}, ['--no-hard-links']).code).toBe(0);
      expect(readdirSync(dir).sort()).toEqual([...NAMES].sort());
    });
  });

  it('clears temporary files a dead boot left, once they are old, and nothing else', () => {
    mkdirSync(dir, { recursive: true });
    const stale = path.join(dir, '.SESSION_SECRET.4242.0123456789ab.tmp');
    const fresh = path.join(dir, '.JWS_RESET_TOKEN_SECRET.4243.ba9876543210.tmp');
    const foreign = path.join(dir, '.notes.tmp');
    for (const file of [stale, fresh, foreign]) writeFileSync(file, 'x');
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    utimesSync(stale, old, old);
    utimesSync(foreign, old, old);
    expect(run({}).code).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([...NAMES, path.basename(fresh), path.basename(foreign)].sort());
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

  // After its secrets the bundle loads the whole environment (boot-env.ts), so the boot is given what a container has.
  const env = () => ({
    PATH: process.env.PATH ?? '', SECRETS_DIR: dir,
    PUBLIC_URL: 'https://docuridge.example.com/DocuRidge', DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/docuridge',
  }) as unknown as NodeJS.ProcessEnv;

  it.each([
    ['hard links', []],
    ['the lock used where hard links are missing', ['--no-hard-links']],
  ])('boots racing on one empty volume all succeed and all end with the same four values (%s)', async (_label, flags) => {
    for (let round = 0; round < 5; round++) {
      rmSync(dir, { recursive: true, force: true });
      const boots = await Promise.allSettled(
        Array.from({ length: 12 }, () => run(process.execPath, [bundle, ...flags], { env: env() })),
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

  it('--check in the old container (empty secrets, nothing stored) exits 0 and never says "refusing to start"', async () => {
    const blank = { SESSION_SECRET: '', JWS_SIGNING_TOKEN_SECRET: '', JWS_RESET_TOKEN_SECRET: '', BOOTSTRAP_TOKEN: '' };
    const { stdout, stderr } = await run(process.execPath, [bundle, '--check'], { env: { ...env(), ...blank } });
    expect(stdout).toMatch(/JWS_SIGNING_TOKEN_SECRET: not set, and nothing is stored/);
    expect(stdout).toMatch(/Other settings: ok/);
    expect(stdout + stderr).not.toMatch(/refusing to start|is not valid/);
    expect(() => readdirSync(dir)).toThrow();
  });

  it('--check exits 1 for a refused secret, with the reason and no boot wording', async () => {
    const attempt = run(process.execPath, [bundle, '--check'], { env: { ...env(), SESSION_SECRET: 'our_session_secret_for_production_use' } });
    await expect(attempt).rejects.toMatchObject({ code: 1, stdout: expect.stringMatching(/SESSION_SECRET: REFUSED\. .*reads as words/) });
    await attempt.catch((e: { stdout: string; stderr: string }) => expect(e.stdout + e.stderr).not.toMatch(/refusing to start/));
  });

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
