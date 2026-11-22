/**
 * What the server will hold of request bodies, decided at the HTTP server,
 * before Next reads a byte: each body's limit by its path, and a bound on
 * all bodies in flight together, whoever sent them.
 *
 * 1. The limit by path (body-limits.ts) is applied here, and the refusal
 *    (413, 411, 400) sent here, unread. The middleware applies the same
 *    rule, but its answer comes too late to save anything: for a request
 *    with a body, Next copies the body twice as it arrives (one copy for
 *    the middleware, one to hand on), up to `middlewareClientMaxBodySize`
 *    each, and waits for the body's end before it uses the middleware's
 *    answer. Seen on the built server: a 40 MiB POST to a path with a 1 MiB
 *    limit got its 413 only once all 40 MiB had been sent and held.
 *
 * 2. The limit by path grants the large limits on what can be seen without
 *    a database: a session cookie of any value is enough for the builder's
 *    50 MiB, and anything shaped like a signing token for the signing
 *    page's 36 MiB. That bounds one request; nothing bounded all of them
 *    together. So declared body bytes are counted while they are in flight,
 *    for the whole process and for each client address:
 *
 *   - a request whose Content-Length is over COUNTED_BODY_MIN is admitted
 *     only if the bytes in flight, with it, stay within the total
 *     (BODY_IN_FLIGHT_MAX_BYTES) and its address's share
 *     (BODY_IN_FLIGHT_PER_ADDRESS_BYTES); otherwise it is answered 503 with
 *     Retry-After, unread;
 *   - the bytes are given back when the response is finished or the
 *     connection is gone, whichever comes first.
 *
 * Where this runs. Not in the middleware: its module state does persist in
 * the standalone server (one process, one sandbox per middleware), but the
 * middleware is never told that a response finished (the request's signal
 * aborts only when the client goes away first), so it could count bytes in
 * and never out. It runs at the HTTP server itself, where both ends of a
 * request are seen: `installBodyAdmission` wraps `http.Server.prototype.emit`
 * for the `request` event, from the instrumentation hook
 * (src/instrumentation.ts), which Next runs once in the server process
 * before it serves anything. The standalone server is one process with one
 * HTTP server and no render workers, so the count is the process's.
 *
 * What is not counted: a body with no Content-Length (refused, 411), and
 * bodies of at most COUNTED_BODY_MIN, which are bounded by the number of
 * connections instead.
 *
 * A reservation is for the declared length from the moment the headers
 * arrive, so a client that declares much and sends slowly holds its
 * reservation until Node's request timeout (5 minutes) ends it. Behind the
 * documented proxy that cannot happen: nginx reads a body whole before it
 * passes the request on, and limits connections per address on the upload
 * paths (deploy/nginx/docuridge.conf).
 *
 * Node-side only.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { BUILDER_BODY_LIMIT, bodyRefusal } from './body-limits';
import { getClientIp } from '../util';

const MiB = 1024 * 1024;

/** A body of at most this much is not counted: a form, a JSON call. */
export const COUNTED_BODY_MIN = 64 * 1024;
/** Default for all counted bodies in flight: five uploads of the largest size at once. */
export const DEFAULT_BODY_IN_FLIGHT_MAX_BYTES = 256 * MiB;
/** Default for one client address: two uploads of the largest size at once (a preview and a Save/Send). */
export const DEFAULT_BODY_IN_FLIGHT_PER_ADDRESS_BYTES = 100 * MiB;
/** What a refused client is told to wait: uploads in flight finish in seconds. */
export const BODY_BUSY_RETRY_AFTER_SECONDS = 5;

/** The session cookie's name (src/lib/auth/session.ts), as the middleware reads it. */
const SESSION_COOKIE = 'docuridge_session';

function positiveIntFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The two bounds. Neither can be set below the largest single body a path takes, or uploads could never be admitted. */
export function bodyInFlightLimits(): { total: number; perAddress: number } {
  const total = Math.max(BUILDER_BODY_LIMIT, positiveIntFromEnv('BODY_IN_FLIGHT_MAX_BYTES', DEFAULT_BODY_IN_FLIGHT_MAX_BYTES));
  const perAddress = Math.max(
    BUILDER_BODY_LIMIT,
    positiveIntFromEnv('BODY_IN_FLIGHT_PER_ADDRESS_BYTES', DEFAULT_BODY_IN_FLIGHT_PER_ADDRESS_BYTES),
  );
  return { total, perAddress: Math.min(total, perAddress) };
}

// One count for the process, whatever module instances exist.
const STATE = Symbol.for('docuridge.bodiesInFlight');
const state: { total: number; byAddress: Map<string, number> } = ((globalThis as Record<symbol, unknown>)[STATE] ??= {
  total: 0,
  byAddress: new Map<string, number>(),
}) as typeof state;

/** Declared body bytes in flight: in all, and for one address. */
export function bodyBytesInFlight(address?: string): number {
  return address === undefined ? state.total : (state.byAddress.get(address) ?? 0);
}

/** Forget every reservation (tests). */
export function resetBodiesInFlight(): void {
  state.total = 0;
  state.byAddress.clear();
}

/**
 * Reserve `bytes` for `address`, or refuse. The release may be called any
 * number of times; it gives the bytes back once.
 */
export function admitBody(address: string, bytes: number): { ok: true; release: () => void } | { ok: false } {
  const limits = bodyInFlightLimits();
  const held = state.byAddress.get(address) ?? 0;
  if (state.total + bytes > limits.total || held + bytes > limits.perAddress) return { ok: false };
  state.total += bytes;
  state.byAddress.set(address, held + bytes);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      state.total -= bytes;
      const left = (state.byAddress.get(address) ?? 0) - bytes;
      if (left > 0) state.byAddress.set(address, left);
      else state.byAddress.delete(address);
    },
  };
}

/** The app's base path, which Next compiles in; none under unit tests. */
const BASE_PATH = process.env.__NEXT_ROUTER_BASEPATH ?? '';

const header = (value: string | string[] | undefined): string | null =>
  value === undefined ? null : Array.isArray(value) ? value.join(', ') : value;

/** The request's path as the middleware sees it: without the base path or the query. */
function pathnameOf(url: string | undefined): string {
  const path = (url ?? '/').split('?')[0]!;
  if (BASE_PATH && (path === BASE_PATH || path.startsWith(`${BASE_PATH}/`))) return path.slice(BASE_PATH.length) || '/';
  return path;
}

/** Answer a request here, without reading its body: the connection cannot be used again. */
function refuse(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): false {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close', ...headers });
  res.end(message);
  return false;
}

/**
 * Decide one incoming request, before anything else sees it. True: go on
 * (its body, if counted, is reserved until the response is done). False: it
 * has been answered here (413, 411 or 400 by its path's limit; 503 when
 * there is no room) and must not be handled.
 */
export function admitRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const contentLength = header(req.headers['content-length']);
  const transferEncoding = header(req.headers['transfer-encoding']);
  if (contentLength === null && transferEncoding === null) return true;
  // A body its path will not take is refused here, unread, by the rule the
  // middleware has: it is never held, and cannot use up the room of bodies
  // that will be.
  const cookies = header(req.headers.cookie) ?? '';
  const refusedByPath = bodyRefusal({
    method: req.method ?? 'GET',
    pathname: pathnameOf(req.url),
    contentLength,
    transferEncoding,
    hasSessionCookie: cookies.split(';').some((part) => part.trim().startsWith(`${SESSION_COOKIE}=`)),
  });
  if (refusedByPath) return refuse(res, refusedByPath.status, refusedByPath.message);
  const declared = Number((contentLength ?? '0').trim());
  if (!(declared > COUNTED_BODY_MIN)) return true;

  const forwarded = new Headers();
  for (const name of ['x-forwarded-for', 'x-real-ip'] as const) {
    const value = header(req.headers[name]);
    if (value !== null) forwarded.set(name, value);
  }
  const admitted = admitBody(getClientIp(forwarded), declared);
  if (!admitted.ok) {
    return refuse(res, 503, 'The server is receiving as many uploads as it can hold. Try again shortly.', {
      'retry-after': String(BODY_BUSY_RETRY_AFTER_SECONDS),
    });
  }
  // 'close' comes after a finished response and after a connection that went away.
  res.once('close', admitted.release);
  return true;
}

const INSTALLED = Symbol.for('docuridge.bodyAdmissionInstalled');

/**
 * Put `admitRequest` in front of every HTTP server of this process: Next
 * creates its server itself and offers no place before its own handling, so
 * the `request` event is intercepted where it is emitted. Idempotent.
 */
export function installBodyAdmission(http: { Server: { prototype: { emit: (...args: never[]) => boolean } } }): void {
  const prototype = http.Server.prototype as unknown as Record<symbol, unknown> & {
    emit: (this: unknown, event: string | symbol, ...args: unknown[]) => boolean;
  };
  if (prototype[INSTALLED]) return;
  prototype[INSTALLED] = true;
  const emit = prototype.emit;
  prototype.emit = function (this: unknown, event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'request') {
      const [req, res] = args as [IncomingMessage, ServerResponse];
      // Answered here: the event counts as handled.
      if (!admitRequest(req, res)) return true;
    }
    return emit.call(this, event, ...args);
  };
}
