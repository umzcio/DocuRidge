/**
 * The database password, judged without ever repeating it.
 *
 * Postgres takes POSTGRES_PASSWORD once, when it creates the database, and
 * docker-compose.yml builds the app's DATABASE_URL from the same line. The
 * env template once shipped a fixed value for it, so a deployment that kept
 * that line ran its database, superuser included, on a password anyone can
 * read in the repository. So:
 *
 *   - refused (the stack does not start; DEPLOYMENT.md §11): an empty
 *     password, or text a template in this repository has ever given it
 *     (`SHIPPED_DATABASE_PASSWORDS`). docker-compose.yml refuses both before
 *     a container is made, the postgres service refuses the shipped ones
 *     before Postgres starts, and the app refuses a DATABASE_URL that carries
 *     one (`getEnv`, so the entrypoint stops the boot);
 *   - warned about, never refused: a password that does not look like the
 *     output of a generator (../secret-check), or that has characters a URL
 *     must escape (Compose puts it into DATABASE_URL as it is). A deployment
 *     that runs today keeps running: Postgres was created with its password,
 *     and refusing one that works would only stop the app.
 *
 * Leaf module: no Node APIs (the entrypoint helper bundles it).
 */

import { SHIPPED_DATABASE_PASSWORDS, secretProblem, type SecretSpec } from './secret-check';

/** Held to the secrets' rules for the warning only. */
const PASSWORD_SPEC: SecretSpec = { name: 'POSTGRES_PASSWORD', minLength: 32, patternBits: 44, generatedBytes: 32 };

const SHIPPED = new Set(SHIPPED_DATABASE_PASSWORDS.map((p) => p.trim().toLowerCase()));

/** What a refusal tells the operator to do. */
export const DATABASE_PASSWORD_REMEDY =
  'Set POSTGRES_PASSWORD in .env to the output of `openssl rand -hex 32`, and change the password in Postgres to ' +
  'match if the database already exists (DEPLOYMENT.md §11)';

/** Why `password` must not be used for the database, or null. Never repeats it. */
export function databasePasswordProblem(password: string): string | null {
  if (password === '') return 'is empty';
  if (SHIPPED.has(password.trim().toLowerCase())) return 'is example text shipped with DocuRidge, which is public';
  return null;
}

/** Why `password`, usable, is still a poor one, or null. Never repeats it. */
export function databasePasswordWeakness(password: string): string | null {
  if (/[^A-Za-z0-9._~-]/.test(password)) {
    return 'has characters a URL must escape, and Compose puts it into DATABASE_URL as it is; use hex';
  }
  const problem = secretProblem(PASSWORD_SPEC, password);
  return problem ? `${problem.replace(/\.$/, '')}; use the output of \`openssl rand -hex 32\`` : null;
}

/**
 * The password in a postgres:// URL, or null when the URL carries none or
 * cannot be read as a URL (then nothing is judged: only a password that can
 * be read is known to be the shipped one).
 */
export function databaseUrlPassword(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol) || parsed.password === '') return null;
  try {
    return decodeURIComponent(parsed.password);
  } catch {
    return parsed.password;
  }
}

/** Why the database password in `url` must not be used, or null (`databasePasswordProblem`). */
export function databaseUrlProblem(url: string): string | null {
  const password = databaseUrlPassword(url);
  if (password === null) return null;
  const problem = databasePasswordProblem(password);
  return problem ? `its password ${problem}. ${DATABASE_PASSWORD_REMEDY}` : null;
}
