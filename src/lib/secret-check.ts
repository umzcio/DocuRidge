/**
 * Is a configured secret plausibly a random value?
 *
 * One rule set for the two places that accept the four secrets: the container
 * entrypoint (scripts/boot-secrets.ts, before migrations and bootstrap) and
 * `getEnv()`. Length alone is not a test: `.env.example` once wrote each
 * secret as an empty value followed by a same-line comment, Docker Compose
 * passed the comment text on as the value, and all four comments were long
 * enough. A deployment that copied the template then signed tokens with text
 * anyone can read in the repository.
 *
 * The rules must never refuse what the documented generators produce
 * (`openssl rand -base64 32`, `-hex 32`, the entrypoint's base64url), so they
 * look only for what a random value cannot be. No dependencies: this module
 * is bundled into the entrypoint helper and imported by middleware.
 */

export interface SecretSpec {
  name: string;
  /** Shortest accepted value, in characters. */
  minLength: number;
  /** Fewest distinct characters accepted. */
  minDistinct: number;
  /** Random bytes behind a value the entrypoint generates (base64url). */
  generatedBytes: number;
}

// minDistinct: a random 64-digit hex string has fewer than 8 distinct digits
// about once in 10^19 draws (a 32-digit one, once in 10^7), and a random
// 16-digit one fewer than 5 about once in 10^6, so a real secret is not
// refused; "xxxx…" and "0000…" are.
export const SECRET_SPECS: readonly SecretSpec[] = [
  { name: 'SESSION_SECRET', minLength: 32, minDistinct: 8, generatedBytes: 32 },
  { name: 'JWS_SIGNING_TOKEN_SECRET', minLength: 32, minDistinct: 8, generatedBytes: 32 },
  { name: 'JWS_RESET_TOKEN_SECRET', minLength: 32, minDistinct: 8, generatedBytes: 32 },
  { name: 'BOOTSTRAP_TOKEN', minLength: 16, minDistinct: 5, generatedBytes: 24 },
];

export const SECRET_NAMES: readonly string[] = SECRET_SPECS.map((s) => s.name);

/**
 * Every value a template in this repository has ever given one of the four
 * secrets (or a password), as the container received it. Public, so never a
 * secret. Most are caught by a general rule too; the list stays so that a
 * template value is refused even if a rule is later relaxed. Add to it when a
 * template changes; never remove.
 */
export const SHIPPED_TEMPLATE_TEXT: readonly string[] = [
  // .env.example up to 2026-11: Compose turned each comment into the value.
  '# 32-byte random base64 — server-side session signing',
  '# 32-byte random base64 — signs recipient signing tokens',
  '# 32-byte random base64 — signs password-reset/email-verify tokens',
  '# auto-generated on first boot if blank',
  // .env.e2e.example up to 2026-11.
  'e2e-session-secret-not-real-0000000000',
  'e2e-signing-secret-not-real-000000000',
  'e2e-reset-secret-not-real-00000000000',
  'e2e-bootstrap-token-not-real',
  'e2e-only-not-a-real-secret',
  // POSTGRES_PASSWORD in .env.example.
  'change-me-in-real-deploy',
];

/** Lowercased fragments no random value contains by chance (odds below 1 in 10^8 each). */
const PLACEHOLDER_FRAGMENTS = ['change-me', 'changeme', 'not-real', 'placeholder', 'your-secret', 'example'];

function normalise(value: string): string {
  return value.trim().replace(/^#\s*/, '').toLowerCase();
}

const SHIPPED_NORMALISED = new Set(SHIPPED_TEMPLATE_TEXT.map(normalise));

/**
 * Why `value` cannot be used as the secret `spec`, or null when it can. The
 * text is safe to log: it never repeats the value.
 */
export function secretProblem(spec: SecretSpec, value: string): string | null {
  if (value.startsWith('#')) {
    return 'starts with "#": this is a comment from the env template, not a secret';
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return 'contains whitespace: a secret is one unbroken random string';
  }
  const lowered = value.toLowerCase();
  if (SHIPPED_NORMALISED.has(normalise(value)) || PLACEHOLDER_FRAGMENTS.some((f) => lowered.includes(f))) {
    return 'is example or placeholder text, which is public';
  }
  if (value.length < spec.minLength) {
    return `must be at least ${spec.minLength} characters`;
  }
  if (new Set(value).size < spec.minDistinct) {
    return 'is not random: it repeats a few characters';
  }
  return null;
}

export function secretSpec(name: string): SecretSpec {
  const spec = SECRET_SPECS.find((s) => s.name === name);
  if (!spec) throw new Error(`unknown secret ${name}`);
  return spec;
}
