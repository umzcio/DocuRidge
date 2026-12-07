import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import {
  DATABASE_PASSWORD_REMEDY,
  databasePasswordProblem,
  databasePasswordWeakness,
  databaseUrlPassword,
  databaseUrlProblem,
} from '../database-password';
import { inspectEnvironment } from '../env';
import { SECRET_NAMES, SECRET_SPECS, secretProblem, type SecretSpec } from '../secret-check';
import { describeProblem, describeSource, effectiveSecret, secretsDir, type EffectiveSecret } from '../secret-store';

/**
 * The entrypoint's secret step (bundled as boot-secrets.cjs; see
 * scripts/boot-secrets.ts), run once per boot before anything uses a secret.
 *
 *   - A value set in the environment must look like generator output
 *     (../secret-check). Otherwise boot stops: a comment or placeholder is
 *     never kept, and never silently replaced either, because an instance
 *     that ran with public secrets needs its operator's attention
 *     (DEPLOYMENT.md §6).
 *   - An empty value means "generate one". It is written to SECRETS_DIR on
 *     the data volume and stays there, so signing links and the bootstrap
 *     token survive a restart and the operator can read the token.
 *   - BOOTSTRAP_TOKEN is the exception to "boot stops": it matters only
 *     while /setup is pending, which this step cannot know (the database is
 *     not migrated yet). An unusable token is reported here and judged by
 *     the entrypoint's bootstrap step and by /setup itself, both of which
 *     refuse it while setup is pending. An instance whose setup is complete
 *     starts whatever the token is.
 *
 * This step only checks and generates. It hands no value to the shell: the
 * app and every script read the secrets themselves through ../secret-store.
 * Nothing here prints a secret.
 */

const BOOTSTRAP_TOKEN = 'BOOTSTRAP_TOKEN';
const BOOTSTRAP_NOTE = 'This stops the start only while /setup has not been completed.';

export interface BootSecret extends EffectiveSecret {
  /** This run created the stored value. */
  generated: boolean;
}

/** Blocks the calling thread; boot is single-threaded and has nothing else to do. */
function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A lock is held for one rename, microseconds. One older than this was left
 * by a boot that died holding it, and is taken over. Judged by age: the
 * holder may be in another container, so its process id says nothing here.
 */
const LOCK_STALE_MS = 10_000;
/**
 * How long a boot waits for the lock. Longer than LOCK_STALE_MS, so a lock
 * left by a crash is always outlived and never fails a boot.
 */
const LOCK_WAIT_MS = 30_000;
/** A temporary file older than this was left by a boot that died before linking it. */
const TEMPORARY_STALE_MS = 60 * 60 * 1000;

/**
 * Put `temporary` in place as `file` on a volume that cannot hard-link
 * (some network and desktop mounts). rename(2) is atomic but replaces an
 * existing file, so it runs under a lock: a directory, whose creation is
 * atomic and exclusive everywhere. A boot that finds the lock taken waits
 * for it to go and then finds the file in place. No reader ever sees a
 * partial file, and an existing file is never replaced.
 */
class LockHeldError extends Error {
  constructor(readonly lock: string) {
    super(`the lock ${lock} is held and could not be taken`);
  }
}

function renameUnderLock(temporary: string, file: string, waitMs: number): void {
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue; // Released between the two calls.
      }
      // Before anything else, so a lock that can be neither waited out nor
      // removed ends in a message and not in a loop.
      if (Date.now() > deadline) throw new LockHeldError(lock);
      if (age > LOCK_STALE_MS) {
        try {
          rmdirSync(lock);
          continue;
        } catch {
          // Another boot removed it first, or it cannot be removed: look again shortly.
        }
      }
      sleep(50);
    }
  }
  try {
    if (!existsSync(file)) renameSync(temporary, file);
  } finally {
    rmdirSync(lock);
  }
}

/**
 * Store a new value for `spec` without ever exposing a partial file or
 * replacing an existing one. The value is written and flushed under a
 * temporary name, then given its real name with link(2), which is atomic and
 * fails if the name is taken. Two containers starting on one volume both get
 * here; one link wins, the other finds the name taken, and both go on to read
 * the same file. A crash at any point leaves either no file or a whole one.
 */
function storeNewSecret(spec: SecretSpec, file: string, hardLinks: boolean, lockWaitMs: number): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, `.${spec.name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeSync(fd, `${randomBytes(spec.generatedBytes).toString('base64url')}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      if (!hardLinks) throw Object.assign(new Error('hard links are switched off'), { code: 'EPERM' });
      linkSync(temporary, file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw e;
      renameUnderLock(temporary, file, lockWaitMs);
    }
    // Make the new name itself durable. Best effort: not every volume lets a
    // directory be opened and flushed.
    try {
      const dirFd = openSync(dir, 'r');
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // The file's content is already flushed.
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Remove temporary files a boot left when it died between writing a value
 * and linking it into place. Only our own names, only old ones: a boot that
 * is generating right now finishes in milliseconds. Never a stored secret.
 */
function removeStaleTemporaries(dir: string, now: number = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const ours = new RegExp(`^\\.(${SECRET_NAMES.join('|')})\\.\\d+\\.[0-9a-f]{12}\\.tmp$`);
  for (const name of names) {
    if (!ours.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > TEMPORARY_STALE_MS) rmSync(file, { force: true });
    } catch {
      // Gone already, or not ours to remove: either way not worth a failed boot.
    }
  }
}

export interface ResolveOptions {
  env: Record<string, string | undefined>;
  /** Create and store values for secrets that are empty and not stored yet. */
  generate: boolean;
  /** False exercises the path used on volumes that cannot hard-link. */
  hardLinks?: boolean;
  /** How long to wait for another boot's lock on that path (LOCK_WAIT_MS unless a test shortens it). */
  lockWaitMs?: number;
}

/** A problem with this secret stops the boot here. BOOTSTRAP_TOKEN's is judged later (see the header). */
const stopsBoot = (secret: EffectiveSecret) => secret.problem !== null && secret.name !== BOOTSTRAP_TOKEN;

export function resolveSecrets(opts: ResolveOptions): BootSecret[] {
  const inspect = (spec: SecretSpec): BootSecret => ({ ...effectiveSecret(spec, opts.env), generated: false });
  const secrets = SECRET_SPECS.map(inspect);
  // Generate only when every configured value is usable: a boot refused for
  // a value it was given changes nothing on the volume. (A boot that fails
  // while storing one generated value keeps those it had already stored:
  // each is whole and usable, and the next boot finds and reuses them.)
  if (!opts.generate || secrets.some(stopsBoot)) return secrets;
  removeStaleTemporaries(secretsDir(opts.env));
  return secrets.map((secret, i) => {
    if (secret.source !== 'missing') return secret;
    const spec = SECRET_SPECS[i]!;
    try {
      storeNewSecret(spec, secret.file, opts.hardLinks ?? true, opts.lockWaitMs ?? LOCK_WAIT_MS);
    } catch (e) {
      // Running on with a value that dies with the process would void every
      // signing link at the next restart, so this is a failure, not a warning.
      const why =
        e instanceof LockHeldError
          ? ` (the lock directory ${e.lock} is in the way and could not be removed: delete it and start again)`
          : '';
      return {
        ...secret,
        problem: `is empty and a generated value could not be stored in ${path.dirname(secret.file)}${why}`,
      };
    }
    // Read back what is in place: ours, or the one a racing boot linked first.
    return { ...inspect(spec), generated: true };
  });
}

export interface BootSecretsIo {
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** The env file's text, when `--check-env-file -` reads it from standard input. */
  stdin?: () => string;
}

function shadowWarning(secret: BootSecret): string {
  return (
    `a different generated value is also stored in ${secret.file}. It is not in use, and it would come back ` +
    `into use if ${secret.name} were emptied in .env. Delete that file if you do not mean to return to it.`
  );
}

/**
 * The value an env file gives `name`, read the way Docker Compose reads it,
 * as far as it matters for a secret: the last assignment wins; quotes are
 * removed; after an unquoted value, a space and "#" start a comment; and a
 * "#" right after the "=" (nothing but spaces between) is NOT a comment but
 * the value, which is how a note on an empty line once became a secret.
 * `dollar` says the value has a "$" Compose would treat as a variable, and
 * `escaped` that it has a backslash inside double quotes, which Compose
 * would turn into another character (\n into a line break): in both cases
 * the container would not get the text that is in the file.
 */
export interface EnvFileValue {
  value: string;
  /** Compose would read part of the value as a variable reference. */
  dollar: boolean;
  /** Compose would read a backslash in the value as the start of an escape. */
  escaped: boolean;
}

export function envFileValue(text: string, name: string): EnvFileValue | null {
  let found: EnvFileValue | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=(.*)$`).exec(line);
    if (!m) continue;
    const raw = m[1]!.trim();
    const quoted = /^(["'])(.*)\1(\s+#.*)?$/.exec(raw);
    if (quoted) {
      found = {
        value: quoted[2]!,
        dollar: quoted[1] === '"' && quoted[2]!.includes('$'),
        // Compose turns \n, \t and the like into the character inside double quotes.
        escaped: quoted[1] === '"' && quoted[2]!.includes('\\'),
      };
    } else {
      const value = raw.startsWith('#') ? raw : raw.replace(/\s+#.*$/, '');
      found = { value, dollar: value.includes('$'), escaped: false };
    }
  }
  return found;
}

/**
 * `--check-env-file <path|->`: would the four secrets in this env file be
 * accepted? For checking an edited .env BEFORE the container is recreated
 * with it. Reads only the file; prints no value.
 */
function checkEnvFile(text: string, out: (line: string) => void): number {
  let refused = 0;
  for (const spec of SECRET_SPECS) {
    const entry = envFileValue(text, spec.name);
    if (!entry || entry.value === '') {
      out(`${spec.name}: ok (empty: generated at the first start and kept on the data volume)`);
      continue;
    }
    const problem = entry.dollar
      ? 'contains "$", which Compose reads as a variable: the container would get a shortened value'
      : entry.escaped
        ? 'contains a backslash inside double quotes, which Compose reads as an escape: the container would get a different value'
        : secretProblem(spec, entry.value);
    if (!problem) {
      out(`${spec.name}: ok (set in the file)`);
    } else if (spec.name === BOOTSTRAP_TOKEN) {
      out(`${spec.name}: NOT USABLE. ${spec.name} (set in the file) ${problem}. ${BOOTSTRAP_NOTE}`);
    } else {
      refused++;
      out(`${spec.name}: REFUSED. ${spec.name} (set in the file) ${problem}.`);
    }
  }
  if (refused > 0) {
    out(
      'A container started with this file will not start. Empty each refused line (nothing after "=", no ' +
        'comment on it) or set it to the output of `openssl rand -base64 32`.',
    );
  }
  const database = checkEnvFileDatabase(text, out);
  return refused === 0 && database === 0 ? 0 : 1;
}

/**
 * The database password in an env file: POSTGRES_PASSWORD (what Postgres is
 * created with, and what docker-compose.yml builds the app's DATABASE_URL
 * from) and, if the file sets one, DATABASE_URL (read only outside Compose).
 * Refused: none, or text a template ever shipped (database-password.ts).
 * Warned about: one a generator would not write, or one a URL must escape.
 */
function checkEnvFileDatabase(text: string, out: (line: string) => void): number {
  let refused = 0;
  const password = envFileValue(text, 'POSTGRES_PASSWORD');
  const problem = password ? databasePasswordProblem(password.value) : 'is not set';
  if (problem) {
    refused++;
    out(`POSTGRES_PASSWORD: REFUSED. POSTGRES_PASSWORD (in the file) ${problem}: the stack will not start. ${DATABASE_PASSWORD_REMEDY}.`);
  } else {
    const weakness = password!.dollar
      ? 'contains "$", which Compose reads as a variable: Postgres and the app would get a shortened value'
      : databasePasswordWeakness(password!.value);
    out(weakness ? `POSTGRES_PASSWORD: WARNING. POSTGRES_PASSWORD (set in the file) ${weakness}.` : 'POSTGRES_PASSWORD: ok (set in the file)');
  }
  const url = envFileValue(text, 'DATABASE_URL');
  const urlProblem = url && url.value !== '' ? databaseUrlProblem(url.value) : null;
  if (urlProblem) {
    refused++;
    out(`DATABASE_URL: REFUSED. DATABASE_URL (set in the file) ${urlProblem}.`);
  }
  return refused === 0 ? 0 : 1;
}

/**
 * A line about the database password the app runs with, when it is a poor
 * one: said at every boot and by `--check`, never a reason to stop (a
 * refused one stops the boot through the environment check, boot-env.ts).
 */
function databasePasswordWarning(env: Record<string, string | undefined>): string | null {
  const password = databaseUrlPassword(env.DATABASE_URL ?? '');
  if (password === null || databasePasswordProblem(password)) return null;
  const weakness = databasePasswordWeakness(password);
  return weakness ? `the database password in DATABASE_URL (POSTGRES_PASSWORD under Compose) ${weakness} (DEPLOYMENT.md §11).` : null;
}

/**
 * `boot-secrets.cjs` (entrypoint): validate, generate what is empty, exit 1
 * with the reasons if anything is refused.
 * `boot-secrets.cjs --check` (operator, any time, also before an upgrade):
 * report which source each secret is taken from and whether it is usable,
 * and whether every other setting would load; changes nothing; exit 1 if a
 * value would stop the start. Reports, never "refuses to start".
 * `boot-secrets.cjs --check-env-file <path|->`: the same judgment for the
 * values in an env file ("-": standard input), before it is put to use.
 */
export function main(argv: string[], io: BootSecretsIo = {}): number {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));

  const fileFlag = argv.indexOf('--check-env-file');
  if (fileFlag >= 0) {
    const source = argv[fileFlag + 1];
    if (!source) {
      err('usage: boot-secrets.cjs --check-env-file <path, or - for standard input>');
      return 2;
    }
    let text: string;
    try {
      text = source === '-' ? (io.stdin ?? (() => readFileSync(0, 'utf8')))() : readFileSync(source, 'utf8');
    } catch {
      err(`cannot read ${source === '-' ? 'standard input' : source}`);
      return 2;
    }
    return checkEnvFile(text, out);
  }

  const check = argv.includes('--check');
  const secrets = resolveSecrets({ env, generate: !check, hardLinks: !argv.includes('--no-hard-links') });
  const refused = secrets.filter(stopsBoot);

  if (check) {
    for (const s of secrets) {
      if (s.problem && s.name === BOOTSTRAP_TOKEN) out(`${s.name}: NOT USABLE. ${describeProblem(s)} ${BOOTSTRAP_NOTE}`);
      else if (s.problem) out(`${s.name}: REFUSED. ${describeProblem(s)}`);
      else if (s.source === 'missing') {
        out(`${s.name}: not set, and nothing is stored in ${s.file}: one is generated at the next start`);
      } else out(`${s.name}: ok (in use: the value ${describeSource(s)})`);
      if (s.shadowsStored) out(`${s.name}: WARNING: ${shadowWarning(s)}`);
    }
    // The start also loads every other setting and stops on one the app
    // refuses, so the check reports those too. A secret that is still to be
    // generated is not one of them: this check is run ahead of that start,
    // also in the container of a release that never stored its secrets.
    const settings = inspectEnvironment(env, { secretsToCome: true }).settings;
    const weakDatabase = databasePasswordWarning(env);
    if (weakDatabase) out(`Database password: WARNING: ${weakDatabase}`);
    if (settings.length === 0) out('Other settings: ok');
    for (const line of settings) out(`Setting REFUSED. ${line}`);
    if (refused.length > 0) err('If this instance has served requests with a refused value, read DEPLOYMENT.md §6.');
    if (settings.length > 0) err('A container will not start with a refused setting. Correct it in .env (DEPLOYMENT.md §6.6).');
    return refused.length === 0 && settings.length === 0 ? 0 : 1;
  }

  if (refused.length > 0) {
    err(`[entrypoint] refusing to start: ${refused.length === 1 ? 'a secret is' : 'secrets are'} not usable.`);
    for (const s of refused) err(`[entrypoint]   ${describeProblem(s)}`);
    err('[entrypoint] If this instance has served requests with a refused value, read DEPLOYMENT.md §6.');
    return 1;
  }
  for (const s of secrets) {
    if (s.problem) out(`[entrypoint] ${describeProblem(s)} ${BOOTSTRAP_NOTE}`);
    else if (s.generated) out(`[entrypoint] ${s.name}: generated, stored in ${s.file}`);
    else if (s.source === 'stored') out(`[entrypoint] ${s.name}: using the generated value stored in ${s.file}`);
    if (s.shadowsStored) out(`[entrypoint] ${s.name}: set in the environment; ${shadowWarning(s)}`);
  }
  const weakDatabase = databasePasswordWarning(env);
  if (weakDatabase) out(`[entrypoint] WARNING: ${weakDatabase}`);
  // SECRETS_DIR is named so a wrong mount shows in the log.
  out(`[entrypoint] secrets checked (generated values live in ${secretsDir(env)})`);
  return 0;
}
