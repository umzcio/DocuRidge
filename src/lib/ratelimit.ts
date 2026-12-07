import { prisma } from './prisma';
import { getEnv } from './env';
import { aiOrgPerHour, aiPerHour } from './ai/limits';

/**
 * In-DB token bucket. Composite PK on (key, action, bucket) where bucket is
 * the minute floor of the current time. Sufficient for v1 single-instance
 * deployment; documented upgrade path is Redis.
 */

export type Action =
  | 'login'
  | 'login_account'
  /**
   * Sign-ins per account and client address block: how many of one client's
   * requests a minute count on the account's `login_account` allowance (half
   * of it), so no one client can spend it all (login/actions.ts).
   */
  | 'login_account_client'
  | 'register'
  | 'password_reset'
  /** Completing a reset (setting the new password: an Argon2 hash each), per client. */
  | 'password_reset_complete'
  | 'signing_token'
  | 'bulk_send_create'
  | 'ai_field_suggestions'
  /** AI provider calls per org, all its users together: hourly (`DOCURIDGE_AI_ORG_PER_HOUR`). */
  | 'ai_field_suggestions_org'
  /** AI provider calls for the whole deployment, one key: hourly (`DOCURIDGE_AI_PER_HOUR`). */
  | 'ai_field_suggestions_all'
  /** A sender's look at the canonical copy of a PDF before saving it (one worker job each), per user. */
  | 'document_preview'
  /**
   * Builder Save/Send, per user: counted before the request is parsed, so one that validation
   * refuses counts too. Each may run a job for its stamp images and one per document.
   */
  | 'envelope_create'
  | 'share_view'
  /**
   * The signing page, per recipient: each load reads the envelope's rules and the other
   * recipients' fields they name (envelopes/field-sources.ts), and the link is all it asks for.
   */
  | 'signing_page'
  /** One stored PDF served (canonical copy, upload or sealed file), per signing recipient, user or share link. */
  | 'document_read'
  /** Dashboard requests that append to an envelope's audit chain (audit JSON, comments), per user and envelope. */
  | 'envelope_event'
  /** "Retry sealing" (a full seal build each), per user and envelope: its own bucket, so downloads and comments cannot hold a retry back. */
  | 'seal_retry'
  /** Adding a webhook subscription (one name lookup each), per org. */
  | 'webhook_create'
  /**
   * A password-reset token and its mail, per user (so per address mailed), whoever asks and from
   * wherever: an hourly window (HOURLY), not a minute's.
   */
  | 'password_reset_mail'
  /** A registration's mail (verification link or existing-account notice), per address mailed: hourly. */
  | 'registration_mail'
  /** Saving a default signature or initials image from settings (an image inspection each), per user. */
  | 'default_signature'
  /** The same, per org: all its users together. */
  | 'default_signature_org'
  /**
   * Saving an envelope as a template, or making and sending an envelope from one, from the
   * dashboard (a copy of up to 2,000 field rows each), per user.
   */
  | 'template_copy'
  /** The same, per org: all its users together. */
  | 'template_copy_org'
  /** A contract-pipeline CSV export (up to 5,000 rows read in batches), per user. */
  | 'pipeline_export'
  /** Creating a folder, per user (an org's live folders are also capped: FOLDER_MAX_PER_ORG). */
  | 'folder_create'
  /** Publishing, rotating or withdrawing a template's public form (one audit event each), per user. */
  | 'public_form_change';

/**
 * Actions counted per clock hour rather than per minute: the mail one address
 * receives, which a requester who changes address (or a botnet) must not be
 * able to multiply. Their limit is per hour.
 */
const HOURLY: ReadonlySet<Action> = new Set<Action>([
  'password_reset_mail',
  'registration_mail',
  // A resource billed to the operator: accounts are free, so the bound that matters is not per user.
  'ai_field_suggestions_org',
  'ai_field_suggestions_all',
]);

/** Requests allowed per minute (per hour for the HOURLY actions). */
const LIMITS_PER_MIN: Record<Action, () => number> = {
  login: () => getEnv().RL_LOGIN_PER_MIN,
  login_account: () => getEnv().RL_LOGIN_ACCOUNT_PER_MIN,
  login_account_client: () => Math.max(1, Math.floor(getEnv().RL_LOGIN_ACCOUNT_PER_MIN / 2)),
  register: () => getEnv().RL_REGISTER_PER_MIN,
  password_reset: () => getEnv().RL_PASSWORD_RESET_PER_MIN,
  // The sign-in limit: like a sign-in, one hash each, and room for someone who mistypes the new password.
  password_reset_complete: () => getEnv().RL_LOGIN_PER_MIN,
  signing_token: () => getEnv().RL_SIGNING_TOKEN_PER_MIN,
  bulk_send_create: () => 5,
  ai_field_suggestions: () => 20,
  ai_field_suggestions_org: aiOrgPerHour,
  ai_field_suggestions_all: aiPerHour,
  // Above an envelope's document cap (PDF_MAX_ENVELOPE_ITEMS, 25 by default), so one full envelope fits in a minute.
  document_preview: () => 30,
  // Each request may prepare a full envelope (PDF_MAX_ENVELOPE_ITEMS documents), but a user runs one
  // request at a time (document-work.ts), so this bounds sustained use while leaving room for a
  // sender who saves or sends several small envelopes in a row, or corrects a refused one and
  // tries again (refused requests count).
  envelope_create: () => 20,
  share_view: () => getEnv().RL_SHARE_VIEW_PER_MIN,
  // A signer opens the link, perhaps reloads it or opens it again from the mail: a few a minute.
  signing_page: () => 30,
  document_read: () => getEnv().RL_DOCUMENT_READ_PER_MIN,
  envelope_event: () => 10,
  seal_retry: () => 5,
  // The per-org subscription limit by default (WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG), so an admin can set an org up in one go.
  webhook_create: () => 10,
  // Per hour (HOURLY). Room for someone who asks again because a mail is slow, and no more.
  password_reset_mail: () => getEnv().RL_ACCOUNT_MAIL_PER_HOUR,
  registration_mail: () => getEnv().RL_ACCOUNT_MAIL_PER_HOUR,
  // A person saves a signature and initials, and perhaps corrects one: a few a minute at most.
  default_signature: () => 10,
  default_signature_org: () => 60,
  // The builder's limit: a sender who sends several envelopes from templates in a row, or retries
  // a refused one, fits; each also runs one at a time per user (document-work.ts).
  template_copy: () => 20,
  template_copy_org: () => 60,
  // Someone downloads the report, changes a filter and downloads it again: a few a minute.
  pipeline_export: () => 6,
  // Someone setting up a filing scheme names a folder every few seconds at most.
  folder_create: () => 20,
  // Publishing a form, rotating a leaked link, withdrawing it: a few a minute at most.
  public_form_change: () => 10,
};

export interface RateLimitResult {
  allowed: boolean;
  /** Current count within the active bucket. */
  count: number;
  /** Limit for this action. */
  limit: number;
  /** Seconds until the bucket rolls over. */
  retryAfterSeconds: number;
}

function bucketStart(hourly: boolean): Date {
  const now = new Date();
  if (hourly) now.setMinutes(0, 0, 0);
  else now.setSeconds(0, 0);
  return now;
}

function secondsUntilNextBucket(hourly: boolean): number {
  const now = new Date();
  return hourly ? 3600 - now.getMinutes() * 60 - now.getSeconds() : 60 - now.getSeconds();
}

/**
 * Check a rate limit and increment the counter. Atomic via Prisma upsert.
 * Returns whether the request is allowed and how long until the next bucket.
 */
export async function checkRateLimit(
  key: string,
  action: Action,
): Promise<RateLimitResult> {
  const limit = LIMITS_PER_MIN[action]();
  const hourly = HOURLY.has(action);
  const bucket = bucketStart(hourly);

  const updated = await prisma.rateLimit.upsert({
    where: { key_action_bucket: { key, action, bucket } },
    update: { count: { increment: 1 } },
    create: { key, action, bucket, count: 1 },
  });

  const result: RateLimitResult = {
    allowed: updated.count <= limit,
    count: updated.count,
    limit,
    retryAfterSeconds: secondsUntilNextBucket(hourly),
  };

  maybeCleanup();

  return result;
}

/**
 * Whether the current bucket of `action` for `key` still has room, without
 * counting this request in it.
 */
export async function rateLimitHasRoom(key: string, action: Action): Promise<boolean> {
  const row = await prisma.rateLimit.findUnique({
    where: { key_action_bucket: { key, action, bucket: bucketStart(HOURLY.has(action)) } },
    select: { count: true },
  });
  return (row?.count ?? 0) < LIMITS_PER_MIN[action]();
}

/**
 * Take back one request counted by `checkRateLimit` in the current bucket,
 * for a request refused afterwards by another limit and never served. Never
 * below zero; best effort.
 */
export async function giveBackRateLimit(key: string, action: Action): Promise<void> {
  await prisma.rateLimit
    .updateMany({
      where: { key, action, bucket: bucketStart(HOURLY.has(action)), count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    })
    .catch(() => undefined);
}

/** Seconds until the bucket of `action` rolls over (a `Retry-After` for a refusal from `rateLimitHasRoom`). */
export function rateLimitRetryAfter(action: Action): number {
  return secondsUntilNextBucket(HOURLY.has(action));
}

/**
 * Best-effort cleanup of buckets older than 1 hour (an hourly bucket is older
 * than that only once its hour is over). Call from a periodic
 * background job; safe to skip on a fresh stack.
 */
export async function cleanupOldBuckets(): Promise<number> {
  const cutoff = new Date(Date.now() - 60 * 60 * 1000);
  const { count } = await prisma.rateLimit.deleteMany({
    where: { bucket: { lt: cutoff } },
  });
  return count;
}

let lastCleanupAt = 0;

/**
 * Prune expired buckets at most once per interval per process. The table is
 * insert-only on every rate-limited request, so something has to delete rows;
 * doing it opportunistically here avoids introducing a scheduler for one query.
 * Fire-and-forget — a failed prune must never affect a rate-limit decision.
 */
function maybeCleanup(): void {
  const intervalMs = getEnv().RATELIMIT_CLEANUP_INTERVAL_MINUTES * 60 * 1000;
  const now = Date.now();
  if (now - lastCleanupAt < intervalMs) return;
  lastCleanupAt = now;
  void cleanupOldBuckets().catch(() => undefined);
}

/** Test-only: reset the cleanup gate so a test can observe the first call. */
export function _resetCleanupGate(): void {
  lastCleanupAt = 0;
}
