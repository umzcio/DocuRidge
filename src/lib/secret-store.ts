import { readFileSync } from 'node:fs';
import path from 'node:path';
import { secretProblem, secretSpec, type SecretSpec } from './secret-check';

/**
 * The one reader of the four secrets. Everything that needs a secret's value
 * goes through `effectiveSecret`: `getEnv()` in the app and in every bundled
 * script, and the entrypoint's helper (src/lib/ops/boot-secrets.ts).
 *
 * A secret set in the environment is used as given. One left empty there is
 * read from SECRETS_DIR on the data volume, where the entrypoint generated it.
 * Nothing copies a stored value into the environment: a process started with
 * `docker exec` gets the container's configured environment, not what the
 * entrypoint exported, so a value that lived only in the entrypoint's exports
 * would be missing there (DEPLOYMENT.md's backfill commands failed that way).
 * Reading the file in one place also means one rule for what the file holds.
 */

export const DEFAULT_SECRETS_DIR = '/data/secrets';

export function secretsDir(env: Record<string, string | undefined>): string {
  return env.SECRETS_DIR || DEFAULT_SECRETS_DIR;
}

export type StoredSecret = { state: 'absent' } | { state: 'unreadable' } | { state: 'present'; value: string };

/**
 * The value a secret's file holds: its content less one final line ending
 * (LF or CRLF), which is how the entrypoint writes it and how an editor on
 * any platform leaves it. Anything else in the file is part of the value and
 * is judged with it, so a stray space or blank line is refused, not trimmed.
 */
export function readStoredSecret(file: string): StoredSecret {
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { state: 'absent' } : { state: 'unreadable' };
  }
  return { state: 'present', value: content.replace(/\r?\n$/, '') };
}

export type SecretSource = 'environment' | 'stored' | 'missing';

export interface EffectiveSecret {
  name: string;
  /** Where the value in use comes from. */
  source: SecretSource;
  /** Where a generated value is (or would be) kept. */
  file: string;
  /** The value in use; null when there is none or it could not be read. Never log it. */
  value: string | null;
  /** Why the value cannot be used; null when it can. Never contains the value. */
  problem: string | null;
  /**
   * The environment's value is in use while a different one sits in `file`.
   * Emptying the variable later would bring the stored one back.
   */
  shadowsStored: boolean;
}

export function effectiveSecret(spec: SecretSpec, env: Record<string, string | undefined>): EffectiveSecret {
  const file = path.join(secretsDir(env), spec.name);
  const fromEnv = env[spec.name] ?? '';
  const base = { name: spec.name, file, shadowsStored: false };
  if (fromEnv !== '') {
    const stored = readStoredSecret(file);
    return {
      ...base,
      source: 'environment',
      value: fromEnv,
      problem: secretProblem(spec, fromEnv),
      shadowsStored: stored.state === 'present' && stored.value !== fromEnv,
    };
  }
  const stored = readStoredSecret(file);
  if (stored.state === 'absent') return { ...base, source: 'missing', value: null, problem: null };
  if (stored.state === 'unreadable') {
    return { ...base, source: 'stored', value: null, problem: 'cannot be read' };
  }
  return { ...base, source: 'stored', value: stored.value, problem: secretProblem(spec, stored.value) };
}

/** Where the value in use comes from, for a message. */
export function describeSource(secret: EffectiveSecret): string {
  return secret.source === 'environment' ? 'set in the environment' : `stored in ${secret.file}`;
}

/**
 * What to do about a refused secret. A stored file is never deleted or
 * replaced by the software: it may be the only copy of the value that
 * outstanding signing links were made with.
 */
export function remedy(secret: EffectiveSecret): string {
  if (secret.source === 'environment') {
    return (
      `Empty ${secret.name} in .env (nothing after "=", no comment on that line) to have one generated, ` +
      'or set it to the output of `openssl rand -base64 32`.'
    );
  }
  if (secret.source === 'stored' && secret.value === null) {
    return `Make ${secret.file} readable by the user the app runs as, or set ${secret.name} in .env.`;
  }
  if (secret.source === 'stored') {
    return (
      `The file ${secret.file} was not written whole, or was changed by hand. Nothing deletes or replaces it ` +
      'for you. If another container was starting on this volume at the same moment, start this one again ' +
      'before changing anything. If links signed with its old value must keep working, restore the file from ' +
      'a backup of the data volume. Otherwise, with every container on this volume stopped, delete it and ' +
      `start again to have a new one generated, or set ${secret.name} in .env.`
    );
  }
  if (secret.problem) {
    return `Check that ${path.dirname(secret.file)} is on the data volume and writable by the user the app runs as.`;
  }
  return `Restart the container to have ${secret.name} generated, or set it in .env.`;
}

/** One line saying what is wrong with a secret, or null. Safe to log. */
export function describeProblem(secret: EffectiveSecret): string | null {
  if (secret.source === 'missing' && !secret.problem) {
    return `${secret.name} is not set, and no generated value is stored in ${secret.file}. ${remedy(secret)}`;
  }
  if (!secret.problem) return null;
  if (secret.source === 'missing') return `${secret.name} ${secret.problem}. ${remedy(secret)}`;
  return `${secret.name} (${describeSource(secret)}) ${secret.problem}. ${remedy(secret)}`;
}

/** The usable value of one secret, or an error saying why there is none. */
export function requireSecret(name: string, env: Record<string, string | undefined> = process.env): string {
  const secret = effectiveSecret(secretSpec(name), env);
  const problem = describeProblem(secret);
  if (problem || secret.value === null) throw new Error(problem ?? `${name} is not available`);
  return secret.value;
}
