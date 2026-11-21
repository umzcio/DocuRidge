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
 * Who gets a slot:
 *   - a read whose caller is under its share is admitted at once whenever a
 *     slot is free, whoever else is waiting: everything then waiting is
 *     waiting on its own caller's share, not on a slot;
 *   - when no slot is free it waits, and a freed slot goes to the waiting
 *     read whose caller holds the fewest; among equals, to the caller served
 *     longest ago (one not served yet first), then to the earliest read. A
 *     caller with many reads queued, or one that keeps finishing and asking
 *     again, does not stand ahead of one still waiting for its first;
 *   - a caller may have DOCUMENT_READ_MAX_WAITING_PER_KEY reads waiting, so
 *     no small set of callers fills the wait list for the rest.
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
  waitingPerKey: Map<string, number>;
  /** When each caller with a read in flight or waiting last got a slot (a count of grants). */
  served: Map<string, number>;
  grants: number;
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
  served: new Map(),
  grants: 0,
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
  // Nothing in flight or waiting: the caller is forgotten, so the maps hold
  // only callers with a request open.
  if (!gate.perKey.has(key) && !gate.waitingPerKey.has(key)) gate.served.delete(key);
}

function stopWaiting(entry: Waiting): boolean {
  const at = gate.waiting.indexOf(entry);
  if (at < 0) return false;
  gate.waiting.splice(at, 1);
  countDown(gate.waitingPerKey, entry.key);
  return true;
}

/**
 * Give each free slot to the waiting read whose caller is under its share
 * and holds the fewest reads; among equals, the caller served longest ago,
 * then the earliest read.
 */
function admitWaiting(): void {
  while (gate.active < documentReadConcurrency()) {
    let next: Waiting | undefined;
    let fewest = Infinity;
    let longestAgo = Infinity;
    for (const entry of gate.waiting) {
      const held = gate.perKey.get(entry.key) ?? 0;
      if (held >= DOCUMENT_READ_PER_KEY) continue;
      const served = gate.served.get(entry.key) ?? 0;
      if (held < fewest || (held === fewest && served < longestAgo)) {
        next = entry;
        fewest = held;
        longestAgo = served;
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
  gate.served.set(key, ++gate.grants);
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
 */
export function admitDocumentRead(key: string): Promise<DocumentReadSlot> {
  return new Promise((resolve, reject) => {
    // Whatever is waiting while a slot is free waits on its own caller's
    // share (admitWaiting runs whenever a slot or a share frees), so this
    // read jumps no one by taking the slot.
    if (hasRoom(key)) return resolve(slotFor(key));
    if (
      (gate.waitingPerKey.get(key) ?? 0) >= DOCUMENT_READ_MAX_WAITING_PER_KEY ||
      gate.waiting.length >= DOCUMENT_READ_MAX_WAITING
    ) {
      return reject(new DocumentReadBusyError());
    }
    const entry: Waiting = {
      key,
      grant: () => {
        clearTimeout(timer);
        resolve(slotFor(key));
      },
    };
    const timer = setTimeout(
      () => {
        if (stopWaiting(entry)) reject(new DocumentReadBusyError());
      },
      positiveInt('DOCUMENT_READ_QUEUE_MS', DEFAULT_DOCUMENT_READ_QUEUE_MS),
    );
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

/** Reads in flight and waiting right now, process-wide (tests and diagnostics). */
export function documentReadsInFlight(): { active: number; waiting: number } {
  return { active: gate.active, waiting: gate.waiting.length };
}
