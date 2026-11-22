/**
 * Admission for requests that serve a stored PDF (the canonical copy, the
 * upload or the sealed file): a process-wide limit on the reads in flight,
 * a share of it per caller, and a short FIFO wait for the rest. A read is
 * streamed from disk a chunk at a time (stored-pdf.ts), so what the reads in
 * flight hold is this limit times one chunk, whatever the files' sizes and
 * however many requests arrive.
 *
 * A read holds its slot from admission until its response body has been
 * sent, cancelled or abandoned, and never longer than DOCUMENT_READ_MAX_MS:
 * a client that stops reading cannot keep a slot. The per-caller share
 * keeps one signing link, user, share link or API token from taking every
 * slot; its other reads wait their turn.
 *
 * Who gets a slot. Each caller has a figure for the slot time it has used
 * lately: the time its reads have held slots, the ones still in flight
 * included up to now, with what is older halving every
 * DOCUMENT_READ_USE_HALF_LIFE_MS. It is remembered after the caller's reads
 * end (for the DOCUMENT_READ_USE_REMEMBERED callers seen most recently), so
 * finishing a read and asking again does not make a caller new.
 *   - A read whose caller is under its share is admitted at once whenever a
 *     slot is free, whoever else is waiting: everything then waiting is
 *     waiting on its own caller's share, not on a slot.
 *   - When no slot is free it waits, and each slot that comes free goes to
 *     the waiting read (of a caller under its share) whose caller has used
 *     the least slot time lately; among callers that have used the same, to
 *     the read that has waited longest.
 *   - So the property is: a caller waiting for a slot is passed over only
 *     for callers that have used less slot time than it has (or the same,
 *     and asked earlier). How many reads other callers have queued, how
 *     many they hold, and how often they finish and come back do not move
 *     them ahead. A signer whose page asks for 25 short reads is served all
 *     of them ahead of callers that keep slots busy, and a caller that
 *     holds slots for long waits behind everyone who has not.
 *   - A caller may have DOCUMENT_READ_MAX_WAITING_PER_KEY reads waiting, so
 *     no small set of callers fills the wait list for the rest.
 * What this does not do: tell one person from many. Callers nobody has seen
 * all count as having used nothing, and are served in the order they asked.
 *
 * A read whose request is aborted (`signal`) leaves the wait list, or gives
 * its slot back, at once.
 *
 * Two smaller limits sit inside an admitted read: `verifying` bounds the
 * reads hashing a file before its first byte is sent, and `making` bounds
 * the reads that have to make a canonical copy first.
 *
 * Every setting is read from `process.env` per call, like the worker's
 * (pdf-worker/runner.ts). Parent-side only; imports nothing.
 */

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
 * Reads waiting process-wide, a backstop on the list's length: it takes over
 * a hundred callers at their own cap to reach it.
 */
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

interface Waiting {
  key: string;
  grant: () => void;
}

/** A caller's used slot time: `ms` as of `at`, halving with age; in-flight reads are added from `starts`. */
interface Use {
  ms: number;
  at: number;
}

interface Gate {
  active: number;
  perKey: Map<string, number>;
  waiting: Waiting[];
  waitingPerKey: Map<string, number>;
  /** Slot time each caller has used in reads that have ended, most recently seen last. */
  used: Map<string, Use>;
  /** When each read in flight got its slot, by caller. */
  starts: Map<string, number[]>;
  verifying: Semaphore;
  making: Semaphore;
}

interface Semaphore {
  active: number;
  waiting: Array<() => void>;
}

// Shared through globalThis, like the worker slots: Next can hold several
// instances of this module, and the limits are process-wide.
const GATE = Symbol.for('docuridge.documentReads');
const gate: Gate = ((globalThis as Record<symbol, unknown>)[GATE] ??= {
  active: 0,
  perKey: new Map(),
  waiting: [],
  waitingPerKey: new Map(),
  used: new Map(),
  starts: new Map(),
  verifying: { active: 0, waiting: [] },
  making: { active: 0, waiting: [] },
}) as Gate;

function hasRoom(key: string): boolean {
  return gate.active < documentReadConcurrency() && (gate.perKey.get(key) ?? 0) < DOCUMENT_READ_PER_KEY;
}

function countDown(counts: Map<string, number>, key: string): void {
  const left = (counts.get(key) ?? 1) - 1;
  if (left > 0) counts.set(key, left);
  else counts.delete(key);
}

const now = () => performance.now();

/** The slot time `key` has used lately, as of `at`: ended reads, decayed, plus its reads in flight so far. */
function usedBy(key: string, at: number): number {
  const past = gate.used.get(key);
  let ms = past ? past.ms * 0.5 ** ((at - past.at) / DOCUMENT_READ_USE_HALF_LIFE_MS) : 0;
  const starts = gate.starts.get(key);
  if (starts) for (const start of starts) ms += at - start;
  return ms;
}

/** Add an ended read's slot time to its caller's, and keep the record of callers bounded. */
function recordUse(key: string, heldMs: number): void {
  const at = now();
  const past = gate.used.get(key);
  const ms = (past ? past.ms * 0.5 ** ((at - past.at) / DOCUMENT_READ_USE_HALF_LIFE_MS) : 0) + heldMs;
  // Re-inserted, so the map's order is "seen most recently last".
  gate.used.delete(key);
  gate.used.set(key, { ms, at });
  if (gate.used.size > DOCUMENT_READ_USE_REMEMBERED) {
    for (const oldest of gate.used.keys()) {
      gate.used.delete(oldest);
      if (gate.used.size <= DOCUMENT_READ_USE_REMEMBERED) break;
    }
  }
}

function stopWaiting(entry: Waiting): boolean {
  const at = gate.waiting.indexOf(entry);
  if (at < 0) return false;
  gate.waiting.splice(at, 1);
  countDown(gate.waitingPerKey, entry.key);
  return true;
}

/**
 * Give each free slot to the waiting read, of a caller under its share,
 * whose caller has used the least slot time lately; among equals, the
 * earliest read (the wait list is in the order reads arrived).
 */
function admitWaiting(): void {
  while (gate.active < documentReadConcurrency() && gate.waiting.length > 0) {
    const at = now();
    const useOf = new Map<string, number>();
    let next: Waiting | undefined;
    let least = Infinity;
    for (const entry of gate.waiting) {
      if ((gate.perKey.get(entry.key) ?? 0) >= DOCUMENT_READ_PER_KEY) continue;
      let use = useOf.get(entry.key);
      if (use === undefined) {
        use = usedBy(entry.key, at);
        useOf.set(entry.key, use);
      }
      if (use < least) {
        next = entry;
        least = use;
        if (use === 0) break;
      }
    }
    if (!next) return;
    stopWaiting(next);
    next.grant();
  }
}

function slotFor(key: string): DocumentReadSlot {
  gate.active++;
  gate.perKey.set(key, (gate.perKey.get(key) ?? 0) + 1);
  const start = now();
  const starts = gate.starts.get(key);
  if (starts) starts.push(start);
  else gate.starts.set(key, [start]);
  let released = false;
  const callbacks: Array<() => void> = [];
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
      gate.active--;
      countDown(gate.perKey, key);
      const open = gate.starts.get(key);
      if (open) {
        const at = open.indexOf(start);
        if (at >= 0) open.splice(at, 1);
        if (open.length === 0) gate.starts.delete(key);
      }
      recordUse(key, now() - start);
      for (const fn of callbacks.splice(0)) {
        try {
          fn();
        } catch {
          // A failed cleanup must not keep the slot or the ones after it.
        }
      }
      admitWaiting();
    },
  };
  const deadline = setTimeout(() => slot.release(), DOCUMENT_READ_MAX_MS);
  deadline.unref?.();
  return slot;
}

/**
 * A slot for one read by `key` (the signing recipient, user, share link or
 * API token): at once when a slot is free and the caller is under its share,
 * else waiting up to DOCUMENT_READ_QUEUE_MS. Rejects with
 * DocumentReadBusyError when none comes in time, or at once when the caller
 * already has DOCUMENT_READ_MAX_WAITING_PER_KEY reads waiting (or
 * DOCUMENT_READ_MAX_WAITING are waiting in all).
 *
 * `signal`: the request's. Aborted before or while the read waits, it
 * rejects with DocumentReadAbortedError and leaves the wait list at once;
 * aborted once the read holds its slot, the slot is released (and whatever
 * registered with `onRelease` runs).
 */
export function admitDocumentRead(key: string, signal?: AbortSignal): Promise<DocumentReadSlot> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DocumentReadAbortedError());
    const granted = (): void => {
      const slot = slotFor(key);
      if (signal) {
        const gone = () => slot.release();
        signal.addEventListener('abort', gone, { once: true });
        slot.onRelease(() => signal.removeEventListener('abort', gone));
      }
      resolve(slot);
    };
    // Whatever is waiting while a slot is free waits on its own caller's
    // share (admitWaiting runs whenever a slot or a share frees), so this
    // read jumps no one by taking the slot.
    if (hasRoom(key)) return granted();
    if ((gate.waitingPerKey.get(key) ?? 0) >= DOCUMENT_READ_MAX_WAITING_PER_KEY) {
      return reject(new DocumentReadBusyError(true));
    }
    if (gate.waiting.length >= DOCUMENT_READ_MAX_WAITING) return reject(new DocumentReadBusyError());
    const leave = (err: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (stopWaiting(entry)) reject(err);
    };
    const aborted = () => leave(new DocumentReadAbortedError());
    const entry: Waiting = {
      key,
      grant: () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        granted();
      },
    };
    // A caller still holding its whole share when the wait runs out was kept
    // out by its own reads (a read at its share is passed over whatever is free).
    const timer = setTimeout(
      () => leave(new DocumentReadBusyError((gate.perKey.get(key) ?? 0) >= DOCUMENT_READ_PER_KEY)),
      positiveInt('DOCUMENT_READ_QUEUE_MS', DEFAULT_DOCUMENT_READ_QUEUE_MS),
    );
    signal?.addEventListener('abort', aborted, { once: true });
    gate.waiting.push(entry);
    gate.waitingPerKey.set(key, (gate.waitingPerKey.get(key) ?? 0) + 1);
  });
}

async function withSemaphore<T>(sem: Semaphore, limit: number, work: () => Promise<T>): Promise<T> {
  if (sem.active >= limit) await new Promise<void>((resolve) => sem.waiting.push(resolve));
  else sem.active++;
  try {
    return await work();
  } finally {
    // Hand the place straight to the next in line, or give it back.
    const next = sem.waiting.shift();
    if (next) next();
    else sem.active--;
  }
}

/**
 * Run `work`, which hashes a stored file, with at most
 * DOCUMENT_VERIFY_CONCURRENCY others. Only admitted reads call it, so the
 * line is never longer than the admission limit.
 */
export function withDocumentVerify<T>(work: () => Promise<T>): Promise<T> {
  return withSemaphore(gate.verifying, DOCUMENT_VERIFY_CONCURRENCY, work);
}

/**
 * Run `work`, which makes a document's missing canonical copy (it reads the
 * upload into memory and runs a worker job), with at most
 * DOCUMENT_MAKE_CONCURRENCY others.
 */
export function withDocumentMake<T>(work: () => Promise<T>): Promise<T> {
  return withSemaphore(gate.making, DOCUMENT_MAKE_CONCURRENCY, work);
}

/** The slot time `key` has used lately, in milliseconds (tests and diagnostics). */
export function documentReadUse(key: string): number {
  return usedBy(key, now());
}

/** Forget every caller's used slot time (tests). */
export function forgetDocumentReadUse(): void {
  gate.used.clear();
}

/** Reads in flight and waiting right now, process-wide (tests and diagnostics). */
export function documentReadsInFlight(): { active: number; waiting: number } {
  return { active: gate.active, waiting: gate.waiting.length };
}
