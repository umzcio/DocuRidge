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

/** 0 when the environment loads; 1, after saying why on stderr, when it does not. */
export function checkEnvironment(io: BootEnvIo = {}): number {
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    getEnv();
    return 0;
  } catch (error) {
    err('[entrypoint] refusing to start: the environment is not valid.');
    for (const line of (error instanceof Error ? error.message : String(error)).split('\n')) err(`[entrypoint] ${line}`);
    return 1;
  }
}
