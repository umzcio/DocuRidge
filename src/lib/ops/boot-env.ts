/**
 * The container's check of its settings, run once by the entrypoint right
 * after the secrets step (scripts/boot-secrets.ts) and before migrations or
 * the app.
 *
 * `getEnv` validates every setting, but the app calls it only when a request
 * first needs one: with an invalid setting the container used to start, its
 * health check stayed green, and requests failed one by one (or, for a
 * setting read with a fallback, the value was silently not used). Loading
 * the environment here makes "an invalid value stops the app at boot" true
 * of every setting in the schema: the secrets are in place by now, so what
 * `getEnv` sees is what the app will see.
 */
import { getEnv } from '../env';

export interface BootEnvIo {
  err?: (line: string) => void;
}

/**
 * What stops the environment from loading, a line each, as `getEnv` words
 * it; empty when it loads. Never throws: for a caller that reports (the
 * operator's `--check`) rather than refuses.
 */
export function environmentProblems(): string[] {
  try {
    getEnv();
    return [];
  } catch (error) {
    return (error instanceof Error ? error.message : String(error)).split('\n').filter((line) => line.trim() !== '');
  }
}

/** 0 when the environment loads; 1, after saying why on stderr, when it does not. */
export function checkEnvironment(io: BootEnvIo = {}): number {
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const problems = environmentProblems();
  if (problems.length === 0) return 0;
  err('[entrypoint] refusing to start: the environment is not valid.');
  for (const line of problems) err(`[entrypoint] ${line}`);
  return 1;
}
