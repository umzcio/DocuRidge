/**
 * Admission for requests that serve a stored PDF (the canonical copy, the
 * upload or the sealed file): a process-wide limit on the reads in flight,
 * shares of it per organisation and per caller, and a short wait for the
 * rest. A read is streamed from disk a chunk at a time (stored-pdf.ts), so
 * what the reads in flight hold is this limit times one chunk, whatever the
 * files' sizes and however many requests arrive.
 *
 * A read holds its slot from admission until its response body has been
 * sent, cancelled or abandoned, and never longer than DOCUMENT_READ_MAX_MS:
 * a client that stops reading cannot keep a slot.
 *
 * Who a read is for. Each read names its caller (`key`: the signing
 * recipient, user, share link or API token) and the organisation whose
 * document it is (`org`). Callers are cheap to make: one envelope has up to
 * fifty recipients, and a public form makes one per submission. So the
 * limits that keep one party from crowding out the rest are on the
 * organisation, all its callers together (fair-gate.ts, `share`):
 *   - while another organisation is waiting, one holds no more than
 *     documentReadOrgShare() slots (half), and has no more than
 *     DOCUMENT_READ_MAX_WAITING_PER_ORG reads waiting;
 *   - even with nobody else waiting it holds no more than
 *     documentReadOrgCeiling() (all but a few): those few are free for
 *     another organisation's first read at once, however long this one's
 *     reads take to be read (a client that reads slowly holds its slot for up
 *     to DOCUMENT_READ_MAX_MS).
 * And per caller: DOCUMENT_READ_PER_KEY reads in flight (a browser's
 * connections to one host, so a signer's page is not slowed by it) and
 * DOCUMENT_READ_MAX_WAITING_PER_KEY waiting.
 *
 * Who gets a slot. Each caller has a figure for the slot time it has used
 * lately: the time its reads have held slots, the ones still in flight
 * included up to now, with what is older halving every
 * DOCUMENT_READ_USE_HALF_LIFE_MS. It is remembered after the caller's reads
 * end (for the DOCUMENT_READ_USE_REMEMBERED callers seen most recently), so
 * finishing a read and asking again does not make a caller new. A slot that
 * comes free goes to the waiting read, within its caller's and its
 * organisation's limits, whose caller has used the least; among equals, the
 * one that asked first. So a waiting read is passed over only for callers
 * that have used less (or the same, and asked earlier), never for a party
 * that is past its share, and how many callers or queued reads another
 * organisation has does not move it back. A signer whose page asks for 25
 * short reads is served all of them ahead of callers that keep slots busy.
 * What this does not do: tell one person from many, or one organisation from
 * many: an organisation nobody has seen counts as having used nothing.
 *
 * A read whose request is aborted (`signal`) leaves the wait list, or gives
 * its slot back, at once.
 *
 * Two smaller limits sit inside an admitted read: `verifying` bounds the
 * reads hashing a file before its first byte is sent, and `making` bounds
 * the reads that have to make a canonical copy first. Each is shared the same
 * way, per organisation and then by caller, so a read waits there for one
 * piece of another party's work to end, not behind every read that party has
 * in flight. The time a read waits in either line is not counted as its
 * caller's slot time: it is waiting on other callers' work, not using its
 * slot.
 *
 * Every setting is read from `process.env` per call, like the worker's
 * (pdf-worker/runner.ts). Parent-side only.
 */

import { fairGate, newFairGateState, type FairGateHolding, type FairGateState } from '../fair-gate';

/** Default ceiling on stored-PDF reads in flight, process-wide. */
export const DEFAULT_DOCUMENT_READ_CONCURRENCY = 32;
/** Default longest wait for a slot before a read is refused as busy. */
export const DEFAULT_DOCUMENT_READ_QUEUE_MS = 15_000;
/**
 * Reads in flight for one caller. A browser opens about this many
 * connections to one host, so a signer's page of documents is not slowed by
 * it; over HTTP/2 the rest of a 25-document envelope waits in line.
 */
export const DOCUMENT_READ_PER_KEY = 6;
/**
 * Reads one caller may have waiting; one more is refused at once. With its
 * share in flight that is 38 requests at once, where a signer's page asks for
 * at most 25 (PDF_MAX_ENVELOPE_ITEMS).
 */
export const DOCUMENT_READ_MAX_WAITING_PER_KEY = 32;
/**
 * Reads one organisation's callers may have waiting together: sixteen of
 * them at their own cap. One more is refused at once, so however many
 * callers it makes, one organisation fills at most an eighth of the list.
 */
export const DOCUMENT_READ_MAX_WAITING_PER_ORG = 512;
/** Reads waiting process-wide, a backstop on the list's length. */
export const DOCUMENT_READ_MAX_WAITING = 4096;
/** Longest a read keeps its slot, from admission to the last byte sent. */
export const DOCUMENT_READ_MAX_MS = 2 * 60_000;
/** How fast a caller's used slot time is forgotten: it halves in this long. */
export const DOCUMENT_READ_USE_HALF_LIFE_MS = 30_000;
/** Callers whose used slot time is remembered once they have nothing open (the most recently seen). */
export const DOCUMENT_READ_USE_REMEMBERED = 10_000;
/** Reads hashing a file at once (the rest of the admitted reads wait). */
export const DOCUMENT_VERIFY_CONCURRENCY = 2;
/** Reads making a missing canonical copy at once: the worker's default slots. */
export const DOCUMENT_MAKE_CONCURRENCY = 2;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The configured ceiling (DOCUMENT_READ_CONCURRENCY). */
export function documentReadConcurrency(): number {
  return positiveInt('DOCUMENT_READ_CONCURRENCY', DEFAULT_DOCUMENT_READ_CONCURRENCY);
}

/** Slots one organisation may hold while another is waiting: half. */
export function documentReadOrgShare(concurrency: number): number {
  return Math.max(1, Math.floor(concurrency / 2));
}

/**
 * Slots one organisation may hold even with nobody else waiting: all but
 * one caller's worth (DOCUMENT_READ_PER_KEY), or a quarter of a smaller
 * limit, kept free for whoever comes next.
 */
export function documentReadOrgCeiling(concurrency: number): number {
  return Math.max(1, concurrency - Math.min(DOCUMENT_READ_PER_KEY, Math.floor(concurrency / 4)));
}

/** The request was aborted while its read waited for a slot or held one. */
export class DocumentReadAbortedError extends Error {
  constructor() {
    super('The request for the document was aborted');
    this.name = 'DocumentReadAbortedError';
  }
}

/**
 * No slot for the read within its wait. `ownLoad`: what kept it out was its
 * own caller's reads (the caller already had DOCUMENT_READ_MAX_WAITING_PER_KEY
 * waiting, or still held its whole share when the wait ran out), not the
 * server: the caller's concurrent requests alone can cause it.
 */
export class DocumentReadBusyError extends Error {
  constructor(readonly ownLoad = false) {
    super('Too many documents are being read');
    this.name = 'DocumentReadBusyError';
  }
}

export interface DocumentReadSlot {
  /** Whether the slot has been given back. */
  readonly released: boolean;
  /** Run `fn` when the slot is given back (at once if it already was). */
  onRelease(fn: () => void): void;
  /** Give the slot back. Idempotent. */
  release(): void;
}

/** Who a read is for: the caller its turn goes by, and the organisation whose limits it counts against. */
export interface DocumentReadCaller {
  key: string;
  org: string;
}

/** What the gate keeps of a slot it handed out: who holds it, and a signal that fires when it is given back. */
interface SlotRecord extends DocumentReadCaller {
  holding: FairGateHolding;
  ended: AbortSignal;
}

interface Gate {
  reads: FairGateState;
  verifying: FairGateState;
  making: FairGateState;
}

// Shared through globalThis, like the worker slots: Next can hold several
// instances of this module, and the limits are process-wide.
const GATE = Symbol.for('docuridge.documentReads.byOrg');
const gate: Gate = ((globalThis as Record<symbol, unknown>)[GATE] ??= {
  reads: newFairGateState(),
  verifying: newFairGateState(),
  making: newFairGateState(),
}) as Gate;

const reads = fairGate<'read'>(gate.reads, {
  capacity: documentReadConcurrency,
  reserved: () => ({}),
  sharePerCaller: documentReadOrgShare,
  shareCeiling: documentReadOrgCeiling,
  perKey: DOCUMENT_READ_PER_KEY,
  maxWaitingPerKey: DOCUMENT_READ_MAX_WAITING_PER_KEY,
  maxWaitingPerShare: DOCUMENT_READ_MAX_WAITING_PER_ORG,
  maxWaiting: DOCUMENT_READ_MAX_WAITING,
  // Eight organisations at their own cap fill the list: a ninth's read then
  // takes the place of the newest read of the one with the most waiting,
  // rather than being refused at once.
  makeRoom: true,
  useHalfLifeMs: DOCUMENT_READ_USE_HALF_LIFE_MS,
  useRemembered: DOCUMENT_READ_USE_REMEMBERED,
  busy: () => new DocumentReadBusyError(),
  aborted: () => new DocumentReadAbortedError(),
});

/**
 * A line inside an admitted read (hashing, making a copy): `capacity` at
 * once, one organisation held to all but one place of it while another
 * waits, and turns by the caller's use of the line. Only admitted reads and
 * the few requests that make a copy before they ask for a slot wait in it,
 * and a read leaves it the moment its slot is given back, so its length is
 * bounded by the admission limit; the backstops are only that.
 */
function innerLine(state: FairGateState, capacity: number) {
  return fairGate<'work'>(state, {
    capacity: () => capacity,
    reserved: () => ({}),
    sharePerCaller: (places) => Math.max(1, places - 1),
    maxWaitingPerShare: DOCUMENT_READ_MAX_WAITING,
    maxWaiting: DOCUMENT_READ_MAX_WAITING,
    useHalfLifeMs: DOCUMENT_READ_USE_HALF_LIFE_MS,
    useRemembered: DOCUMENT_READ_USE_REMEMBERED,
    busy: () => new DocumentReadBusyError(),
    aborted: () => new DocumentReadAbortedError(),
  });
}
const verifying = innerLine(gate.verifying, DOCUMENT_VERIFY_CONCURRENCY);
const making = innerLine(gate.making, DOCUMENT_MAKE_CONCURRENCY);

const slots = new WeakMap<DocumentReadSlot, SlotRecord>();

function slotFor(caller: DocumentReadCaller, holding: FairGateHolding, signal?: AbortSignal): DocumentReadSlot {
  let released = false;
  const callbacks: Array<() => void> = [];
  // Aborted when the slot is given back: whatever the read waits on inside it stops waiting.
  const ended = new AbortController();
  const gone = () => slot.release();
  const slot: DocumentReadSlot = {
    get released() {
      return released;
    },
    onRelease(fn) {
      if (released) fn();
      else callbacks.push(fn);
    },
    release() {
      if (released) return;
      released = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', gone);
      ended.abort();
      holding.release();
      for (const fn of callbacks.splice(0)) {
        try {
          fn();
        } catch {
          // A failed cleanup must not keep the slot or the ones after it.
        }
      }
    },
  };
  slots.set(slot, { ...caller, holding, ended: ended.signal });
  const deadline = setTimeout(() => slot.release(), DOCUMENT_READ_MAX_MS);
  deadline.unref?.();
  signal?.addEventListener('abort', gone, { once: true });
  return slot;
}

/**
 * A slot for one read by `key` (the signing recipient, user, share link or
 * API token) of a document of organisation `org`: at once when one is free
 * within the caller's and the organisation's limits, else waiting up to
 * DOCUMENT_READ_QUEUE_MS. Rejects with DocumentReadBusyError when none comes
 * in time, or at once, when it would have to wait, if the caller already has
 * DOCUMENT_READ_MAX_WAITING_PER_KEY reads waiting or its organisation
 * DOCUMENT_READ_MAX_WAITING_PER_ORG. With the process's list full
 * (DOCUMENT_READ_MAX_WAITING) it takes the place of the newest read of an
 * organisation with more waiting than its own would have (fair-gate.ts
 * `makeRoom`), and is refused at once only when there is none.
 *
 * `signal`: the request's. Aborted before or while the read waits, it
 * rejects with DocumentReadAbortedError and leaves the wait list at once;
 * aborted once the read holds its slot, the slot is released (and whatever
 * registered with `onRelease` runs).
 */
export async function admitDocumentRead(key: string, org: string, signal?: AbortSignal): Promise<DocumentReadSlot> {
  const waitingBefore = gate.reads.waiting.reduce((n, w) => n + (w.key === key ? 1 : 0), 0);
  let holding: FairGateHolding;
  try {
    holding = await reads.acquire({
      key,
      share: org,
      cls: 'read',
      units: 1,
      queueMs: positiveInt('DOCUMENT_READ_QUEUE_MS', DEFAULT_DOCUMENT_READ_QUEUE_MS),
      signal,
    });
  } catch (err) {
    if (!(err instanceof DocumentReadBusyError)) throw err;
    // Kept out by its own reads (its wait list full, or still holding its
    // whole share when the wait ran out): not the server failing to serve it.
    let held = 0;
    for (const h of gate.reads.held) if (h.key === key) held += h.units;
    throw new DocumentReadBusyError(waitingBefore >= DOCUMENT_READ_MAX_WAITING_PER_KEY || held >= DOCUMENT_READ_PER_KEY);
  }
  // Aborted in the moment between the grant and this line: given straight back.
  if (signal?.aborted) {
    holding.release();
    throw new DocumentReadAbortedError();
  }
  return slotFor({ key, org }, holding, signal);
}

/**
 * Run `work` holding a place in `line`, for `caller`. With `slot` (the read
 * the work is for), the wait is not counted as the read's slot time, and it
 * ends, rejecting with DocumentReadAbortedError, when the slot is given back.
 */
async function inLine<T>(
  line: ReturnType<typeof innerLine>,
  caller: DocumentReadCaller,
  slot: DocumentReadSlot | null,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const record = slot ? slots.get(slot) : undefined;
  if (slot && !record) throw new Error('Not a slot this gate handed out');
  const ask = () =>
    line.acquire({
      key: caller.key,
      share: caller.org,
      cls: 'work',
      units: 1,
      queueMs: DOCUMENT_READ_MAX_MS,
      signal: record?.ended ?? signal,
    });
  const place = record ? await record.holding.whileWaiting(ask) : await ask();
  try {
    return await work();
  } finally {
    place.release();
  }
}

/**
 * Run `work`, which hashes a stored file for the read holding `slot`, with
 * at most DOCUMENT_VERIFY_CONCURRENCY others (see the top of this file).
 * Rejects with DocumentReadAbortedError, without running it, when the slot
 * is given back while it waits.
 */
export function withDocumentVerify<T>(slot: DocumentReadSlot, work: () => Promise<T>): Promise<T> {
  const record = slots.get(slot);
  if (!record) return Promise.reject(new Error('Not a slot this gate handed out'));
  return inLine(verifying, record, slot, work);
}

/**
 * Run `work`, which makes a document's missing canonical copy (it reads the
 * upload into memory and runs a worker job), with at most
 * DOCUMENT_MAKE_CONCURRENCY others, for `caller`: inside the read holding
 * `slot`, or (null) for a request that holds none yet, whose `signal` then
 * ends the wait.
 */
export function withDocumentMake<T>(
  caller: DocumentReadCaller,
  slot: DocumentReadSlot | null,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return inLine(making, caller, slot, work, signal);
}

/** The slot time `key` has used lately, in milliseconds (tests and diagnostics). */
export function documentReadUse(key: string): number {
  return reads.use(key);
}

/** Forget every caller's used slot time, and its use of the lines inside a read (tests). */
export function forgetDocumentReadUse(): void {
  reads.forgetUse();
  verifying.forgetUse();
  making.forgetUse();
}

/** Reads in flight and waiting right now, process-wide (tests and diagnostics). */
export function documentReadsInFlight(): { active: number; waiting: number } {
  const { held, waiting } = reads.inFlight();
  return { active: held, waiting };
}
