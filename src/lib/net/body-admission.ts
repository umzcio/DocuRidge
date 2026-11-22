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
 *    for the whole process and for each client address (its block, as the
 *    per-IP rate limits count it: an IPv6 address by its /64, since one host
 *    can send from any address of its /64; util.ts `clientAddressBlock`):
 *
 *   - a request whose Content-Length is over COUNTED_BODY_MIN is admitted
 *     once the bytes in flight, with it, fit the total
 *     (BODY_IN_FLIGHT_MAX_BYTES) and its address's share
 *     (BODY_IN_FLIGHT_PER_ADDRESS_BYTES);
 *   - one that would take its address past its share, counting what the
 *     address already has waiting, is answered 503 with Retry-After at
 *     once, unread;
 *   - one that does not fit the total waits, unread, for room: its body
 *     stays with the client or the proxy (Node stops reading the connection
 *     once a few kilobytes are buffered), so a waiting request holds almost
 *     nothing. After `waitMs` it is answered 503;
 *   - the bytes are given back when the response is finished or the
 *     connection is gone, whichever comes first, and at the latest `holdMs`
 *     after they were granted: the request is then cut off (its connection
 *     closed) and its room goes to whoever waits.
 *
 * 3. Who gets room as it comes free (fair-gate.ts). Registration is open, so
 *    a handful of accounts on a few addresses could each keep a long builder
 *    request in flight (a Save/Send prepares its documents one after
 *    another), post the next as each ended, and leave every other tenant's
 *    upload and every signer's submission answered 503. So:
 *
 *   - room goes first to the waiting request whose address has held the
 *     least lately (bytes x time, what it holds now included, halving every
 *     BODY_USE_HALF_LIFE_MS), then to the one that asked first. An address
 *     that keeps the pool full ranks behind one that holds nothing, so a
 *     newcomer waits for ONE holding to end, never for the holders' next
 *     requests;
 *   - every holding ends within `holdMs`, which the app enforces whatever
 *     the proxy does: the longest builder request's own overall limit
 *     (envelopes/document-work.ts: a Save/Send, 100 s by default) plus
 *     BODY_HOLD_MARGIN_MS for its body to arrive and its response to leave,
 *     120 s by default. A request waits for room longer than that
 *     (`waitMs`, 130 s), so it is admitted within one holding's time however
 *     the pool is held;
 *   - one signing body's room (the signing page's limit, 36 MiB at the
 *     defaults) is kept for everything but the builder. Builder requests,
 *     the long ones, never take it, so a signer's submission never waits on
 *     them.
 *
 *    Keyed by client address, not by account: nothing here can verify a
 *    session (any cookie value gets the builder's limit), so a key taken from
 *    the cookie would be one a client mints at will. Each account already
 *    has one builder request at a time (document-work.ts).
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
 * A reservation is for the declared length from the moment it is granted,
 * so a client that declares much and sends slowly holds it until `holdMs`
 * ends it. Behind the documented proxy that cannot happen: nginx reads a
 * body whole before it passes the request on, and limits connections per
 * address on the upload paths (deploy/nginx/docuridge.conf).
 *
 * Node-side only.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { fairGate, newFairGateState, type FairGateHolding, type FairGateState } from '../fair-gate';
import { builderSaveTimeoutMs } from '../envelopes/document-work';
import { BUILDER_BODY_LIMIT, BUILDER_PATH, bodyRefusal, signingBodyLimit } from './body-limits';
import { clientAddressBlock, getClientIp, getClientIpv6Prefix } from '../util';

const MiB = 1024 * 1024;

/** A body of at most this much is not counted: a form, a JSON call. */
export const COUNTED_BODY_MIN = 64 * 1024;
/** Default for all counted bodies in flight: five uploads of the largest size at once. */
export const DEFAULT_BODY_IN_FLIGHT_MAX_BYTES = 256 * MiB;
/** Default for one client address: two uploads of the largest size at once (a preview and a Save/Send). */
export const DEFAULT_BODY_IN_FLIGHT_PER_ADDRESS_BYTES = 100 * MiB;
/** What a refused client is told to wait. */
export const BODY_BUSY_RETRY_AFTER_SECONDS = 5;
/** Beyond the longest builder request's own limit: time for its body to arrive and its response to leave. */
export const BODY_HOLD_MARGIN_MS = 20_000;
/** How much longer a request may wait for room than a holding may last, so that one always ends within the wait. */
export const BODY_WAIT_MARGIN_MS = 10_000;
/** Requests one address may have waiting for room; one more is answered 503 at once. */
export const BODY_MAX_WAITING_PER_ADDRESS = 16;
/** Requests waiting for room in all, a backstop on the connections held open here. */
export const BODY_MAX_WAITING = 512;
/** How fast what an address has held is forgotten: it halves in this long. */
export const BODY_USE_HALF_LIFE_MS = 5 * 60_000;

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

/** The builder's requests (preview, Save/Send), and everything else, which keeps a signing body's room. */
export type BodyKind = 'builder' | 'other';

/**
 * The room of `total` kept for requests that are not the builder's: one
 * signing body, less whatever would leave no room for a builder body (a
 * total configured down to the builder's limit keeps none).
 */
export function otherBodyReserve(total: number): number {
  return Math.max(0, Math.min(signingBodyLimit(), total - BUILDER_BODY_LIMIT));
}

interface BodyState {
  gate: FairGateState;
  /** Declared bytes granted, in all and per address. */
  total: number;
  byAddress: Map<string, number>;
  /** Declared bytes granted or waiting, per address: what its share is checked against. */
  claimed: Map<string, number>;
  times: { holdMs: number; waitMs: number } | null;
}

// One count for the process, whatever module instances exist.
const STATE = Symbol.for('docuridge.bodiesInFlight.v2');
const state: BodyState = ((globalThis as Record<symbol, unknown>)[STATE] ??= {
  gate: newFairGateState(),
  total: 0,
  byAddress: new Map<string, number>(),
  claimed: new Map<string, number>(),
  times: null,
} satisfies BodyState) as BodyState;

/** No room within the wait, or the address's waiting list is full. */
class BodyRoomBusyError extends Error {
  constructor() {
    super('No room for this request body');
    this.name = 'BodyRoomBusyError';
  }
}

const gate = fairGate<BodyKind>(state.gate, {
  capacity: () => bodyInFlightLimits().total,
  reserved: (total) => ({ other: otherBodyReserve(total) }),
  sharePerCaller: () => bodyInFlightLimits().perAddress,
  // Not lent (lendReserves unset): a builder holding can last `holdMs`, too
  // long for a signer to wait out.
  maxWaitingPerShare: BODY_MAX_WAITING_PER_ADDRESS,
  maxWaiting: BODY_MAX_WAITING,
  useHalfLifeMs: BODY_USE_HALF_LIFE_MS,
  useRemembered: 10_000,
  busy: () => new BodyRoomBusyError(),
});

/**
 * How long a granted body may be held (`holdMs`) and how long a request may
 * wait for room (`waitMs`), sized from the builder's overall limits.
 */
export function bodyAdmissionTimes(): { holdMs: number; waitMs: number } {
  if (state.times) return state.times;
  const holdMs = builderSaveTimeoutMs() + BODY_HOLD_MARGIN_MS;
  return { holdMs, waitMs: bodyQueueWaitMs(holdMs + BODY_WAIT_MARGIN_MS) };
}

/**
 * The wait for room, shortened by BODY_QUEUE_WAIT_MS when a proxy in front
 * gives up on an unread body sooner than the default wait (nginx's
 * proxy_send_timeout, 60 s by default): the app should answer 503 with its
 * own message before the proxy answers 504. Never longer than the default.
 */
export function bodyQueueWaitMs(defaultMs: number): number {
  const parsed = Number.parseInt(process.env.BODY_QUEUE_WAIT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, defaultMs) : defaultMs;
}

/** Use other times than bodyAdmissionTimes() would (tests); null goes back to them. */
export function setBodyAdmissionTimesForTests(times: { holdMs: number; waitMs: number } | null): void {
  state.times = times;
}

/** Declared body bytes in flight (granted): in all, and for one address. */
export function bodyBytesInFlight(address?: string): number {
  return address === undefined ? state.total : (state.byAddress.get(address) ?? 0);
}

/** Requests waiting for room right now (tests and diagnostics). */
export function bodiesWaiting(): number {
  return gate.inFlight().waiting;
}

/** Forget every reservation, waiting request and address's use (tests). */
export function resetBodiesInFlight(): void {
  state.total = 0;
  state.byAddress.clear();
  state.claimed.clear();
  state.gate.held.clear();
  state.gate.waiting.length = 0;
  state.gate.used.clear();
}

function addTo(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next > 0) map.set(key, next);
  else map.delete(key);
}

/**
 * Reserve `bytes` for `address`: at once when they fit, else once they do,
 * waiting up to `waitMs` (or until `signal` aborts). Refused at once when the
 * address's share has no room for them beside what it holds and has waiting.
 * The release may be called any number of times; it gives the bytes back
 * once.
 */
export async function admitBody(
  address: string,
  bytes: number,
  kind: BodyKind = 'other',
  signal?: AbortSignal,
): Promise<{ ok: true; release: () => void } | { ok: false }> {
  if ((state.claimed.get(address) ?? 0) + bytes > bodyInFlightLimits().perAddress) return { ok: false };
  addTo(state.claimed, address, bytes);
  let holding: FairGateHolding;
  try {
    holding = await gate.acquire({ key: address, cls: kind, units: bytes, queueMs: bodyAdmissionTimes().waitMs, signal });
  } catch {
    addTo(state.claimed, address, -bytes);
    return { ok: false };
  }
  state.total += bytes;
  addTo(state.byAddress, address, bytes);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      state.total -= bytes;
      addTo(state.byAddress, address, -bytes);
      addTo(state.claimed, address, -bytes);
      holding.release();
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
function refuse(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close', ...headers });
  res.end(message);
}

/**
 * Decide one incoming request, before anything else sees it: `handle` it (at
 * once, or once its body has room; a counted body is then reserved until the
 * response is done, at most `holdMs`), or answer it here (413, 411 or 400 by
 * its path's limit; 503 when there is no room for it) and never `handle` it.
 */
export function admitRequest(req: IncomingMessage, res: ServerResponse, handle: () => void): void {
  const contentLength = header(req.headers['content-length']);
  const transferEncoding = header(req.headers['transfer-encoding']);
  if (contentLength === null && transferEncoding === null) return handle();
  // A body its path will not take is refused here, unread, by the rule the
  // middleware has: it is never held, and cannot use up the room of bodies
  // that will be.
  const cookies = header(req.headers.cookie) ?? '';
  const pathname = pathnameOf(req.url);
  const hasSessionCookie = cookies.split(';').some((part) => part.trim().startsWith(`${SESSION_COOKIE}=`));
  const refusedByPath = bodyRefusal({ method: req.method ?? 'GET', pathname, contentLength, transferEncoding, hasSessionCookie });
  if (refusedByPath) return refuse(res, refusedByPath.status, refusedByPath.message);
  const declared = Number((contentLength ?? '0').trim());
  if (!(declared > COUNTED_BODY_MIN)) return handle();

  const forwarded = new Headers();
  for (const name of ['x-forwarded-for', 'x-real-ip'] as const) {
    const value = header(req.headers[name]);
    if (value !== null) forwarded.set(name, value);
  }
  const kind: BodyKind = hasSessionCookie && pathname === BUILDER_PATH ? 'builder' : 'other';
  // A client that goes away while its request waits withdraws it.
  const gone = new AbortController();
  const onGone = () => gone.abort();
  res.once('close', onGone);
  // Counted per client block (an IPv6 address by its /64), as the rate limits are.
  const address = clientAddressBlock(getClientIp(forwarded), getClientIpv6Prefix());
  void admitBody(address, declared, kind, gone.signal).then((admitted) => {
    res.off('close', onGone);
    if (!admitted.ok) {
      if (!gone.signal.aborted && !res.destroyed) {
        refuse(res, 503, 'The server is receiving as many uploads as it can hold. Try again shortly.', {
          'retry-after': String(BODY_BUSY_RETRY_AFTER_SECONDS),
        });
      }
      return;
    }
    if (gone.signal.aborted || res.destroyed) return admitted.release();
    // The longest this request may keep its room: then it is cut off, whatever
    // it is doing. The builder's own limits end its work before this.
    const cutOff = setTimeout(() => {
      admitted.release();
      res.destroy();
    }, bodyAdmissionTimes().holdMs);
    cutOff.unref?.();
    // 'close' comes after a finished response and after a connection that went away.
    res.once('close', () => {
      clearTimeout(cutOff);
      admitted.release();
    });
    try {
      handle();
    } catch {
      res.destroy();
    }
  });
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
      // Handled now, once its body has room, or never (answered here):
      // either way the event counts as handled.
      admitRequest(req, res, () => emit.call(this, event, ...args));
      return true;
    }
    return emit.call(this, event, ...args);
  };
}
