import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { SECRET_SPECS, type SecretSpec } from '../secret-check';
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
 *
 * This step only checks and generates. It hands no value to the shell: the
 * app and every script read the secrets themselves through ../secret-store.
 * Nothing here prints a secret.
 */

export interface BootSecret extends EffectiveSecret {
  /** This run created the stored value. */
  generated: boolean;
}

/**
 * Store a new value for `spec` without ever exposing a partial file or
 * replacing an existing one. The value is written and flushed under a
 * temporary name, then given its real name with link(2), which is atomic and
 * fails if the name is taken. Two containers starting on one volume both get
 * here; one link wins, the other finds the name taken, and both go on to read
 * the same file. A crash at any point leaves either no file or a whole one.
 */
function storeNewSecret(spec: SecretSpec, file: string): void {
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
      linkSync(temporary, file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      // A volume that cannot hard-link (some network and desktop mounts).
      // Copying still refuses to replace a file, but is not atomic: a crash
      // inside it leaves a partial file, which the next boot reports.
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw e;
      try {
        copyFileSync(temporary, file, constants.COPYFILE_EXCL);
      } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code !== 'EEXIST') throw copyError;
        return;
      }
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

export interface ResolveOptions {
  env: Record<string, string | undefined>;
  /** Create and store values for secrets that are empty and not stored yet. */
  generate: boolean;
}

export function resolveSecrets(opts: ResolveOptions): BootSecret[] {
  const inspect = (spec: SecretSpec): BootSecret => ({ ...effectiveSecret(spec, opts.env), generated: false });
  const secrets = SECRET_SPECS.map(inspect);
  // Generate only when every configured value is usable: a refused boot
  // changes nothing on the volume.
  if (!opts.generate || secrets.some((s) => s.problem)) return secrets;
  return secrets.map((secret, i) => {
    if (secret.source !== 'missing') return secret;
    const spec = SECRET_SPECS[i]!;
    try {
      storeNewSecret(spec, secret.file);
    } catch {
      // Running on with a value that dies with the process would void every
      // signing link at the next restart, so this is a failure, not a warning.
      return {
        ...secret,
        problem: `is empty and a generated value could not be stored in ${path.dirname(secret.file)}`,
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
}

function shadowWarning(secret: BootSecret): string {
  return (
    `a different generated value is also stored in ${secret.file}. It is not in use, and it would come back ` +
    `into use if ${secret.name} were emptied in .env. Delete that file if you do not mean to return to it.`
  );
}

/**
 * `boot-secrets.cjs` (entrypoint): validate, generate what is empty, exit 1
 * with the reasons if anything is refused.
 * `boot-secrets.cjs --check` (operator, any time, also before an upgrade):
 * report which source each secret is taken from and whether it is usable;
 * changes nothing; exit 1 if a value is refused.
 */
export function main(argv: string[], io: BootSecretsIo = {}): number {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const check = argv.includes('--check');
  const secrets = resolveSecrets({ env, generate: !check });
  const refused = secrets.filter((s) => s.problem);

  if (check) {
    for (const s of secrets) {
      if (s.problem) out(`${s.name}: REFUSED. ${describeProblem(s)}`);
      else if (s.source === 'missing') {
        out(`${s.name}: not set, and nothing is stored in ${s.file}: one is generated at the next start`);
      } else out(`${s.name}: ok (in use: the value ${describeSource(s)})`);
      if (s.shadowsStored) out(`${s.name}: WARNING: ${shadowWarning(s)}`);
    }
    if (refused.length > 0) err('If this instance has served requests with a refused value, read DEPLOYMENT.md §6.');
    return refused.length === 0 ? 0 : 1;
  }

  if (refused.length > 0) {
    err(`[entrypoint] refusing to start: ${refused.length === 1 ? 'a secret is' : 'secrets are'} not usable.`);
    for (const s of refused) err(`[entrypoint]   ${describeProblem(s)}`);
    err('[entrypoint] If this instance has served requests with a refused value, read DEPLOYMENT.md §6.');
    return 1;
  }
  for (const s of secrets) {
    if (s.generated) out(`[entrypoint] ${s.name}: generated, stored in ${s.file}`);
    else if (s.source === 'stored') out(`[entrypoint] ${s.name}: using the generated value stored in ${s.file}`);
    if (s.shadowsStored) out(`[entrypoint] ${s.name}: set in the environment; ${shadowWarning(s)}`);
  }
  // SECRETS_DIR is named so a wrong mount shows in the log.
  out(`[entrypoint] secrets checked (generated values live in ${secretsDir(env)})`);
  return 0;
}
