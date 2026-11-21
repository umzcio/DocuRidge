import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SECRET_SPECS, secretProblem, type SecretSpec } from '../secret-check';

/**
 * Where the container's four secrets come from, decided once per boot by the
 * entrypoint (bundled as boot-secrets.cjs; see scripts/boot-secrets.ts).
 *
 *   - A value set in the environment is used as given, if it is plausibly
 *     random. Otherwise boot stops: a comment or placeholder is never kept,
 *     and never silently replaced either, because an instance that ran with
 *     public secrets needs its operator's attention (SECURITY.md §3.9.2).
 *   - An empty value means "generate one". The value is written to
 *     SECRETS_DIR on the data volume and read back on later boots, so signing
 *     links and the bootstrap token survive a restart and the operator can
 *     read the token. Before this, a generated value lived only in the
 *     process: /app is not writable by the runtime user.
 *
 * Nothing here prints a secret.
 */

export const DEFAULT_SECRETS_DIR = '/data/secrets';

export type SecretSource = 'environment' | 'stored' | 'generated' | 'missing';

export interface SecretStatus {
  name: string;
  source: SecretSource;
  /** Where a generated value is (or would be) kept. */
  file: string;
  /** Why the value cannot be used; null when it can. Never contains the value. */
  problem: string | null;
}

export interface ResolveOptions {
  env: Record<string, string | undefined>;
  dir: string;
  /** Create and store values for secrets that are empty and not stored yet. */
  generate: boolean;
}

function readStored(file: string): string {
  return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
}

function inspect(spec: SecretSpec, opts: ResolveOptions): SecretStatus {
  const file = path.join(opts.dir, spec.name);
  const fromEnv = opts.env[spec.name] ?? '';
  if (fromEnv !== '') {
    return { name: spec.name, source: 'environment', file, problem: secretProblem(spec, fromEnv) };
  }
  if (!existsSync(file)) return { name: spec.name, source: 'missing', file, problem: null };
  try {
    return { name: spec.name, source: 'stored', file, problem: secretProblem(spec, readStored(file)) };
  } catch {
    return { name: spec.name, source: 'stored', file, problem: 'is stored in a file that cannot be read' };
  }
}

function generate(spec: SecretSpec, status: SecretStatus, dir: string): SecretStatus {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 'wx': never overwrite. A value another boot stored is the one in use.
    writeFileSync(status.file, `${randomBytes(spec.generatedBytes).toString('base64url')}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    return { ...status, source: 'generated' };
  } catch {
    // Running on with a value that dies with the process would void every
    // signing link at the next restart, so this is a failure, not a warning.
    return { ...status, problem: `is empty and a generated value could not be stored in ${dir}` };
  }
}

export function resolveSecrets(opts: ResolveOptions): SecretStatus[] {
  const statuses = SECRET_SPECS.map((spec) => inspect(spec, opts));
  // Generate only when every configured value is usable: a refused boot
  // changes nothing on the volume.
  if (!opts.generate || statuses.some((s) => s.problem)) return statuses;
  return statuses.map((status, i) =>
    status.source === 'missing' ? generate(SECRET_SPECS[i]!, status, opts.dir) : status,
  );
}

function origin(status: SecretStatus): string {
  return status.source === 'environment' ? 'set in the environment' : `stored in ${status.file}`;
}

export interface BootSecretsIo {
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

/**
 * `boot-secrets.cjs` (entrypoint): validate, generate what is empty, exit 1
 * with the reasons if anything is refused.
 * `boot-secrets.cjs --check` (operator, in the running container): report
 * where each secret comes from and whether it is usable; changes nothing.
 */
export function main(argv: string[], io: BootSecretsIo = {}): number {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const check = argv.includes('--check');
  const dir = env.SECRETS_DIR || DEFAULT_SECRETS_DIR;
  const statuses = resolveSecrets({ env, dir, generate: !check });
  const refused = statuses.filter((s) => s.problem || (check && s.source === 'missing'));

  if (check) {
    for (const s of statuses) {
      if (s.problem) out(`${s.name}: REFUSED (${origin(s)}): ${s.problem}`);
      else if (s.source === 'missing') out(`${s.name}: REFUSED: not set, and nothing is stored in ${s.file}`);
      else out(`${s.name}: ok (${origin(s)})`);
    }
  } else {
    for (const s of statuses) {
      if (s.problem) continue;
      if (s.source === 'generated') out(`[entrypoint] generated ${s.name} and stored it in ${s.file}`);
      else if (s.source === 'stored') out(`[entrypoint] ${s.name}: using the generated value stored in ${s.file}`);
    }
  }

  if (refused.length === 0) return 0;
  if (!check) {
    err('[entrypoint] refusing to start: a secret is not usable.');
    for (const s of refused) err(`[entrypoint]   ${s.name} (${origin(s)}) ${s.problem}`);
  }
  err(
    'Leave a secret empty in .env (nothing after "=", no comment on that line) to have one generated, ' +
      'or set a random value (openssl rand -base64 32). If this instance has already served requests ' +
      'with a refused value, read SECURITY.md §3.9.2 first.',
  );
  return 1;
}
