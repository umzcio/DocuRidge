import { z } from 'zod';
import { parseSsoIssuerBindings } from './auth/sso-bindings';
import { databaseUrlProblem } from './database-password';
import { SECRET_SPECS } from './secret-check';
import { orgQuotasProblem } from './storage-settings';
import { describeProblem, effectiveSecret } from './secret-store';

/**
 * Environment validation. Failures here halt boot — better than a 500 mid-flow.
 *
 * An empty value means "not set", for every setting: `NAME=` in an env file
 * is how a template leaves something to its default, and Compose passes it on
 * as an empty string (which would otherwise fail a URL check or coerce to the
 * number 0).
 *
 * The four secrets (SESSION_SECRET, JWS_*_SECRET, BOOTSTRAP_TOKEN) are not
 * taken from `process.env` alone: one left empty there is read from the data
 * volume, where the entrypoint generated it, by the reader every process
 * shares (./secret-store). Each must look like generator output
 * (./secret-check); the entrypoint has already refused to boot otherwise.
 * BOOTSTRAP_TOKEN alone may come back as '' (see getEnv).
 */
const Schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),

  PUBLIC_URL: z.string().url(),

  /**
   * docker-compose.yml builds it from POSTGRES_USER, POSTGRES_PASSWORD and
   * POSTGRES_DB. One whose password is empty text, or text a template in
   * this repository ever shipped, is refused (./database-password): the
   * container stops at boot and the line is named, never its value.
   */
  DATABASE_URL: z
    .string()
    .min(1)
    .superRefine((url, ctx) => {
      const problem = databaseUrlProblem(url);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),

  MAIL_BACKEND: z.enum(['mailhog', 'smtp_relay']).default('mailhog'),
  MAILHOG_HOST: z.string().default('docuridge_mailhog'),
  MAILHOG_PORT: z.coerce.number().int().positive().default(1025),
  /** Hostname of the production SMTP relay (your org's mail server). */
  SMTP_RELAY_HOST: z.string().default(''),
  SMTP_RELAY_PORT: z.coerce.number().int().positive().default(25),
  /**
   * Set to 'true' ONLY to talk to a relay presenting a self-signed or
   * otherwise unverifiable certificate. Outbound mail carries signing links
   * that authorize signing as a recipient, so disabling verification exposes
   * them to anyone on the path between the app and the relay.
   */
  SMTP_RELAY_ALLOW_INVALID_CERT: z.enum(['true', 'false']).default('false'),
  MAIL_FROM_DEFAULT: z.string().default('DocuRidge <docuridge@example.com>'),
  /**
   * Comma-separated list of recipient email addresses that may receive real
   * outbound mail when MAIL_BACKEND=smtp_relay. The code-level safety net
   * (`isAllowedRecipient`) reads this once at module load. Empty list →
   * nothing sends, even if a valid backend is configured. To remove the
   * allowlist gate entirely, see DEPLOYMENT.md.
   */
  MAIL_ALLOWLIST: z.string().default(''),

  /**
   * Comma-separated hostnames that may receive webhooks despite resolving to
   * a private, loopback, or link-local address. Empty by default: webhook URLs
   * are admin-supplied and the app sits on a Docker network with Postgres and
   * MailHog, so an unrestricted target turns the dispatcher into an internal
   * port scanner. Add a host only when you deliberately webhook to a service
   * on your own network.
   */
  WEBHOOK_ALLOWED_INTERNAL_HOSTS: z.string().default(''),
  /**
   * Webhook subscriptions one org may hold, and the most one audit event is
   * delivered to (values above 100 count as 100). Lowering it deletes nothing: an org
   * holding more keeps its rows, and its oldest enabled ones up to the limit
   * keep receiving events. Read by `src/lib/webhooks/limits.ts`.
   */
  WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG: z.coerce.number().int().positive().default(10),
  /**
   * Live folders one org may hold. Lowering it deletes nothing: an org
   * holding more keeps them and cannot create another until it is under the
   * limit. Read by `src/lib/folders/limits.ts`.
   */
  FOLDER_MAX_PER_ORG: z.coerce.number().int().positive().default(500),

  /**
   * Operator-set SSO bindings: comma-separated `<org-slug>=<issuer-url>`
   * entries, the issuer exactly as entered in that org's SSO settings. Org
   * admins choose their own issuer and SSO trusts its email claim, so SSO
   * runs only for an org whose (slug, issuer) pair is listed here — trusting
   * an issuer for every org would let any self-registered admin capture a
   * trusted IdP's users. A malformed entry (no `=`, empty slug, non-https
   * issuer, slug listed twice) halts boot. Empty disables SSO.
   */
  SSO_TRUSTED_ISSUERS: z
    .string()
    .default('')
    .superRefine((raw, ctx) => {
      for (const { entry, reason } of parseSsoIssuerBindings(raw).invalid) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `invalid entry "${entry}": ${reason}` });
      }
    }),

  SESSION_SECRET: z.string(),
  JWS_SIGNING_TOKEN_SECRET: z.string(),
  JWS_RESET_TOKEN_SECRET: z.string(),

  BOOTSTRAP_TOKEN: z.string(),
  BOOTSTRAP_ADMIN_EMAIL: z.string().email().default('admin@example.com'),
  BOOTSTRAP_ADMIN_NAME: z.string().default('DocuRidge Admin'),
  BOOTSTRAP_ORG_NAME: z.string().default('Acme Org'),
  BOOTSTRAP_ORG_SLUG: z.string().default('acme'),

  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(12),

  /**
   * Minimum seconds between `Session.lastSeenAt` writes. getSession() is called
   * many times per request, and the timestamp is only used for operator
   * visibility, so writing it on every read costs WAL and dead tuples for no
   * benefit. 0 disables throttling (write every time).
   */
  SESSION_HEARTBEAT_SECONDS: z.coerce.number().int().min(0).default(60),

  /**
   * Minimum minutes between opportunistic prunes of expired rate-limit buckets.
   * The table is insert-only on every rate-limited request, so without this it
   * grows without bound.
   */
  RATELIMIT_CLEANUP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(15),

  /**
   * Password sign-in lockout (`src/lib/auth/lockout.ts`): LOCKOUT_MAX_ATTEMPTS
   * checks per account and source (client address block, or a browser the
   * owner has signed in from) in any two consecutive LOCKOUT_WINDOW_MINUTES
   * buckets; the sources that are not the owner's browsers share an
   * account-wide lock (`accountLockout`) no one source can reach alone.
   */
  LOCKOUT_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOCKOUT_WINDOW_MINUTES: z.coerce.number().int().positive().default(15),
  LOCKOUT_DURATION_MINUTES: z.coerce.number().int().positive().default(15),
  /**
   * Per-recipient access-code lockout (independent of source IP). After
   * ACCESS_CODE_MAX_ATTEMPTS wrong codes without a success, every attempt for
   * that recipient, right or wrong, is refused for ACCESS_CODE_LOCK_MINUTES,
   * doubling with each further lockout up to ACCESS_CODE_LOCK_MAX_MINUTES.
   * Failures do not age out, so slow guessing still hits the lock. With the
   * defaults a 14-day link allows roughly 100 guesses in total.
   */
  ACCESS_CODE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  ACCESS_CODE_LOCK_MINUTES: z.coerce.number().int().positive().default(15),
  ACCESS_CODE_LOCK_MAX_MINUTES: z.coerce.number().int().positive().default(1440),
  PASSWORD_MIN_LENGTH: z.coerce.number().int().min(8).default(12),

  /**
   * Number of trusted reverse proxies in front of the app (`getClientIp`,
   * src/lib/util.ts): the client's address is the entry this many from the
   * RIGHT of X-Forwarded-For (the deployed nginx appends with
   * $proxy_add_x_forwarded_for, so anything further left was supplied by the
   * client); 1 is the documented deployment behind one nginx; 0 says there
   * is no proxy, and no header is believed.
   */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
  /**
   * The one header the client's address is taken from (`getClientIp`):
   * X-Forwarded-For, which the proxy must append to, or X-Real-IP, for a
   * proxy that sets only that. Never both: a client must not be able to
   * change the answer by adding a header.
   */
  CLIENT_IP_HEADER: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(['x-forwarded-for', 'x-real-ip']))
    .default('x-forwarded-for'),
  /**
   * Declared request-body bytes in flight, for the whole process and for one
   * client address. Read directly by `src/lib/net/body-admission.ts`, which
   * runs at the HTTP server, before this loader.
   */
  BODY_IN_FLIGHT_MAX_BYTES: z.coerce.number().int().positive().default(268435456),
  BODY_IN_FLIGHT_PER_ADDRESS_BYTES: z.coerce.number().int().positive().default(104857600),
  /**
   * The overall time limit of a builder Save/Send, never less than a
   * preview's (PDF_WORKER_QUEUE_MS + PDF_JOB_TIMEOUT_UPLOAD_MS). Read directly
   * by `src/lib/envelopes/document-work.ts`; body admission holds a body at
   * most this plus 20 s.
   */
  BUILDER_SAVE_TIMEOUT_MS: z.coerce.number().int().positive().default(100000),

  RL_LOGIN_PER_MIN: z.coerce.number().int().positive().default(10),
  /**
   * Login attempts per minute against one email address, whatever the source
   * address. The per-IP limit alone does not bound guesses from many IPs.
   * At most half of it counts one client's requests (`login_account_client`;
   * the rest are refused once it is spent, but do not spend it), so no one
   * client can spend it all; a browser the owner has signed in from is not
   * counted on it.
   */
  RL_LOGIN_ACCOUNT_PER_MIN: z.coerce.number().int().positive().default(10),
  RL_REGISTER_PER_MIN: z.coerce.number().int().positive().default(5),
  RL_PASSWORD_RESET_PER_MIN: z.coerce.number().int().positive().default(3),
  /**
   * Account mail one address receives per hour, whoever asks and from
   * wherever: password-reset links (per user) and registration mail
   * (verification links and existing-account notices, per address). The
   * per-IP limits above bound one requester; this bounds what any number of
   * requesters can send one mailbox.
   */
  RL_ACCOUNT_MAIL_PER_HOUR: z.coerce.number().int().positive().default(3),
  /**
   * How many leading bits of an IPv6 address name one client for the per-IP
   * limits and the per-address upload share (32 to 64). Read directly by
   * `src/lib/util.ts`.
   */
  CLIENT_IPV6_PREFIX: z.coerce.number().int().min(32).max(64).default(64),
  /**
   * Password hashes and verifies (Argon2id, 64 MiB each) running at once in
   * the process; more wait their turn, within the bounds `src/lib/auth/argon.ts`
   * sets (which reads this directly).
   */
  ARGON2_CONCURRENCY: z.coerce.number().int().positive().default(2),
  RL_SIGNING_TOKEN_PER_MIN: z.coerce.number().int().positive().default(30),
  RL_SHARE_VIEW_PER_MIN: z.coerce.number().int().positive().default(20),
  /**
   * Stored PDFs served per minute to one signing recipient, signed-in user or
   * share link (API tokens have their own limit). A signing page fetches each
   * document of its envelope once per load, at most PDF_MAX_ENVELOPE_ITEMS
   * (25), so the default leaves room for several reloads of a full envelope.
   */
  RL_DOCUMENT_READ_PER_MIN: z.coerce.number().int().positive().default(120),

  /**
   * Minutes during which repeat views of the same share link update the view
   * counter WITHOUT appending another audit-chain event. The chain is
   * append-only and Ed25519-signed per event, and the share page is
   * unauthenticated, so one event per window keeps the trail readable and
   * bounds the cost of a refresh loop.
   */
  SHARE_VIEW_AUDIT_WINDOW_MINUTES: z.coerce.number().int().positive().default(60),

  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  UPLOADS_DIR: z.string().default('/data/uploads'),
  SEALED_DIR: z.string().default('/data/sealed'),
  ATTACHMENTS_DIR: z.string().default('/data/attachments'),
  /**
   * What one organisation may hold on the data volume, in bytes: its files
   * plus what the sealed files of its sent envelopes will take
   * (src/lib/storage-quota.ts). 20 GiB by default; STORAGE_ORG_QUOTAS sets it
   * apart for named organisations (`<slug or id>=<bytes>`, comma-separated;
   * 0 stores nothing more). STORAGE_FREE_RESERVE_BYTES is kept free on the
   * volume: uploads, attachments and sends leave it, and the room the seals
   * to come will take; seals leave half of it, for the database.
   */
  STORAGE_ORG_QUOTA_BYTES: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(20 * 1024 * 1024 * 1024),
  STORAGE_ORG_QUOTAS: z
    .string()
    .default('')
    .superRefine((raw, ctx) => {
      const problem = orgQuotasProblem(raw);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
  STORAGE_FREE_RESERVE_BYTES: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(2 * 1024 * 1024 * 1024),
  KEYS_DIR: z.string().default('/data/keys'),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(26214400),
  /**
   * Ceilings on bytes inflated from a PDF's compressed streams: per stream, and
   * across one parse/seal step. MAX_UPLOAD_BYTES bounds only the encoded size,
   * and nested FlateDecode amplifies it a millionfold. Read directly by
   * `src/lib/pdf/decode-limits.ts` (also used by scripts/verify.ts).
   */
  PDF_MAX_DECODED_STREAM_BYTES: z.coerce.number().int().positive().default(67108864),
  PDF_MAX_DECODED_TOTAL_BYTES: z.coerce.number().int().positive().default(268435456),
  /**
   * Ceilings on what sealing copies out of one source document: pages, and
   * the objects and stream bytes reachable from them (shared ones counted
   * once, as the single-pass copy does; page content once more per page).
   * Checked at upload and again at seal. Read directly by
   * `src/lib/pdf/seal-limits.ts`.
   */
  PDF_MAX_PAGES: z.coerce.number().int().positive().default(2000),
  PDF_MAX_SEAL_OBJECTS: z.coerce.number().int().positive().default(1000000),
  PDF_MAX_SEAL_BYTES: z.coerce.number().int().positive().default(134217728),
  /**
   * Envelope-wide ceilings: documents per envelope, and the pages, objects
   * and stream bytes above summed over its documents (one seal holds them
   * all at once). Checked when a document is added, at send and at seal.
   * Read directly by `src/lib/pdf/seal-limits.ts`.
   */
  PDF_MAX_ENVELOPE_ITEMS: z.coerce.number().int().positive().default(25),
  PDF_MAX_ENVELOPE_PAGES: z.coerce.number().int().positive().default(4000),
  PDF_MAX_ENVELOPE_SEAL_OBJECTS: z.coerce.number().int().positive().default(2000000),
  PDF_MAX_ENVELOPE_SEAL_BYTES: z.coerce.number().int().positive().default(268435456),
  /**
   * Ceilings on the AcroForm work of flattening a PDF form, which runs once,
   * when the upload (or a legacy row) is canonicalized in the PDF worker; a
   * form over a cap is refused there. Sealing copies the canonical pages and
   * does not flatten. Read directly by `src/lib/pdf/seal-limits.ts`.
   */
  PDF_MAX_FORM_FIELDS: z.coerce.number().int().positive().default(2000),
  PDF_MAX_FORM_WIDGETS: z.coerce.number().int().positive().default(2000),
  PDF_MAX_FORM_DEPTH: z.coerce.number().int().positive().default(32),
  PDF_MAX_ANNOTATIONS: z.coerce.number().int().positive().default(20000),
  /** Per-attachment cap for recipient-uploaded files (default 10 MB). */
  MAX_ATTACHMENT_BYTES: z.coerce.number().int().positive().default(10485760),
  /**
   * Uploads one recipient may make to one ATTACHMENT field, the first and
   * every replacement together (default 10). Read directly by
   * `getAttachmentUploadCap` in `src/lib/storage.ts`.
   */
  ATTACHMENT_MAX_UPLOADS_PER_FIELD: z.coerce.number().int().positive().default(10),
  /**
   * Per-signature cap on the decoded PNG a recipient may adopt (default 2 MB).
   * The value is persisted as base64 text and re-embedded on every seal, so an
   * uncapped image inflates both the row and the sealed PDF.
   */
  MAX_SIGNATURE_IMAGE_BYTES: z.coerce.number().int().positive().default(2097152),
  /**
   * Ceilings on the dimensions an embedded image may declare in its PNG IHDR
   * or JPEG SOF header (signature, initials, DRAWING, STAMP). pdf-lib's decode
   * cost follows the declared size, so the encoded-byte cap alone does not
   * bound memory. Read directly by `src/lib/signing/signature-image.ts`.
   */
  MAX_IMAGE_DIMENSION: z.coerce.number().int().positive().default(4096),
  MAX_IMAGE_PIXELS: z.coerce.number().int().positive().default(8388608),
  /**
   * Pixels (width x height) summed over the distinct images one seal decodes,
   * and the field caps. Read directly by `src/lib/signing/signature-image.ts`
   * and `src/lib/envelopes/field-caps.ts`.
   */
  SEAL_MAX_IMAGE_PIXELS: z.coerce.number().int().positive().default(112000000),
  /**
   * Stored (base64) bytes summed over every image one envelope holds for its
   * seal, duplicates included. Read directly by
   * `src/lib/signing/signature-image.ts`.
   */
  SEAL_MAX_IMAGE_BYTES: z.coerce.number().int().positive().default(33554432),
  /**
   * Stored (base64) STAMP image bytes one organisation may write in all,
   * every copy counted (builder Save, clone, save as template, template use
   * from the dashboard, API, public form and bulk send). Default 1 GiB.
   * Read by `src/lib/envelopes/stamp-budget.ts`.
   */
  ORG_STAMP_IMAGE_MAX_BYTES: z.coerce.number().int().positive().default(1073741824),
  /**
   * Templates one organisation may hold, deleted ones included (their rows
   * are kept). Read by `src/lib/templates/service.ts`.
   */
  ORG_MAX_TEMPLATES: z.coerce.number().int().positive().default(500),
  ENVELOPE_MAX_FIELDS: z.coerce.number().int().positive().default(2000),
  /**
   * The seal ceiling on an envelope's audit chain, in events and in measured
   * bytes, read from here by `src/lib/audit/chain-budget.ts`. The ceiling
   * can be raised (to seal an oversize chain without collecting its
   * signatures again), never lowered: a value below the default is refused
   * at boot rather than ignored, as is one that is not a whole number.
   */
  AUDIT_CHAIN_SEAL_MAX_EVENTS: z.coerce.number().int().min(10000, 'the seal ceiling can be raised, not lowered: at least 10000').default(10000),
  AUDIT_CHAIN_SEAL_MAX_BYTES: z.coerce.number().int().min(33554432, 'the seal ceiling can be raised, not lowered: at least 33554432').default(33554432),
  ENVELOPE_MAX_FIELDS_PER_PAGE: z.coerce.number().int().positive().default(200),
  /** One recipient's fields with a validation pattern. Read directly by `src/lib/envelopes/field-caps.ts`. */
  ENVELOPE_MAX_PATTERN_FIELDS_PER_RECIPIENT: z.coerce.number().int().positive().default(200),
  /**
   * The PDF worker (src/lib/pdf-worker/runner.ts): each PDF job runs in a
   * fresh child process with this V8 heap cap and wall-clock limit; at most
   * PDF_WORKER_CONCURRENCY run at once, and a job waits at most
   * PDF_WORKER_QUEUE_MS for a slot before it is refused as busy. With two or
   * more, a waiting seal and a waiting upload are each sure of one slot, and
   * slots are shared out by organisation when more than one waits (see the
   * runner). Read directly by the runner on every job.
   */
  PDF_WORKER_HEAP_MB: z.coerce.number().int().positive().default(512),
  PDF_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  PDF_WORKER_QUEUE_MS: z.coerce.number().int().positive().default(30000),
  PDF_JOB_TIMEOUT_UPLOAD_MS: z.coerce.number().int().positive().default(30000),
  PDF_JOB_TIMEOUT_SEAL_MS: z.coerce.number().int().positive().default(60000),
  /**
   * The cap on PDFium's WebAssembly memory in the flatten worker, in MiB
   * (src/lib/flatten/canonicalize-job.ts; read there, in the child, on every
   * job; outside 64 to 2048 the default is used). An upload PDFium cannot
   * draw within it is refused as too complex.
   */
  PDF_FLATTEN_WASM_MB: z.coerce.number().int().positive().default(512),
  /**
   * Serving stored PDFs (src/lib/documents/read-gate.ts): at most
   * DOCUMENT_READ_CONCURRENCY responses stream a stored file at once, and a
   * request waits at most DOCUMENT_READ_QUEUE_MS for its turn before it is
   * answered 503. Read directly by the gate on every request.
   */
  DOCUMENT_READ_CONCURRENCY: z.coerce.number().int().positive().default(32),
  DOCUMENT_READ_QUEUE_MS: z.coerce.number().int().positive().default(15000),
});

export type Env = z.infer<typeof Schema>;

let cached: Env | null = null;

/** Every setting getEnv() knows, for tests that walk them. */
export const ENV_NAMES: readonly string[] = Object.keys(Schema.shape);

export interface EnvironmentReport {
  /** Settings the schema refuses: "NAME: reason". */
  settings: string[];
  /** Secrets that are missing or refused, each a sentence with its remedy. */
  secrets: string[];
  /** The environment as the app would use it; null when anything above is not empty. */
  env: Env | null;
}

/**
 * Everything that would keep the environment from loading, without throwing.
 *
 * `secretsToCome`: do not count a secret that is empty and has no stored
 * value yet. That is the state of a container before the start that
 * generates it (and of a release that kept generated secrets in memory), so
 * a check made ahead of that start (`boot-secrets.cjs --check`) must not
 * call it a fault. `getEnv()` never sets it: the app needs the value.
 */
export function inspectEnvironment(
  source: Record<string, string | undefined> = process.env,
  options: { secretsToCome?: boolean } = {},
): EnvironmentReport {
  const input: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== '') input[name] = value;
  }
  const secrets: string[] = [];
  for (const spec of SECRET_SPECS) {
    const secret = effectiveSecret(spec, source);
    const problem = describeProblem(secret);
    const toCome = options.secretsToCome && secret.source === 'missing' && !secret.problem;
    // The bootstrap token is needed only while /setup is pending, which is
    // not known here. An unusable one reads as '' (never as its value), and
    // the two places that use it refuse: the entrypoint's bootstrap step and
    // setupAction. An instance whose setup is complete starts regardless.
    if (problem && !toCome && spec.name !== 'BOOTSTRAP_TOKEN') secrets.push(problem);
    // '' also keeps zod from adding its own "Required" beside the line above.
    input[spec.name] = problem ? '' : (secret.value ?? '');
  }
  const parsed = Schema.safeParse(input);
  const settings = parsed.success ? [] : parsed.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`);
  return { settings, secrets, env: parsed.success && secrets.length === 0 ? parsed.data : null };
}

export function getEnv(): Env {
  if (cached) return cached;
  const report = inspectEnvironment();
  if (!report.env) {
    const issues = [...report.settings, ...report.secrets].map((line) => `  - ${line}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cached = report.env;
  return cached;
}

/** The public origin (no path), used for CSRF origin checks. */
export function getPublicOrigin(): string {
  const url = new URL(getEnv().PUBLIC_URL);
  return `${url.protocol}//${url.host}`;
}

/** The public basePath portion (e.g. "/DocuRidge"). */
export function getBasePath(): string {
  const url = new URL(getEnv().PUBLIC_URL);
  return url.pathname.replace(/\/$/, '');
}
