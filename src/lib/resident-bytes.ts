/**
 * A process-wide budget on the PDF bytes this process holds between a
 * canonicalize job's answer and the moment its caller stores or drops it:
 * canonical copies (each up to PDF_MAX_SEAL_BYTES) and qpdf-decrypted
 * uploads. The worker's slots bound the jobs that run at once, not the
 * results their callers keep, so concurrent requests that each hold a few
 * copies could otherwise add up past the container's memory limit and take
 * the app down with them.
 *
 * A caller reserves the most a job can return before the job starts, which
 * waits (FIFO) until that fits under PDF_RESIDENT_BYTES, then resizes the
 * lease to what it actually holds and releases it once the bytes are stored
 * or dropped. A reservation that cannot fit within the wait is refused
 * (ResidentBytesBusyError), and the caller answers it as busy.
 *
 * Every setting is read from `process.env` per call, like the worker's
 * (pdf-worker/runner.ts). Parent-side only; imports nothing.
 */

/** Default ceiling on reserved bytes: six copies at the default 128 MiB per-document cap. */
export const DEFAULT_PDF_RESIDENT_BYTES = 768 * 1024 * 1024;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The configured ceiling (PDF_RESIDENT_BYTES). */
export function pdfResidentBytesLimit(): number {
  return positiveInt('PDF_RESIDENT_BYTES', DEFAULT_PDF_RESIDENT_BYTES);
}

/** No room for the reservation within its wait. */
export class ResidentBytesBusyError extends Error {
  constructor() {
    super('Too many PDF bytes are held in this process');
    this.name = 'ResidentBytesBusyError';
  }
}

export interface ResidentBytesLease {
  /** Bytes this lease holds now. */
  readonly bytes: number;
  /**
   * Hold `bytes` instead: shrinking admits waiting reservations; growing
   * never waits (the bytes already exist), it only delays later ones.
   * A no-op once released.
   */
  resize(bytes: number): void;
  /** Give the bytes back. Idempotent. */
  release(): void;
}

interface Pool {
  held: number;
  waiting: Array<{ bytes: number; grant: () => void }>;
}

// Shared through globalThis, like the worker slots: Next can hold several
// instances of this module, and the limit is process-wide.
const POOL = Symbol.for('docuridge.residentPdfBytes');
const pool: Pool = ((globalThis as Record<symbol, unknown>)[POOL] ??= { held: 0, waiting: [] }) as Pool;

function admitWaiting(): void {
  const limit = pdfResidentBytesLimit();
  while (pool.waiting.length > 0 && pool.held + pool.waiting[0]!.bytes <= limit) pool.waiting.shift()!.grant();
}

function toBytes(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

function lease(initial: number): ResidentBytesLease {
  let held = initial;
  let released = false;
  return {
    get bytes() {
      return held;
    },
    resize(bytes: number) {
      if (released) return;
      const next = toBytes(bytes);
      pool.held += next - held;
      const shrank = next < held;
      held = next;
      if (shrank) admitWaiting();
    },
    release() {
      if (released) return;
      released = true;
      pool.held -= held;
      held = 0;
      admitWaiting();
    },
  };
}

/**
 * Reserve `bytes` (at most the whole ceiling, so one reservation always fits
 * an idle process), waiting up to `queueMs` behind earlier reservations.
 * Rejects with ResidentBytesBusyError when it does not fit in time.
 */
export function reserveResidentBytes(bytes: number, queueMs: number): Promise<ResidentBytesLease> {
  const want = Math.min(toBytes(bytes), pdfResidentBytesLimit());
  return new Promise((resolve, reject) => {
    const entry = {
      bytes: want,
      grant: () => {
        clearTimeout(timer);
        pool.held += want;
        resolve(lease(want));
      },
    };
    const timer = setTimeout(() => {
      const at = pool.waiting.indexOf(entry);
      if (at >= 0) pool.waiting.splice(at, 1);
      reject(new ResidentBytesBusyError());
      // Whatever waited behind this one may fit now.
      admitWaiting();
    }, queueMs);
    pool.waiting.push(entry);
    admitWaiting();
  });
}

/**
 * One reservation shared by everything a request will hold at once, taken
 * before it holds anything. A request that prepares several documents and
 * keeps them must not wait for room for the next while holding the earlier
 * ones: several such requests could fill the budget between them and all
 * wait until they time out. It reserves its worst case once, up front, and
 * its documents' leases (`lease`) draw on that without ever waiting.
 */
export interface ResidentBytesGroup {
  /**
   * A lease inside the group: it never waits, and counts against the
   * group's reservation; what the leases hold beyond it is counted as well
   * (the bytes exist), delaying later reservations.
   */
  lease(bytes: number): ResidentBytesLease;
  /** Bytes its leases hold now. */
  readonly held: number;
  /** Set the group's own reservation, e.g. to 0 once nothing more will be added. */
  reserve(bytes: number): void;
  /** Give back the reservation and whatever the leases still hold. Idempotent. */
  release(): void;
}

/** `reserveResidentBytes(bytes, queueMs)` for a ResidentBytesGroup. */
export async function reserveResidentGroup(bytes: number, queueMs: number): Promise<ResidentBytesGroup> {
  const contribution = await reserveResidentBytes(bytes, queueMs);
  let floor = contribution.bytes;
  let used = 0;
  // The pool holds the larger of the reservation and what the leases hold.
  const update = () => contribution.resize(Math.max(floor, used));
  return {
    get held() {
      return used;
    },
    lease(initial: number): ResidentBytesLease {
      let held = toBytes(initial);
      let released = false;
      used += held;
      update();
      return {
        get bytes() {
          return held;
        },
        resize(next: number) {
          if (released) return;
          const n = toBytes(next);
          used += n - held;
          held = n;
          update();
        },
        release() {
          if (released) return;
          released = true;
          used -= held;
          held = 0;
          update();
        },
      };
    },
    reserve(next: number) {
      floor = toBytes(next);
      update();
    },
    release() {
      contribution.release();
    },
  };
}

/** Bytes reserved right now, process-wide (tests and diagnostics). */
export function residentBytesHeld(): number {
  return pool.held;
}
