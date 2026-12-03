import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { fairGate, newFairGateState, type FairGateHolding, type FairGateState } from '../fair-gate';

/**
 * Argon2id parameters. Tuned for a baseline that completes in ~150ms on a
 * modern server CPU. Production deployments can tune via env later.
 *
 * memoryCost is in KiB. 64MB is OWASP's current minimum recommendation for
 * interactive logins.
 */
const OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
};

/**
 * At most this many hashes and verifies run at once in the process
 * (ARGON2_CONCURRENCY, read like TRUSTED_PROXY_HOPS: this module runs before
 * the env loader in some paths). Each holds 64 MiB and a libuv thread for
 * ~150 ms, and the per-IP limits that throttle login, registration and reset
 * bound one requester, not a crowd of addresses: without a ceiling, requests
 * from enough sources at once held memory without bound and took every libuv
 * thread (4 by default) from file reads and DNS.
 */
export const DEFAULT_ARGON2_CONCURRENCY = 2;

/**
 * The rest wait their turn, but not without bound. Until 2026-11 the wait
 * list had no length, no deadline and no order but first come, first
 * served: anyone who could post one form fast enough from enough addresses
 * (a reset link, registration) put every sign-in on the deployment behind
 * their backlog, and an abandoned request still ran when its turn came.
 * Now (fair-gate.ts):
 *   - a request waits at most ARGON2_QUEUE_MS, then is refused as busy
 *     (Argon2BusyError) and leaves the list; its work never runs;
 *   - at most ARGON2_MAX_WAITING wait in all, ARGON2_MAX_WAITING_PER_ENTRY
 *     of them from one form (sign-in, registration, reset, email
 *     verification, setup); one more is refused at once, except that a full
 *     list makes room for it at the expense of the form with the most
 *     waiting;
 *   - with ARGON2_CONCURRENCY 2 or more, one of the slots is kept for
 *     sign-in: the other forms use it only while no sign-in waits, so a
 *     sign-in waits for one hash or verify to finish, never for a backlog
 *     of other forms' work;
 *   - among the rest, room goes to the form that has used the least lately,
 *     and within a form to the client address (block) that has.
 * A turn is held for one hash or verify and nothing else: never across a
 * database write, a lock wait or anything else whose length depends on
 * someone else. Until 2026-12 sign-in and email verification reserved their
 * lockout attempt inside the turn, and that write waits on the account row:
 * two sign-ins for an account whose row was kept locked held both slots for
 * as long as the lock, and every other form was answered busy. So the bound
 * above (a sign-in waits for one hash or verify to finish) is one Argon2
 * computation, about 150 ms, whatever the database is doing; the only
 * longer holdings are the first dummy verifies in a process, which also wait
 * for the dummy hash to be made (once).
 *
 * A refusal is a busy answer ("try again in a moment"), never a wrong
 * password. The forms that count lockout attempts reserve one before they
 * ask for a turn (lockout.ts, where a wait for the row ends after a second
 * and is answered busy too) and give it back when the turn is refused, so a
 * refused sign-in costs the account nothing. What a flood of the sign-in
 * form itself from many addresses can do is make sign-ins wait up to
 * ARGON2_QUEUE_MS or be answered busy: nothing here tells one person from
 * many.
 */
export const ARGON2_QUEUE_MS = 5_000;
export const ARGON2_MAX_WAITING = 32;
export const ARGON2_MAX_WAITING_PER_ENTRY = 16;
/** How fast what a form or an address has used is forgotten: it halves in this long. */
const ARGON2_USE_HALF_LIFE_MS = 60_000;

/** The form a hash or verify is for: its share of the wait list, and its rank. */
export type Argon2Entry = 'login' | 'register' | 'reset' | 'verify_email' | 'setup' | 'internal';

/** Who is asking: the form, and the client address block it came from (`clientLimitKey`). */
export interface Argon2Caller {
  entry: Argon2Entry;
  client: string;
}

/** Work that names no form (tests, scripts): counted as one caller of its own. */
const UNNAMED: Argon2Caller = { entry: 'internal', client: 'internal' };

/** No turn within ARGON2_QUEUE_MS, or the wait list is full: answer busy, not as a wrong password. */
export class Argon2BusyError extends Error {
  constructor() {
    super('Too many password checks are waiting');
    this.name = 'Argon2BusyError';
  }
}

/** What a form says when its hash or verify is refused as busy. */
export const ARGON2_BUSY_MESSAGE = 'DocuRidge is busy. Try again in a moment.';

function argon2Concurrency(): number {
  const raw = Number(process.env.ARGON2_CONCURRENCY?.trim() || DEFAULT_ARGON2_CONCURRENCY);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_ARGON2_CONCURRENCY;
}

type Argon2Class = 'login' | 'other';

// Shared through globalThis: Next can hold several instances of this module, and the ceiling is process-wide.
const SLOTS = Symbol.for('docuridge.argon2.gate');
const gate = fairGate<Argon2Class>(((globalThis as Record<symbol, unknown>)[SLOTS] ??= newFairGateState()) as FairGateState, {
  capacity: argon2Concurrency,
  // One slot for sign-in, lent while no sign-in waits (a holding lasts ~150 ms).
  reserved: (capacity) => (capacity >= 2 ? { login: 1 } : {}),
  lendReserves: true,
  sharePerCaller: (capacity) => Math.max(1, Math.floor(capacity / 2)),
  maxWaitingPerShare: ARGON2_MAX_WAITING_PER_ENTRY,
  maxWaiting: ARGON2_MAX_WAITING,
  makeRoom: true,
  rankByShare: true,
  useHalfLifeMs: ARGON2_USE_HALF_LIFE_MS,
  useRemembered: 10_000,
  busy: () => new Argon2BusyError(),
});

function acquire(caller: Argon2Caller): Promise<FairGateHolding> {
  return gate.acquire({
    key: caller.client,
    share: caller.entry,
    cls: caller.entry === 'login' ? 'login' : 'other',
    units: 1,
    queueMs: ARGON2_QUEUE_MS,
  });
}

/** Hashes and verifies running and waiting right now (tests and diagnostics). */
export function argon2InFlight(): { running: number; waiting: number } {
  const { held, waiting } = gate.inFlight();
  return { running: held, waiting };
}

/** Forget what every form and address has used (tests). */
export function forgetArgon2Use(): void {
  gate.forgetUse();
}

/** Hold a turn for `work`, which must be one Argon2 computation and nothing that can wait on anyone else. */
async function withSlot<T>(caller: Argon2Caller, work: () => Promise<T>): Promise<T> {
  const held = await acquire(caller);
  try {
    return await work();
  } finally {
    held.release();
  }
}

/** Throws Argon2BusyError when no turn comes within ARGON2_QUEUE_MS. */
export async function hashPassword(plain: string, caller: Argon2Caller = UNNAMED): Promise<string> {
  return withSlot(caller, () => argon2.hash(plain, OPTIONS));
}

/** argon2.verify, false on any error (malformed hash, mismatch); never throws. Constant-time within argon2. */
async function verifyNow(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain, OPTIONS);
  } catch {
    return false;
  }
}

/**
 * Verify a password. Returns false on a mismatch or a malformed hash; throws
 * only Argon2BusyError, when no turn comes within ARGON2_QUEUE_MS (which is
 * no answer about the password).
 */
export async function verifyPassword(hash: string, plain: string, caller: Argon2Caller = UNNAMED): Promise<boolean> {
  return withSlot(caller, () => verifyNow(hash, plain));
}

let dummyHash: Promise<string> | null = null;

/** A hash of a random password with the stored hashes' cost, made once per process (inside the first dummy verify's turn). */
function dummy(): Promise<string> {
  dummyHash ??= argon2.hash(randomBytes(32).toString('base64'), OPTIONS).catch((err) => {
    dummyHash = null;
    throw err;
  });
  return dummyHash;
}

async function verifyDummyNow(plain: string): Promise<false> {
  await verifyNow(await dummy(), plain);
  return false;
}

/**
 * Spend the same Argon2 work as a real verify when there is no hash to check
 * (unknown, deleted, locked or password-less account), so response time does
 * not reveal whether the account exists. Always false; throws only
 * Argon2BusyError, as a real verify would at the same moment.
 */
export async function verifyDummyPassword(plain: string, caller: Argon2Caller = UNNAMED): Promise<false> {
  return withSlot(caller, () => verifyDummyNow(plain));
}
