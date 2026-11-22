/**
 * How large a request body may be, by where it is sent, from its declared
 * Content-Length. Applied at the HTTP server before anything reads the body
 * (body-admission.ts), and again in the middleware.
 *
 * Next copies every body that reaches the middleware, up to
 * `middlewareClientMaxBodySize` (next.config.js), which has to be as large
 * as the largest upload or uploads are cut short. Left at that, a POST of
 * 50 MB to any path at all, signed in or not, read by nothing, was held in
 * memory whole. So the large limit applies only where large bodies are
 * expected, each with its own figure, and everything else gets a small one:
 *
 *   /dashboard/envelopes/new   the builder's document preview and Save/Send:
 *                              the server actions' own limit (50 MiB), and
 *                              only with a session cookie
 *   /sign/<token>              a signing submission (its images are held to
 *                              SEAL_MAX_IMAGE_BYTES, 32 MiB of base64) and
 *                              an attachment upload (MAX_ATTACHMENT_BYTES,
 *                              10 MiB): the larger, with room for the form.
 *                              Only where <token> has the shape of a signing
 *                              token and nothing follows it
 *   /dashboard/bulk-send       the recipients CSV (1 MiB) and its form
 *   /api/ai/field-suggestions  one rendered page (6 MiB), with a session cookie
 *   everything else            DEFAULT_BODY_LIMIT: forms, JSON, the REST
 *                              API's create call, avatars and logos
 *                              (200 KB), a saved signature
 *
 * Neither condition is proof of anything: a session cookie's presence is
 * all the middleware can know (it cannot verify one: no database here), and
 * a token's shape can be copied. They keep stray and careless requests at
 * the small limit. What bounds the bodies of someone who forges both is the
 * count of body bytes in flight, for the process and per client address
 * (body-admission.ts), and in front of that the proxy's per-address
 * connection and request limits (deploy/nginx/docuridge.conf).
 *
 * Edge-safe: no Node imports. `pathname` is the path without the base path
 * (`req.nextUrl.pathname`).
 */

const MiB = 1024 * 1024;

/** The limit for a path nothing large is sent to. */
export const DEFAULT_BODY_LIMIT = MiB;
/** The server actions' own limit (next.config.js `serverActions.bodySizeLimit`). */
export const BUILDER_BODY_LIMIT = 50 * MiB;
/** Room for a multipart form's own fields and framing around its payload. */
const FORM_OVERHEAD = 4 * MiB;
export const BULK_SEND_BODY_LIMIT = 2 * MiB;
export const FIELD_SUGGESTIONS_BODY_LIMIT = 6 * MiB + 64 * 1024;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = typeof process === 'undefined' ? undefined : process.env?.[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The signing page's limit: what its largest legitimate body can be under the configured budgets. */
export function signingBodyLimit(): number {
  const images = positiveIntFromEnv('SEAL_MAX_IMAGE_BYTES', 32 * MiB);
  const attachment = positiveIntFromEnv('MAX_ATTACHMENT_BYTES', 10 * MiB);
  return Math.min(BUILDER_BODY_LIMIT, Math.max(images, attachment) + FORM_OVERHEAD);
}

/**
 * The shape of a signing token (signing/token.ts): a compact JWS, which is
 * a header (base64url of a JSON object, so it begins `eyJ`), a payload, and
 * an HS256 signature (32 bytes: 43 characters). Shape only: it is verified
 * where the page and its actions load the session.
 */
const SIGNING_TOKEN_SHAPE = /^eyJ[A-Za-z0-9_-]{10,200}\.[A-Za-z0-9_-]{40,1024}\.[A-Za-z0-9_-]{43}$/;

/** Whether `pathname` is the signing page of something shaped like a token: `/sign/<token>`, nothing after. */
export function isSigningPagePath(pathname: string): boolean {
  return pathname.startsWith('/sign/') && SIGNING_TOKEN_SHAPE.test(pathname.slice('/sign/'.length));
}

/** The builder's path: its document preview and Save/Send post here. */
export const BUILDER_PATH = '/dashboard/envelopes/new';

/** The most bytes a request to `pathname` may carry. */
export function bodyLimitFor(pathname: string, hasSessionCookie: boolean): number {
  if (isSigningPagePath(pathname)) return signingBodyLimit();
  if (hasSessionCookie) {
    if (pathname === BUILDER_PATH) return BUILDER_BODY_LIMIT;
    if (pathname === '/dashboard/bulk-send' || pathname.startsWith('/dashboard/bulk-send/')) return BULK_SEND_BODY_LIMIT;
    if (pathname === '/api/ai/field-suggestions') return FIELD_SUGGESTIONS_BODY_LIMIT;
  }
  return DEFAULT_BODY_LIMIT;
}

export type BodyRefusal = { status: 400 | 411 | 413; message: string };

/**
 * Whether a request's declared body is within its path's limit: null, or the
 * refusal to answer with before anything reads the body.
 *   413  Content-Length over the limit
 *   400  a Content-Length that is not a whole number
 *   411  a body with no Content-Length (chunked): its size cannot be held to
 *        anything before it is read. Browsers and the proxy always send one.
 */
export function bodyRefusal(request: {
  method: string;
  pathname: string;
  contentLength: string | null;
  transferEncoding: string | null;
  hasSessionCookie: boolean;
}): BodyRefusal | null {
  const { contentLength, transferEncoding } = request;
  if (contentLength === null) {
    return transferEncoding ? { status: 411, message: 'Length Required' } : null;
  }
  if (!/^\d{1,15}$/.test(contentLength.trim())) return { status: 400, message: 'Bad Content-Length' };
  const declared = Number(contentLength.trim());
  if (declared === 0) return null;
  return declared > bodyLimitFor(request.pathname, request.hasSessionCookie)
    ? { status: 413, message: 'Request body too large' }
    : null;
}
