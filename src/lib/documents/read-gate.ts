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
/** Reads waiting for a slot, process-wide; one more is refused at once. */
export const DOCUMENT_READ_MAX_WAITING = 256;
/** Longest a read keeps its slot, from admission to the last byte sent. */
export const DOCUMENT_READ_MAX_MS = 2 * 60_000;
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

/** No slot for the read within its wait. */
export class DocumentReadBusyError extends Error {
  constructor() {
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

interface Gate {
  active: number;
  perKey: Map<string, number>;
  waiting: Waiting[];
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
  verifying: { active: 0, waiting: [] },
  making: { active: 0, waiting: [] },
}) as Gate;

function hasRoom(key: string): boolean {
  return gate.active < documentReadConcurrency() && (gate.perKey.get(key) ?? 0) < DOCUMENT_READ_PER_KEY;
}

/** First come, first served, except that a caller at its share does not hold up the callers behind it. */
function admitWaiting(): void {
  for (let i = 0; i < gate.waiting.length && gate.active < documentReadConcurrency(); ) {
    const entry = gate.waiting[i]!;
    if (hasRoom(entry.key)) {
      gate.waiting.splice(i, 1);
      entry.grant();
    } else {
      i++;
    }
  }
}

function slotFor(key: string): DocumentReadSlot {
  gate.active++;
  gate.perKey.set(key, (gate.perKey.get(key) ?? 0) + 1);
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
      const held = (gate.perKey.get(key) ?? 1) - 1;
      if (held > 0) gate.perKey.set(key, held);
      else gate.perKey.delete(key);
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
 * API token), waiting up to DOCUMENT_READ_QUEUE_MS behind earlier reads.
 * Rejects with DocumentReadBusyError when none comes free in time, or when
 * DOCUMENT_READ_MAX_WAITING reads are waiting already.
 */
export function admitDocumentRead(key: string): Promise<DocumentReadSlot> {
  return new Promise((resolve, reject) => {
    if (hasRoom(key) && gate.waiting.length === 0) return resolve(slotFor(key));
    if (gate.waiting.length >= DOCUMENT_READ_MAX_WAITING) return reject(new DocumentReadBusyError());
    const entry: Waiting = {
      key,
      grant: () => {
        clearTimeout(timer);
        resolve(slotFor(key));
      },
    };
    const timer = setTimeout(
      () => {
        const at = gate.waiting.indexOf(entry);
        if (at >= 0) gate.waiting.splice(at, 1);
        reject(new DocumentReadBusyError());
      },
      positiveInt('DOCUMENT_READ_QUEUE_MS', DEFAULT_DOCUMENT_READ_QUEUE_MS),
    );
    gate.waiting.push(entry);
    admitWaiting();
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

/** Reads in flight and waiting right now, process-wide (tests and diagnostics). */
export function documentReadsInFlight(): { active: number; waiting: number } {
  return { active: gate.active, waiting: gate.waiting.length };
}
