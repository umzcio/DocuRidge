/**
 * How large a request body may be, by where it is sent. Checked in the
 * middleware against the declared Content-Length, before anything reads the
 * body.
 *
 * Next keeps a copy of every body that passes the middleware, up to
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
 *                              10 MiB): the larger, with room for the form
 *   /dashboard/bulk-send       the recipients CSV (1 MiB) and its form
 *   /api/ai/field-suggestions  one rendered page (6 MiB), with a session cookie
 *   everything else            DEFAULT_BODY_LIMIT: forms, JSON, the REST
 *                              API's create call, avatars and logos
 *                              (200 KB), a saved signature
 *
 * A session cookie's presence is all the middleware can know (it is not
 * verified here); it keeps a signed-out sender's paths at the small limit.
 * The signing page takes no session, so its limit applies to anyone: the
 * proxy's per-address connection and request limits are what stand in
 * front of that (deploy/nginx/docuridge.conf).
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

/** The most bytes a request to `pathname` may carry. */
export function bodyLimitFor(pathname: string, hasSessionCookie: boolean): number {
  if (pathname.startsWith('/sign/')) return signingBodyLimit();
  if (hasSessionCookie) {
    if (pathname === '/dashboard/envelopes/new') return BUILDER_BODY_LIMIT;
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
