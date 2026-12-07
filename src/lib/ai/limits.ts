/**
 * Bounds on calls to the AI provider (`DOCURIDGE_AI_BASE_URL`).
 *
 * The provider is one shared thing, reached with the operator's credential:
 * a local model on a GPU that serves one or two pages at a time, or a
 * metered API billed to the operator. Open registration makes every new user
 * the admin of an organisation that may use it, and accounts and
 * organisations cost nothing to make. So besides each user's per-minute
 * limit (`ai_field_suggestions` in ratelimit.ts), calls are bounded in
 * flight for the process, with a share per organisation and per user
 * (`admission.ts`), and in number per hour, per organisation and for the
 * whole deployment, however many accounts ask.
 *
 * Leaf module: reads its settings from `process.env` per call (like
 * `webhooks/limits.ts`), so ratelimit.ts can use it and tests can change them.
 */

/** Default for `DOCURIDGE_AI_CONCURRENCY`: provider calls in flight for the process. */
export const DEFAULT_AI_CONCURRENCY = 2;
/** The setting cannot raise calls in flight past this. */
export const AI_CONCURRENCY_CEILING = 64;
/** Default for `DOCURIDGE_AI_ORG_PER_HOUR`: provider calls per organisation, all its users together, per clock hour. */
export const DEFAULT_AI_ORG_PER_HOUR = 300;
/** Default for `DOCURIDGE_AI_PER_HOUR`: provider calls for the whole deployment per clock hour. */
export const DEFAULT_AI_PER_HOUR = 1500;

/**
 * Longest wait for a provider slot before the page is answered busy (503).
 * With the provider's own 45 s limit, a request ends well inside the proxy's
 * timeout.
 */
export const AI_QUEUE_MS = 30_000;
/** Requests one organisation may have waiting for a slot; one more is answered busy at once. */
export const AI_MAX_WAITING_PER_ORG = 8;
/** Requests waiting in all, a backstop on the list's length. */
export const AI_MAX_WAITING = 256;
/** `Retry-After` on a busy answer, in seconds. */
export const AI_BUSY_RETRY_AFTER_S = 15;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Provider calls in flight for the process (`DOCURIDGE_AI_CONCURRENCY`). */
export function aiConcurrency(): number {
  return Math.min(positiveInt('DOCURIDGE_AI_CONCURRENCY', DEFAULT_AI_CONCURRENCY), AI_CONCURRENCY_CEILING);
}

/** Provider calls one organisation may make per clock hour (`DOCURIDGE_AI_ORG_PER_HOUR`). */
export function aiOrgPerHour(): number {
  return positiveInt('DOCURIDGE_AI_ORG_PER_HOUR', DEFAULT_AI_ORG_PER_HOUR);
}

/** Provider calls the whole deployment may make per clock hour (`DOCURIDGE_AI_PER_HOUR`). */
export function aiPerHour(): number {
  return positiveInt('DOCURIDGE_AI_PER_HOUR', DEFAULT_AI_PER_HOUR);
}
