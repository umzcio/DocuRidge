/**
 * A process-wide budget on the PDF bytes this process holds between a
 * canonicalize job's answer and the moment its caller stores or drops it:
 * canonical copies (each up to PDF_MAX_SEAL_BYTES) and qpdf-decrypted
 * uploads; and on what a seal build holds (pdf/seal.ts, `admitSealBuild`):
 * its documents' copies and the sealed file it gets back, reserved before
 * the first is read and held until the file is stored. The worker's slots bound the jobs that run at once, not the
 * results their callers keep, so concurrent requests that each hold a few
 * copies could otherwise add up past the container's memory limit and take
 * the app down with them.
 *
 * A caller reserves the most a job can return before the job starts, which
 * waits until that fits under PDF_RESIDENT_BYTES, then resizes the lease to
 * what it actually holds and releases it once the bytes are stored or
 * dropped. A reservation that cannot fit within the wait is refused
 * (ResidentBytesBusyError), and the caller answers it as busy.
 *
 * Whose reservation fits (fair-gate.ts, the rule the worker's slots follow).
 * A reservation is held before the wait for a worker and through the job,
 * and accounts are free to open, so first come, first served let a few
 * accounts that kept asking hold the whole budget against everyone else:
 *   - once another organisation is waiting for room, one organisation
 *     (`who.caller`) is given no more past 1/RESIDENT_BYTES_ORG_SHARE of
 *     the budget, half, for its uploads, previews and sends. Holding
 *     nothing, it is always granted one reservation, however large (a
 *     builder's Save of a full envelope is half the default budget). While
 *     nobody else waits it is held to no share: one organisation alone has
 *     all the room uploads may have, as it did before there were shares (a
 *     Save, and its colleagues' uploads beside it);
 *   - 1/RESIDENT_BYTES_SEAL_RESERVE of the budget (one copy, at the
 *     defaults) is kept for seals: the checks a seal runs on its documents,
 *     and its build (`who.forSeal`): uploads and previews never take it, so a completed
 *     envelope's seal does not wait on them for room, its own
 *     organisation's included. This reserve is never lent, unlike the
 *     worker's slot for seals: a reservation can be held for minutes (a
 *     Save of many documents), which is too long for a seal to wait out.
 *     An organisation's seals hold that much between them when others wait
 *     (one copy at a time), counted apart from its share above;
 *   - room that comes free goes to the waiting reservation whose
 *     organisation has held the least lately (bytes x time, halving every
 *     RESIDENT_BYTES_USE_HALF_LIFE_MS), then to the one that asked first;
 *     one within its organisation's share before any past it. A
 *     reservation that does not fit yet does not hold back a smaller one
 *     that does, unless that one is past its share, or the larger one
 *     (within its share) has already been passed once by a smaller one
 *     that asked after it: room that comes free is then kept for it, so a
 *     Save of two or three documents is granted once two or three copies
 *     have been given back after that, whatever other organisations keep
 *     asking for.
 * What that does not do: take back what is held. An organisation that was
 * alone, or several each within their share, can hold everything outside
 * the seal reserve for as long as their requests run; whoever waits then
 * has the next room given back, before any of them has more.
 *
 * Every setting is read from `process.env` per call, like the worker's
 * (pdf-worker/runner.ts). Parent-side only.
 */

import { fairGate, newFairGateState, type FairGateState } from './fair-gate';

/** Default ceiling on reserved bytes: six copies at the default 128 MiB per-document cap. */
export const DEFAULT_PDF_RESIDENT_BYTES = 768 * 1024 * 1024;
/** The part of the budget one organisation is given no more past while another waits for room: 1/this. */
export const RESIDENT_BYTES_ORG_SHARE = 2;
/** The part of the budget kept for a seal's checks of its documents: 1/this. */
export const RESIDENT_BYTES_SEAL_RESERVE = 6;
/** Reservations one organisation may have waiting; one more is refused at once. */
export const RESIDENT_BYTES_MAX_WAITING_PER_ORG = 32;
/** Reservations waiting in all, a backstop on the list's length. */
export const RESIDENT_BYTES_MAX_WAITING = 4096;
/** How fast what an organisation has held is forgotten: it halves in this long. */
export const RESIDENT_BYTES_USE_HALF_LIFE_MS = 5 * 60_000;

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

/**
 * Whose PDF work this is: what a reservation here, and the worker job it is
 * made for (`caller` and `forSeal` in pdf-worker/runner.ts), are counted
 * under.
 */
export interface PdfWorkFor {
  /**
   * The organisation whose document it is (for a set of images, the signing
   * recipient or user they are from). Left out, the work is counted with
   * the rest that names nobody, as one caller.
   */
  caller?: string;
  /** A seal's check of one of its documents: it may use the room, and the worker slot, kept for seals. */
  forSeal?: boolean;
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

type Purpose = 'seal' | 'other';

// Shared through globalThis, like the worker slots: Next can hold several
// instances of this module, and the limit is process-wide.
const POOL = Symbol.for('docuridge.residentPdfBytes.gate');
const gate = fairGate<Purpose>(
  ((globalThis as Record<symbol, unknown>)[POOL] ??= newFairGateState()) as FairGateState,
  {
    capacity: pdfResidentBytesLimit,
    reserved: (limit) => ({ seal: Math.floor(limit / RESIDENT_BYTES_SEAL_RESERVE) }),
    sharePerCaller: (limit, purpose) =>
      Math.floor(limit / (purpose === 'seal' ? RESIDENT_BYTES_SEAL_RESERVE : RESIDENT_BYTES_ORG_SHARE)),
    maxWaitingPerShare: RESIDENT_BYTES_MAX_WAITING_PER_ORG,
    maxWaiting: RESIDENT_BYTES_MAX_WAITING,
    useHalfLifeMs: RESIDENT_BYTES_USE_HALF_LIFE_MS,
    useRemembered: 10_000,
    busy: () => new ResidentBytesBusyError(),
  },
);

function toBytes(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

/**
 * Reserve `bytes` for `who` (at most what its kind of work can ever have,
 * so one reservation always fits an idle process), waiting up to `queueMs`
 * for room. Rejects with ResidentBytesBusyError when it does not fit in
 * time, or at once when the organisation already has
 * RESIDENT_BYTES_MAX_WAITING_PER_ORG reservations waiting.
 */
export async function reserveResidentBytes(
  bytes: number,
  queueMs: number,
  who: PdfWorkFor = {},
): Promise<ResidentBytesLease> {
  const key = who.caller ?? '';
  const purpose: Purpose = who.forSeal ? 'seal' : 'other';
  const held = await gate.acquire({
    key,
    // An organisation's seals are not kept waiting by its own uploads.
    share: `${purpose}\n${key}`,
    cls: purpose,
    units: bytes,
    queueMs,
  });
  return {
    get bytes() {
      return held.units;
    },
    resize: (next) => held.resize(next),
    release: () => held.release(),
  };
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

/** `reserveResidentBytes(bytes, queueMs, who)` for a ResidentBytesGroup. */
export async function reserveResidentGroup(
  bytes: number,
  queueMs: number,
  who: PdfWorkFor = {},
): Promise<ResidentBytesGroup> {
  const contribution = await reserveResidentBytes(bytes, queueMs, who);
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
  return gate.inFlight().held;
}

/** Reservations waiting right now, process-wide (tests and diagnostics). */
export function residentBytesWaiting(): number {
  return gate.inFlight().waiting;
}

/** Forget what every organisation has held (tests). */
export function forgetResidentBytesUse(): void {
  gate.forgetUse();
}
