/**
 * The canonical copy of a stored document, made on demand when its row has
 * none (rows from before canonical copies existed, or whose upload predates
 * this code). Parent-side: it reads the database and storage and runs the
 * canonicalize job in the PDF worker; it never parses a PDF itself.
 */

import type { Prisma } from '@prisma/client';
import { getEnv } from '../env';
import { prisma } from '../prisma';
import {
  CanonicalUnavailableError,
  readCanonicalPdf,
  readPdfFromStorage,
  runCanonicalizeJob,
  runLegacyCanonicalizeJob,
  writeCanonicalPdf,
} from '../storage';
import { PdfWorkerError, pdfWorkerQueueMs, runPdfJob } from '../pdf-worker/runner';
import { ResidentBytesBusyError, reserveResidentBytes, type PdfWorkFor } from '../resident-bytes';
import { isCopyFault, type CopyFault } from './copy-fault';
import { CANONICAL_REFUSAL_MESSAGES, FLATTENER_ONLY_REFUSALS, type CanonicalRefusalKey, type CanonicalizeResult } from './canonical-result';
import { PdfComplexityError, getPdfSealLimits, type PdfSealCost } from './seal-limits';
import { PdfDecodeLimitError } from './decode-limits';
import { SealedContentStructureError } from './page-tree';
import { CanonicalCheckDeferredError } from './seal-errors';
import { reviveError } from '../pdf-worker/errors';
import { isSerializedError, serializeError, type SerializedError } from '../pdf-worker/protocol';

// The canonicalizer version, defined beside the check that the worker
// reports it (canonical-result.ts), and the versions the seal reads.
import { COPY_CHECKS_REVISION, COPY_CHECKS_VERSION, CURRENT_CANONICAL_VERSION, FIRST_FLATTENED_CANONICAL_VERSION } from './canonical-result';
export { COPY_CHECKS_REVISION, COPY_CHECKS_VERSION, CURRENT_CANONICAL_VERSION, FIRST_FLATTENED_CANONICAL_VERSION };

export interface CanonicalDocument {
  documentFileId: string;
  /** `<orgId>/canonical/<sha256>.pdf`, under UPLOADS_DIR. */
  storagePath: string;
  sha256: string;
  pageCount: number;
  sealCost: PdfSealCost;
  /**
   * The row's `canonicalVersion` as read with the copy: FIRST_FLATTENED_CANONICAL_VERSION
   * or later for a flattened copy, which the seal holds to the flattener's shape
   * (seal-render.ts) instead of the draw-alike checks.
   */
  canonicalVersion?: number | null;
}

/**
 * Whether a row's copy needs no `checkCopy` job before it is sent or sealed,
 * and the seal may skip its content checks: a flattened copy (version 7 and
 * later, held to its own shape instead), or an older one whose row records
 * that it passed the draw-alike checks of COPY_CHECKS_VERSION at
 * COPY_CHECKS_REVISION (`checksRevision` beside the seal cost). A row at
 * version 6 with no revision, or an earlier one, was written or checked by a
 * build whose checks may have accepted what these refuse: it is checked
 * again. Every place that skips the checks for a row asks this (here, the
 * seal's `checkedWhenCanonicalized`, the backfill's `--recheck`).
 */
export function copyChecksCurrent(row: { canonicalVersion: number | null; canonicalSealCost: Prisma.JsonValue | null }): boolean {
  const version = row.canonicalVersion;
  if (version === null) return false;
  if (version >= FIRST_FLATTENED_CANONICAL_VERSION) return true;
  return version === COPY_CHECKS_VERSION && checksRevisionOf(row.canonicalSealCost) === COPY_CHECKS_REVISION;
}

/** The checks revision a row's seal cost records its copy as having passed, or null. */
function checksRevisionOf(cost: Prisma.JsonValue | null): number | null {
  if (typeof cost !== 'object' || cost === null || Array.isArray(cost)) return null;
  const revision = (cost as Record<string, unknown>).checksRevision;
  return typeof revision === 'number' && Number.isSafeInteger(revision) ? revision : null;
}

/** The canonicalizer refused this document; the refusal is stored and never retried on demand. */
export class CanonicalRefusedError extends Error {
  constructor(readonly key: CanonicalRefusalKey) {
    super(CANONICAL_REFUSAL_MESSAGES[key]);
    this.name = 'CanonicalRefusedError';
  }
}

const ROW_SELECT = {
  id: true,
  orgId: true,
  storagePath: true,
  canonicalStoragePath: true,
  canonicalSha256: true,
  canonicalVersion: true,
  canonicalPageCount: true,
  canonicalSealCost: true,
  canonicalRefusal: true,
} satisfies Prisma.DocumentFileSelect;

type Row = Prisma.DocumentFileGetPayload<{ select: typeof ROW_SELECT }>;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function storedSealCost(value: Prisma.JsonValue | null): PdfSealCost | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { pages, objects, bytes } = value as Record<string, unknown>;
  return isCount(pages) && isCount(objects) && isCount(bytes) ? { pages, objects, bytes } : null;
}

/**
 * The canonicalizer version that wrote a row's copy, or null when the row
 * does not say. `canonicalVersion` alone no longer tells: since a copy an
 * earlier version wrote can pass the current checks and have its row set to
 * the current version (`ensureCanonicalChecked`), that column says which
 * version's checks the bytes passed. The version that wrote them is then
 * kept beside the seal cost, as `writtenBy` (the row has no column of its
 * own for it). What must know who wrote a copy asks this: whether a
 * backfill may make the copy again, and whether making it again can give
 * the same bytes.
 */
export function canonicalWriterVersion(row: { canonicalVersion: number | null; canonicalSealCost: Prisma.JsonValue | null }): number | null {
  const cost = row.canonicalSealCost;
  if (typeof cost === 'object' && cost !== null && !Array.isArray(cost) && Object.prototype.hasOwnProperty.call(cost, 'writtenBy')) {
    const writer = (cost as Record<string, unknown>).writtenBy;
    return typeof writer === 'number' && Number.isInteger(writer) ? writer : null;
  }
  return row.canonicalVersion;
}

function isRefusalKey(value: string): value is CanonicalRefusalKey {
  return Object.prototype.hasOwnProperty.call(CANONICAL_REFUSAL_MESSAGES, value);
}

/**
 * What a row already says: its canonical copy, a thrown stored refusal, or
 * null when it has neither yet. A copy whose columns are incomplete or
 * malformed is unavailable rather than redone: its sha256 is set, so the
 * conditional write below could never replace it.
 */
function settled(row: Row): CanonicalDocument | null {
  if (row.canonicalRefusal !== null) {
    throw new CanonicalRefusedError(isRefusalKey(row.canonicalRefusal) ? row.canonicalRefusal : 'unreadable_pdf');
  }
  if (row.canonicalSha256 === null) return null;
  const sealCost = storedSealCost(row.canonicalSealCost);
  if (row.canonicalStoragePath === null || !isCount(row.canonicalPageCount) || row.canonicalPageCount < 1 || !sealCost) {
    throw new CanonicalUnavailableError();
  }
  return {
    documentFileId: row.id,
    storagePath: row.canonicalStoragePath,
    sha256: row.canonicalSha256,
    pageCount: row.canonicalPageCount,
    sealCost,
    canonicalVersion: row.canonicalVersion,
  };
}

async function loadRow(documentFileId: string): Promise<Row> {
  const row = await prisma.documentFile.findUnique({ where: { id: documentFileId }, select: ROW_SELECT });
  if (!row) throw new CanonicalUnavailableError();
  return row;
}

type Canonicalized = Extract<CanonicalizeResult, { ok: true }> | { ok: false; key: CanonicalRefusalKey };

/**
 * Canonicalize stored original bytes. Legacy rows may predate decryption at
 * upload, so this does what upload does: on `encrypted`, decrypt with qpdf
 * here in the parent and canonicalize the decrypted bytes. A file qpdf cannot
 * decrypt, or one still encrypted afterwards, is unreadable.
 *
 * Worker failures propagate as PdfWorkerError and are never stored: `busy`,
 * `unavailable` and `crashed` may pass, and so may `timeout` and
 * `out_of_memory`, which a loaded host can cause on a file that is fine (an
 * upload's timeout is refused instead, in storage.ts, since nothing depends
 * on it yet). A failed job (a child `fail`, whose text is the child's)
 * propagates as `crashed`. A missing qpdf propagates as QpdfMissingError,
 * unstored, and a full qpdf queue as PdfWorkerError `busy`. A decrypted file
 * over the decrypt cap (decrypt.ts) is unreadable (stored). Exported for the backfill's dry run, which must report what a
 * real run would do without writing.
 */
export async function canonicalizeStored(
  bytes: Uint8Array,
  who: PdfWorkFor & { legacy?: boolean } = {},
): Promise<Canonicalized> {
  const job = who.legacy === true ? runLegacyCanonicalizeJob : runCanonicalizeJob;
  const worker: PdfWorkFor = { caller: who.caller, forSeal: who.forSeal };
  const run = async (input: Uint8Array, ignoreEncryption: boolean): Promise<CanonicalizeResult> => {
    try {
      return await job(input, { ...(ignoreEncryption ? { ignoreEncryption: true } : {}), who: worker });
    } catch (err) {
      // A child `fail` carries the child's text, which no caller may surface.
      throw err instanceof PdfWorkerError ? err : new PdfWorkerError('crashed');
    }
  };
  let result = await run(bytes, true);
  if (!result.ok && result.key === 'encrypted') {
    const { DECRYPTED_OUTPUT_CAP_FACTOR, decryptPdf, QpdfBusyError, QpdfMissingError } = await import('./decrypt');
    let decrypted: Buffer;
    try {
      // Held to the cap upload uses; a larger output is unreadable, like
      // any other file qpdf cannot decrypt.
      decrypted = await decryptPdf(Buffer.from(bytes), {
        maxOutputBytes: getEnv().MAX_UPLOAD_BYTES * DECRYPTED_OUTPUT_CAP_FACTOR,
      });
    } catch (err) {
      // No qpdf is a deployment fault, not a property of the file: not stored.
      if (err instanceof QpdfMissingError) throw err;
      // Nor is a full qpdf queue: it passes like a busy worker.
      if (err instanceof QpdfBusyError) throw new PdfWorkerError('busy');
      return { ok: false, key: 'unreadable_pdf' };
    }
    result = await run(decrypted, false);
  }
  if (result.ok) return result;
  return { ok: false, key: result.key === 'encrypted' ? 'unreadable_pdf' : result.key };
}

/**
 * The canonical copy of one stored document, made now if the row has none.
 *
 * A row with a copy is returned without a job, and a row with a stored
 * refusal throws CanonicalRefusedError without one. Otherwise the original is
 * read and canonicalized; the copy is written to storage and its columns are
 * set only where the row still has none, then the row is read again, so a
 * concurrent caller that won returns, and gets, the winner's values. A
 * refusal is stored the same way and thrown.
 *
 * With `legacy`, the copy is made the version 6 way (`canonicalizeV6`) and
 * recorded as version 6: for the seal of a row that has no copy, stored
 * before canonical copies existed, whose signers were shown the upload
 * itself; a flattened copy would be drawn otherwise. A refusal only the
 * flattener makes (FLATTENER_ONLY_REFUSALS) is then not final: the row is
 * canonicalized the version 6 way instead, so a font or an XFA form never
 * turns an envelope whose signatures are collected into a seal that can
 * never succeed.
 *
 * Throws CanonicalUnavailableError when the row or its original cannot be
 * read, or the copy cannot be written or the row read back (not stored: the
 * file may come back; the database or file-system error's own text never
 * leaves here), PdfWorkerError when the worker is busy, unavailable, crashed,
 * timed out or ran out of memory, and QpdfMissingError when decryption needs
 * a qpdf the deployment lacks (none of these is stored).
 */
export async function ensureCanonicalDocument(
  documentFileId: string,
  options: { forSeal?: boolean; legacy?: boolean } = {},
): Promise<CanonicalDocument> {
  const legacy = options.legacy === true;
  const row = await loadRow(documentFileId);
  // A refusal only the flattener makes is no verdict on a copy made the
  // version 6 way: for that, the row is canonicalized again, and the
  // refusal replaced (conditionally, below) by what that gives.
  const retryRefusal = legacy && row.canonicalRefusal !== null && FLATTENER_ONLY_REFUSALS.has(row.canonicalRefusal as CanonicalRefusalKey);
  const existing = retryRefusal ? null : settled(row);
  if (existing) return existing;

  let original: Buffer;
  try {
    original = await readPdfFromStorage(row.storagePath);
  } catch {
    throw new CanonicalUnavailableError();
  }

  const result = await canonicalizeStored(original, { caller: row.orgId, forSeal: options.forSeal, legacy });
  const unset = { id: row.id, canonicalSha256: null, canonicalRefusal: retryRefusal ? row.canonicalRefusal : null };
  const version = legacy ? COPY_CHECKS_VERSION : CURRENT_CANONICAL_VERSION;
  if (result.ok) {
    let written: Awaited<ReturnType<typeof writeCanonicalPdf>>;
    try {
      written = await writeCanonicalPdf({ orgId: row.orgId, bytes: result.bytes });
    } catch {
      // A full disk or a permissions fault: nothing is stored, and its text
      // (which names paths) goes no further.
      throw new CanonicalUnavailableError();
    }
    await prisma.documentFile.updateMany({
      where: unset,
      data: {
        canonicalStoragePath: written.relativePath,
        canonicalSha256: written.sha256,
        canonicalVersion: version,
        canonicalPageCount: result.pageCount,
        // A copy made the version 6 way passed that canonicalizer's checks, of
        // the revision its job reported (parseLegacyCanonicalizeResult).
        canonicalSealCost: { ...result.sealCost, ...(legacy ? { checksRevision: COPY_CHECKS_REVISION } : {}) },
        ...(retryRefusal ? { canonicalRefusal: null } : {}),
      },
    });
  } else {
    await prisma.documentFile.updateMany({
      where: unset,
      data: { canonicalRefusal: result.key, canonicalVersion: version },
    });
  }

  let reread: Row;
  try {
    reread = await loadRow(documentFileId);
  } catch (err) {
    if (err instanceof CanonicalUnavailableError) throw err;
    throw new CanonicalUnavailableError();
  }
  const stored = settled(reread);
  // Both writes are conditional on an unset row, and nothing clears one.
  if (!stored) throw new CanonicalUnavailableError();
  return stored;
}

/**
 * A stored copy that an earlier canonicalizer wrote and the current copy
 * checks refuse (copy-checks.ts), by the kind of fault. The copy, its
 * sha256 and its row's version stay as they are, for the envelopes that
 * already showed it to a signer; only the verdict is noted beside the seal
 * cost (`StoredCopyCheck`).
 */
export class CanonicalCopyFaultError extends Error {
  constructor(readonly fault: CopyFault) {
    super(`The stored canonical copy does not pass the current checks (${fault})`);
    this.name = 'CanonicalCopyFaultError';
  }
}

/**
 * Run the copy checks on a stored copy, in the worker, and validate the
 * answer here: the child parses the untrusted file, so nothing it sends is
 * taken on trust, and an answer from a worker built with another version of
 * the checks is no answer.
 *
 * That holds for every kind of verdict. A limit the copy is over, or a
 * structure the checks cannot read (`isThrownVerdict`), is answered by the
 * job with its version (pdf-worker/jobs.ts) and thrown from here as the
 * error it is: the only such errors that leave this function, so whoever
 * catches one may record it as this version's verdict. One the job throws
 * instead crossed with no version: a worker of another build threw it,
 * under rules that may not be this version's, so it is no verdict and no
 * limit of the document's. It leaves as a `crashed` worker (noted as a
 * check that gave none, and tried again), never as itself.
 */
async function copyFaultOf(bytes: Buffer, who: PdfWorkFor): Promise<CopyFault | null> {
  let output: unknown;
  try {
    // A view of the bytes read, not a second copy of them.
    output = await runPdfJob(
      'checkCopy',
      { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) },
      { caller: who.caller, forSeal: who.forSeal },
    );
  } catch (err) {
    if (isThrownVerdict(err)) throw new PdfWorkerError('crashed');
    throw err;
  }
  const answer = (typeof output === 'object' && output !== null ? output : {}) as Record<string, unknown>;
  if (answer.version !== COPY_CHECKS_VERSION || answer.checksRevision !== COPY_CHECKS_REVISION) {
    throw new PdfWorkerError(
      'unavailable',
      `The PDF worker runs copy checks version ${String(answer.version)} revision ${String(answer.checksRevision)}, not ${COPY_CHECKS_VERSION} revision ${COPY_CHECKS_REVISION}; rebuild and restart it`,
    );
  }
  if (answer.ok === true) return null;
  if (answer.ok === false && isCopyFault(answer.fault)) return answer.fault;
  if (answer.ok === false) {
    // Rebuilt from its fields, as any error from the worker is: only a real limit or a structure error.
    const thrown = thrownVerdict(answer.error);
    if (thrown) throw thrown;
  }
  throw new Error('The PDF worker gave no verdict on a canonical copy');
}

/** How a check job that started on a copy ended without a verdict. */
type UnfinishedCheck = 'timeout' | 'out_of_memory' | 'crashed';

/**
 * A limit the copy is over, or a structure the checks cannot read: what the
 * checks meet on such a copy, and would meet again on the same bytes
 * under the same settings. A verdict, then, like a fault, and the sender is
 * told which limit by the error itself (lifecycle.ts,
 * envelope-seal-check.ts), so it is kept whole. Only as the job answers it,
 * with its version (`copyFaultOf`).
 */
function isThrownVerdict(err: unknown): err is PdfComplexityError | PdfDecodeLimitError | SealedContentStructureError {
  return err instanceof PdfComplexityError || err instanceof PdfDecodeLimitError || err instanceof SealedContentStructureError;
}

/** The most of a thrown verdict's message that is kept: it is the worker's text, of a file it does not trust. */
const THROWN_VERDICT_MESSAGE_CHARS = 300;

/** A thrown verdict as it is noted: the fields `reviveError` builds the same error from (pdf-worker/errors.ts). */
function thrownVerdictNote(err: Error): SerializedError {
  const serialized = serializeError(err);
  return { ...serialized, message: serialized.message.slice(0, THROWN_VERDICT_MESSAGE_CHARS) };
}

/** The error a noted thrown verdict stands for, or null when the note is not one: nothing in a row is taken on trust. */
function thrownVerdict(note: unknown): Error | null {
  if (!isSerializedError(note)) return null;
  const err = reviveError(note);
  return isThrownVerdict(err) ? err : null;
}

interface UnfinishedNote {
  unfinished: UnfinishedCheck;
  /** Jobs in a row, asked for by a send, a seal or the backfill, that gave no verdict; the last at `at` (ms since the epoch). */
  attempts: number;
  at: number;
  /** The same count for jobs a public form's visitor asked for, kept apart (`ensureCanonicalChecked`). */
  anonymous?: { attempts: number; at: number };
}

/**
 * What the current checks made of an older copy that did not pass them,
 * kept in the row beside the seal cost (as `copyCheck`, where `writtenBy`
 * is kept: the row has no column of its own for it), so that it outlives
 * the process. It counts only while it is of the bytes the row names
 * (`sha256`) and of this version and revision of the checks (`version`,
 * `checksRevision`); a pass needs no
 * such note, since it sets the row's `canonicalVersion`, and writes the
 * seal cost without one.
 *
 *   - `fault`: the checks' verdict. It is the copy's: the same bytes fail
 *     the same version's checks the same way, so it is answered from the
 *     row from then on, with no job.
 *   - `error`: a verdict the job threw (`isThrownVerdict`), answered the
 *     same way, by throwing the same error again.
 *   - `unfinished`: the job started on the copy and gave no verdict
 *     (`attempts` times in a row, last at `at`). That
 *     may be the host's doing or the copy's, and the parent cannot tell
 *     which: a copy that always runs past the time limit looks, each time,
 *     like one checked on a loaded host. So it is neither final nor free
 *     to repeat: one retry may follow at once, and after that the next
 *     job waits, twice as long after each attempt
 *     (`unfinishedCheckWaitMs`).
 */
type CopyCheckNote = { fault: CopyFault } | { error: SerializedError } | UnfinishedNote;
type StoredCopyCheck = { version: number; checksRevision: number; sha256: string } & CopyCheckNote;

/** The wait before a third check job on a copy whose first two gave no verdict; it doubles with each further one. */
export const UNFINISHED_CHECK_WAIT_MS = 5 * 60 * 1000;
/** The longest such wait: a copy no job can finish costs at most one job a day. */
export const UNFINISHED_CHECK_MAX_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * No wait after the first attempt: one job cut short is most often the
 * host's doing, and the retry of a seal that it stopped takes up at once
 * where the attempt left off. A second in a row starts the waits.
 */
function unfinishedCheckWaitMs(attempts: number): number {
  if (attempts < 2) return 0;
  return Math.min(UNFINISHED_CHECK_MAX_WAIT_MS, UNFINISHED_CHECK_WAIT_MS * 2 ** Math.min(attempts - 2, 30));
}

/** The same for a public form's visitor, who is owed no retry at once: the waits start with the first job. */
function anonymousCheckWaitMs(attempts: number): number {
  return attempts < 1 ? 0 : unfinishedCheckWaitMs(attempts + 1);
}

/**
 * How long a check that gave no verdict still has to wait before a job may
 * run again, in ms; 0 when one may run now. A visitor's request waits out
 * both counts, anyone else's only the one that sends and seals advance.
 * Either side of `at`: a clock set back must not make a wait longer than
 * it is.
 */
function unfinishedCheckRemainingMs(note: UnfinishedNote, anonymous: boolean, now: number): number {
  let remaining = unfinishedCheckWaitMs(note.attempts) - Math.abs(now - note.at);
  if (anonymous && note.anonymous) {
    remaining = Math.max(remaining, anonymousCheckWaitMs(note.anonymous.attempts) - Math.abs(now - note.anonymous.at));
  }
  return Math.max(0, remaining);
}

function isUnfinishedCheck(value: unknown): value is UnfinishedCheck {
  return value === 'timeout' || value === 'out_of_memory' || value === 'crashed';
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

type NotedRow = Pick<Row, 'canonicalSha256' | 'canonicalSealCost'>;

/** The row's note of a check that did not pass, if it is of the copy the row names and of this version's checks. */
function storedCopyCheck(row: NotedRow): StoredCopyCheck | null {
  const cost = jsonObject(row.canonicalSealCost);
  if (!cost || !Object.prototype.hasOwnProperty.call(cost, 'copyCheck')) return null;
  const note = jsonObject(cost.copyCheck);
  if (
    !note || note.version !== COPY_CHECKS_VERSION || note.checksRevision !== COPY_CHECKS_REVISION ||
    row.canonicalSha256 === null || note.sha256 !== row.canonicalSha256
  ) {
    return null;
  }
  const { version, checksRevision, sha256 } = note as { version: number; checksRevision: number; sha256: string };
  if (isCopyFault(note.fault)) return { version, checksRevision, sha256, fault: note.fault };
  if (thrownVerdict(note.error)) return { version, checksRevision, sha256, error: note.error as SerializedError };
  if (isUnfinishedCheck(note.unfinished) && isCount(note.attempts) && isCount(note.at)) {
    const visitor = jsonObject(note.anonymous);
    return {
      version, checksRevision, sha256, unfinished: note.unfinished, attempts: note.attempts, at: note.at,
      ...(visitor && isCount(visitor.attempts) && isCount(visitor.at) ? { anonymous: { attempts: visitor.attempts, at: visitor.at } } : {}),
    };
  }
  return null;
}

/** What a noted verdict throws: the fault, or the error the job threw. Null for a note that is no verdict. */
function verdictError(noted: StoredCopyCheck): Error | null {
  if ('fault' in noted) return new CanonicalCopyFaultError(noted.fault);
  if ('error' in noted) return thrownVerdict(noted.error);
  return null;
}

/** How often a note is written again over a row that changed under it, before it is given up (the answer is still given). */
const RECORD_COPY_CHECK_TRIES = 3;

/**
 * Note a check that did not pass on the row that was read, if it still
 * holds the copy that was checked and no pass has been recorded since.
 * Everything else the row keeps beside the seal cost stays (`writtenBy`);
 * the copy's own columns are not written.
 *
 * The row was read before a job that may have run for a minute, so the
 * write is conditional on the seal cost still being what was read: a note
 * another request (or the backfill, in another process) wrote meanwhile is
 * never overwritten unseen. When it has changed the row is read again and
 * the two answers are weighed: a verdict is written over a note that there
 * was none; a check that gave no verdict is not written over a verdict
 * (which is returned, to answer with) unless `retry` asked for the check,
 * nor over another's note of the same kind (one attempt that several
 * requests saw fail counts once). Returns `'passed'` when the copy has
 * been recorded as passing meanwhile, a newer verdict to answer with, or
 * null.
 */
async function recordCopyCheck(
  read: Row,
  note: CopyCheckNote,
  retry: boolean,
): Promise<StoredCopyCheck | 'passed' | null> {
  const { id, canonicalSha256: sha256, canonicalVersion: version } = read;
  if (sha256 === null) return null;
  let cost: Prisma.JsonValue | null = read.canonicalSealCost;
  for (let tries = 0; tries < RECORD_COPY_CHECK_TRIES; tries++) {
    const held = jsonObject(cost);
    // `settled` took the row's seal cost as one: there is always an object to write beside.
    if (!held) return null;
    const written = await prisma.documentFile.updateMany({
      where: { id, canonicalSha256: sha256, canonicalVersion: version, canonicalSealCost: { equals: held as Prisma.InputJsonObject } },
      data: {
        canonicalSealCost: {
          ...held, copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256, ...note },
        } as Prisma.InputJsonObject,
      },
    });
    if (written.count > 0) return null;
    const now = await prisma.documentFile.findUnique({ where: { id }, select: ROW_SELECT });
    // Another copy now, or none: the answer was of bytes the row no longer names.
    if (!now || now.canonicalSha256 !== sha256) return null;
    if (copyChecksCurrent(now)) return 'passed';
    if (now.canonicalVersion !== version) return null;
    const newer = storedCopyCheck(now);
    if ('unfinished' in note && newer) {
      if ('unfinished' in newer) return null;
      if (!retry) return newer;
    }
    cost = now.canonicalSealCost;
  }
  return null;
}

/**
 * How a failed check is noted, or null when nothing is: a busy or
 * unavailable worker (or one built with another version of the checks)
 * never started on the copy, and a copy that could not be read may come
 * back. A job that started and timed out, ran out of memory or crashed is
 * noted as that; any other error the job itself threw (a file pdf-lib
 * cannot load, a check the process could not give memory to) or an answer
 * that is no verdict, as `crashed`, as `canonicalizeStored` reports one.
 * (A limit or a structure error is a verdict, not this: `isThrownVerdict`.)
 */
function unfinishedCheckOf(err: unknown): UnfinishedCheck | null {
  if (err instanceof PdfWorkerError) return isUnfinishedCheck(err.reason) ? err.reason : null;
  if (err instanceof CanonicalUnavailableError) return null;
  return 'crashed';
}

/** The note of one more job that gave no verdict, counted to whoever asked for it. */
function unfinishedNote(noted: StoredCopyCheck | null, unfinished: UnfinishedCheck, anonymous: boolean, at: number): UnfinishedNote {
  const before = noted && 'unfinished' in noted ? noted : null;
  if (!anonymous) {
    return { unfinished, attempts: (before?.attempts ?? 0) + 1, at, ...(before?.anonymous ? { anonymous: before.anonymous } : {}) };
  }
  return {
    unfinished,
    attempts: before?.attempts ?? 0,
    at: before?.at ?? at,
    anonymous: { attempts: (before?.anonymous?.attempts ?? 0) + 1, at },
  };
}

// The checks in flight, by stored copy. Shared through globalThis, like the
// worker's slots (pdf-worker/runner.ts): Next can hold several instances of
// this module, and one check per copy is a process-wide rule.
const CHECKS = Symbol.for('docuridge.canonicalCopyChecks');
const checksInFlight = ((globalThis as Record<symbol, unknown>)[CHECKS] ??= new Map()) as Map<string, Promise<CopyFault | null>>;

/**
 * Read one stored copy and run the check job on it, with its bytes counted
 * against the process-wide budget on PDF bytes held in memory
 * (resident-bytes.ts) from before they are read until the job has
 * answered: the most a copy may be (PDF_MAX_SEAL_BYTES) is reserved first,
 * then what was read. A reservation that does not fit within
 * PDF_WORKER_QUEUE_MS is `busy`, like a worker with no free slot, and
 * nothing is read. (The job's own copy of the bytes exists only while the
 * job holds one of the worker's slots, as for every other job.)
 */
async function checkStoredCopyHeld(doc: CanonicalDocument, who: PdfWorkFor): Promise<CopyFault | null> {
  let lease: Awaited<ReturnType<typeof reserveResidentBytes>>;
  try {
    lease = await reserveResidentBytes(getPdfSealLimits().maxSealBytes, pdfWorkerQueueMs(), who);
  } catch (err) {
    if (err instanceof ResidentBytesBusyError) throw new PdfWorkerError('busy');
    throw err;
  }
  try {
    const bytes = await readCanonicalPdf(doc);
    lease.resize(bytes.byteLength);
    return await copyFaultOf(bytes, who);
  } finally {
    lease.release();
  }
}

/**
 * The canonical copy of one stored document, made now if the row has none
 * (`ensureCanonicalDocument`), and known to pass the current copy checks.
 *
 * The current copy checks are the draw-alike checks of COPY_CHECKS_VERSION
 * (6) at COPY_CHECKS_REVISION. A flattened copy (version 7) is not held to
 * them: it is our own shape, checked as such at upload and at the seal. A
 * copy whose row records that revision passed them, on these bytes
 * (`copyChecksCurrent`). Any other copy (one an earlier canonicalizer wrote,
 * or one version 6 wrote or checked under an earlier revision of its checks)
 * is held to them at the seal, which comes after the last signer has signed:
 * too late to find out that it fails, and a seal of several such copies ran
 * every check on every one of them inside one job's time. So such a copy is
 * checked here, once, in a job of its own: when an envelope that holds it
 * is sent, and before one that was already sent is sealed. One that passes
 * has its row's `canonicalVersion` set to COPY_CHECKS_VERSION and
 * COPY_CHECKS_REVISION recorded beside its seal cost, which together say
 * "these bytes passed those checks", whether version 6 wrote them or read
 * them (never CURRENT_CANONICAL_VERSION, which would make the copy a
 * flattened one to the seal): the seal then takes the copy as checked, and
 * no later send or seal runs the job again until the revision is raised. Which version wrote them is kept beside it
 * (`canonicalWriterVersion`), for the backfill. The copy itself is never changed (its sha256
 * is what was shown to signers). One that fails throws
 * `CanonicalCopyFaultError`.
 *
 * A copy that fails is checked once as well. Anyone who can send an
 * envelope that holds it, or post a public form made from a template that
 * does, asks for this check again with every request, so the verdict is
 * noted in the row (`StoredCopyCheck`; the copy, its sha256 and
 * `canonicalVersion` are left as they are) and the next request is answered
 * from it with no job and without reading the copy. A job that started and
 * gave no verdict (a timeout, out of memory, a crash, an error of the job's
 * own) is noted too. It may be tried once more at once; after a second
 * such attempt in a row it is not run again until a wait has passed (5
 * minutes, doubling with each further attempt, up to a day): a copy that
 * no job can finish would otherwise hold a worker slot for the whole time
 * limit on every request. Within the wait no job runs and
 * `CanonicalCheckDeferredError` is thrown: a `PdfWorkerError` of the same
 * reason that also says when a job may next run, so the sender is told
 * that the check is waiting and not that the document is at fault.
 * A limit the copy is over, or a structure the checks cannot read, is the
 * job's verdict as a fault is (`isThrownVerdict`): the error is noted whole
 * and thrown again as itself, with no job and no wait, so every retry
 * names the same limit.
 * `retry` (the backfill's `--recheck`, an operator's own run) checks
 * again whatever is noted: a verdict or a limit may depend on a setting
 * that has since been changed. A busy or unavailable worker is never
 * noted.
 *
 * `anonymous` is a request made by a public form's visitor, who acts as
 * the template's owner without being anyone. The template's row is shared
 * with envelopes already signed, whose seals wait on the same note, so a
 * visitor's jobs that give no verdict are counted apart: they never move
 * the count or the time that sends and seals wait on. A visitor waits on
 * both counts, from the first such job on (no retry at once), and is
 * told, and has recorded, a verdict like anyone.
 *
 * The note is written only over the row as it was read, or with what
 * another request wrote meanwhile taken into account (`recordCopyCheck`):
 * a check that gave no verdict never replaces a verdict, and is answered
 * with it.
 *
 * At most one check of a stored copy runs at a time in this process.
 * Requests that ask while one runs wait for its answer and take it, each
 * recording it on its own row: they read nothing and start no job, so a
 * burst of them holds one copy's bytes (`checkStoredCopyHeld`), not one
 * per request.
 *
 * `rechecked` says the copy passed checks run for this call. Throws what
 * `ensureCanonicalDocument` throws, `CanonicalIntegrityError` when the copy
 * is not the bytes its row names, and `PdfWorkerError` when the check job
 * could not run (`busy` also when the process holds too many PDF bytes to
 * read the copy) or gave no verdict.
 */
export async function ensureCanonicalChecked(
  documentFileId: string,
  options: { record?: boolean; retry?: boolean; anonymous?: boolean; forSeal?: boolean; legacy?: boolean } = {},
): Promise<{ document: CanonicalDocument; rechecked: boolean }> {
  const row = await loadRow(documentFileId);
  const legacy = options.legacy === true;
  const flattenerRefusal = legacy && row.canonicalRefusal !== null && FLATTENER_ONLY_REFUSALS.has(row.canonicalRefusal as CanonicalRefusalKey);
  const existing = flattenerRefusal ? null : settled(row);
  // No copy yet: the one made now is this version's own (the version 6
  // way, with `legacy`: see ensureCanonicalDocument).
  if (!existing) return { document: await ensureCanonicalDocument(documentFileId, { forSeal: options.forSeal, legacy }), rechecked: false };
  if (copyChecksCurrent(row)) return { document: existing, rechecked: false };
  const retry = options.retry === true;
  const anonymous = options.anonymous === true && !retry;
  const noted = storedCopyCheck(row);
  if (noted && !retry) {
    const verdict = verdictError(noted);
    if (verdict) throw verdict;
    if ('unfinished' in noted) {
      const now = Date.now();
      const remaining = unfinishedCheckRemainingMs(noted, anonymous, now);
      if (remaining > 0) throw new CanonicalCheckDeferredError(noted.unfinished, now + remaining);
    }
  }
  // A dry run of the backfill asks for the verdict alone (`record: false`).
  const record = options.record !== false;

  // By the file and the bytes it must hold: rows that name one copy share its check.
  const key = `${existing.storagePath}\n${existing.sha256}`;
  let check = checksInFlight.get(key);
  const started = !check;
  if (!check) {
    check = checkStoredCopyHeld(existing, { caller: row.orgId, forSeal: options.forSeal });
    checksInFlight.set(key, check);
  }
  try {
    let fault: CopyFault | null;
    try {
      fault = await check;
    } catch (err) {
      if (!record) throw err;
      if (isThrownVerdict(err)) {
        await recordCopyCheck(row, { error: thrownVerdictNote(err) }, retry);
        throw err;
      }
      const unfinished = unfinishedCheckOf(err);
      if (unfinished) {
        const newer = await recordCopyCheck(row, unfinishedNote(noted, unfinished, anonymous, Date.now()), retry);
        // These same bytes, recorded meanwhile as passing this version's checks.
        if (newer === 'passed') return { document: existing, rechecked: true };
        // Or as failing them: the verdict answers, not the job that gave none.
        const verdict = newer && verdictError(newer);
        if (verdict) throw verdict;
      }
      throw err;
    }
    if (fault) {
      if (record) await recordCopyCheck(row, { fault }, retry);
      throw new CanonicalCopyFaultError(fault);
    }
    // Only the row that was read, holding the copy that was checked. The
    // version that wrote the copy stays on record (`canonicalWriterVersion`).
    if (record) {
      await prisma.documentFile.updateMany({
        where: { id: row.id, canonicalSha256: existing.sha256, canonicalVersion: row.canonicalVersion },
        data: {
          canonicalVersion: COPY_CHECKS_VERSION,
          canonicalSealCost: { ...existing.sealCost, writtenBy: canonicalWriterVersion(row), checksRevision: COPY_CHECKS_REVISION },
        },
      });
    }
    return { document: existing, rechecked: true };
  } finally {
    // Kept until the request that started it has recorded the answer, so
    // one that reads the row just as the job ends shares it too.
    if (started && checksInFlight.get(key) === check) checksInFlight.delete(key);
  }
}

/** `ensureCanonicalDocument` for each envelope item, one at a time, in item order. */
export async function ensureEnvelopeCanonical(
  items: ReadonlyArray<{ title: string; documentFileId: string }>,
): Promise<CanonicalDocument[]> {
  const docs: CanonicalDocument[] = [];
  for (const item of items) docs.push(await ensureCanonicalDocument(item.documentFileId));
  return docs;
}
