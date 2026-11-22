import { NextRequest, NextResponse } from 'next/server';
import { bodyRefusal } from '@/lib/net/body-limits';

/**
 * Edge middleware. Three responsibilities:
 *
 *   1. Request ID propagation — every response carries an x-request-id so
 *      logs can be correlated.
 *
 *   2. Origin allowlist for state-changing requests.
 *
 *   3. A limit on the request body by path, from its declared length
 *      (src/lib/net/body-limits.ts). This is the second of two places the
 *      rule is applied, and not the one that saves memory: Next copies a
 *      body as it arrives, up to 50 MB so that uploads arrive whole, and
 *      waits for its end before it uses this code's answer, so a refusal
 *      from here comes after the body was held. The rule is applied first
 *      at the HTTP server, unread (src/lib/net/body-admission.ts, which also
 *      bounds all bodies in flight together); here it stops the request
 *      going any further should that not be installed (`next dev`, tests).
 *      Every path stays in the matcher, upload paths included: a path left
 *      out would skip this check and the Origin check.
 *
 * Server Actions in Next.js 15 already validate Origin against
 * `experimental.serverActions.allowedOrigins` in next.config.js — that is
 * the canonical CSRF defense for App Router POSTs. This middleware is a
 * defense-in-depth check that rejects clearly-bogus origins (e.g. an
 * Origin from a third party). Empty/null Origin (same-origin form
 * navigation) is allowed since Next will validate the action ref.
 */

/** The session cookie's name (src/lib/auth/session.ts, which the edge runtime cannot import). */
const SESSION_COOKIE = 'docuridge_session';

function originIsAllowed(origin: string): boolean {
  // Trust the public URL origin.
  const publicUrl = process.env.PUBLIC_URL;
  if (publicUrl) {
    try {
      if (new URL(publicUrl).origin === origin) return true;
    } catch {
      // ignore malformed PUBLIC_URL
    }
  }
  // Additional trusted origins for alternate front doors that reach the same
  // app (e.g. a Tailscale `tailscale serve` hostname, which forwards its own
  // Host/Origin and therefore never matches PUBLIC_URL). Comma-separated
  // absolute origins — scheme + host + optional port, no path.
  // PUBLIC_URL stays canonical: emailed links are still built from it.
  for (const extra of (process.env.TRUSTED_ORIGINS ?? '').split(',')) {
    const trimmed = extra.trim();
    // Guard against an empty/whitespace-only entry matching a null origin.
    if (trimmed && trimmed === origin) return true;
  }
  // Loopback always permitted (local dev, Playwright).
  try {
    const u = new URL(origin);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '0.0.0.0') {
      return true;
    }
    // Internal docker network (in-network tests).
    if (u.hostname === 'docuridge_app') return true;
  } catch {
    // not a parseable origin → fall through
  }
  return false;
}

export function middleware(req: NextRequest) {
  const reqId = req.headers.get('x-request-id') || crypto.randomUUID();

  // Before anything else, and for every path and method: a body larger than
  // its path takes is refused unread.
  const refused = bodyRefusal({
    method: req.method,
    pathname: req.nextUrl.pathname,
    contentLength: req.headers.get('content-length'),
    transferEncoding: req.headers.get('transfer-encoding'),
    hasSessionCookie: req.cookies.has(SESSION_COOKIE),
  });
  if (refused) {
    return new NextResponse(refused.message, {
      status: refused.status,
      headers: { 'x-request-id': reqId, connection: 'close' },
    });
  }

  // REST API v1 routes authenticate via bearer token (no cookies), so the
  // Origin allowlist below — a CSRF defense for cookie-based server actions —
  // does not apply. Server-to-server clients may send any Origin (or none).
  // Request-ID propagation still applies.
  if (req.nextUrl.pathname.startsWith('/api/v1/')) {
    const res = NextResponse.next({
      request: { headers: new Headers(req.headers) },
    });
    res.headers.set('x-request-id', reqId);
    return res;
  }

  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);

  if (isMutation) {
    const origin = req.headers.get('origin');
    if (origin && !originIsAllowed(origin)) {
      return new NextResponse('Bad Origin', { status: 403 });
    }
  }

  const res = NextResponse.next({
    request: { headers: new Headers(req.headers) },
  });
  res.headers.set('x-request-id', reqId);
  return res;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
