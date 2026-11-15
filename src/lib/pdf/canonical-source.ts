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
  writeCanonicalPdf,
} from '../storage';
import { PdfWorkerError, pdfWorkerQueueMs, runPdfJob } from '../pdf-worker/runner';
import { ResidentBytesBusyError, reserveResidentBytes } from '../resident-bytes';
import { isCopyFault, type CopyFault } from './copy-fault';
import { CANONICAL_REFUSAL_MESSAGES, type CanonicalRefusalKey, type CanonicalizeResult } from './canonical-result';
import { getPdfSealLimits, type PdfSealCost } from './seal-limits';

// The canonicalizer version, defined beside the check that the worker
// reports it (canonical-result.ts).
import { CURRENT_CANONICAL_VERSION } from './canonical-result';
export { CURRENT_CANONICAL_VERSION };

export interface CanonicalDocument {
  documentFileId: string;
  /** `<orgId>/canonical/<sha256>.pdf`, under UPLOADS_DIR. */
  storagePath: string;
  sha256: string;
  pageCount: number;
  sealCost: PdfSealCost;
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
export async function canonicalizeStored(bytes: Uint8Array): Promise<Canonicalized> {
  const run = async (input: Uint8Array, ignoreEncryption: boolean): Promise<CanonicalizeResult> => {
    try {
      return await runCanonicalizeJob(input, ignoreEncryption ? { ignoreEncryption: true } : {});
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
 * Throws CanonicalUnavailableError when the row or its original cannot be
 * read, or the copy cannot be written or the row read back (not stored: the
 * file may come back; the database or file-system error's own text never
 * leaves here), PdfWorkerError when the worker is busy, unavailable, crashed,
 * timed out or ran out of memory, and QpdfMissingError when decryption needs
 * a qpdf the deployment lacks (none of these is stored).
 */
export async function ensureCanonicalDocument(documentFileId: string): Promise<CanonicalDocument> {
  const row = await loadRow(documentFileId);
  const existing = settled(row);
  if (existing) return existing;

  let original: Buffer;
  try {
    original = await readPdfFromStorage(row.storagePath);
  } catch {
    throw new CanonicalUnavailableError();
  }

  const result = await canonicalizeStored(original);
  const unset = { id: row.id, canonicalSha256: null, canonicalRefusal: null };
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
        canonicalVersion: CURRENT_CANONICAL_VERSION,
        canonicalPageCount: result.pageCount,
        canonicalSealCost: { ...result.sealCost },
      },
    });
  } else {
    await prisma.documentFile.updateMany({
      where: unset,
      data: { canonicalRefusal: result.key, canonicalVersion: CURRENT_CANONICAL_VERSION },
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
 */
async function copyFaultOf(bytes: Buffer): Promise<CopyFault | null> {
  // A view of the bytes read, not a second copy of them.
  const output: unknown = await runPdfJob('checkCopy', { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
  const answer = (typeof output === 'object' && output !== null ? output : {}) as Record<string, unknown>;
  if (answer.version !== CURRENT_CANONICAL_VERSION) {
    throw new PdfWorkerError(
      'unavailable',
      `The PDF worker runs canonicalizer version ${String(answer.version)}, not ${CURRENT_CANONICAL_VERSION}; rebuild and restart it`,
    );
  }
  if (answer.ok === true) return null;
  if (answer.ok === false && isCopyFault(answer.fault)) return answer.fault;
  throw new Error('The PDF worker gave no verdict on a canonical copy');
}

/** How a check job that started on a copy ended without a verdict. */
type UnfinishedCheck = 'timeout' | 'out_of_memory' | 'crashed';

/**
 * What the current checks made of an older copy that did not pass them,
 * kept in the row beside the seal cost (as `copyCheck`, where `writtenBy`
 * is kept: the row has no column of its own for it), so that it outlives
 * the process. It counts only while it is of the bytes the row names
 * (`sha256`) and of this version's checks (`version`); a pass needs no
 * such note, since it sets the row's `canonicalVersion`, and writes the
 * seal cost without one.
 *
 *   - `fault`: the checks' verdict. It is the copy's: the same bytes fail
 *     the same version's checks the same way, so it is answered from the
 *     row from then on, with no job.
 *   - `unfinished`: the job started on the copy and gave no verdict
 *     (`attempts` times in a row, last at `at`, ms since the epoch). That
 *     may be the host's doing or the copy's, and the parent cannot tell
 *     which: a copy that always runs past the time limit looks, each time,
 *     like one checked on a loaded host. So it is neither final nor free
 *     to repeat: one retry may follow at once, and after that the next
 *     job waits, twice as long after each attempt
 *     (`unfinishedCheckWaitMs`).
 */
type StoredCopyCheck =
  | { version: number; sha256: string; fault: CopyFault }
  | { version: number; sha256: string; unfinished: UnfinishedCheck; attempts: number; at: number };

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

function isUnfinishedCheck(value: unknown): value is UnfinishedCheck {
  return value === 'timeout' || value === 'out_of_memory' || value === 'crashed';
}

function jsonObject(value: Prisma.JsonValue | null): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The row's note of a check that did not pass, if it is of the copy the row names and of this version's checks. */
function storedCopyCheck(row: Row): StoredCopyCheck | null {
  const cost = jsonObject(row.canonicalSealCost);
  if (!cost || !Object.prototype.hasOwnProperty.call(cost, 'copyCheck')) return null;
  const note = jsonObject(cost.copyCheck as Prisma.JsonValue);
  if (!note || note.version !== CURRENT_CANONICAL_VERSION || row.canonicalSha256 === null || note.sha256 !== row.canonicalSha256) {
    return null;
  }
  const { version, sha256 } = note as { version: number; sha256: string };
  if (isCopyFault(note.fault)) return { version, sha256, fault: note.fault };
  if (isUnfinishedCheck(note.unfinished) && isCount(note.attempts) && note.attempts >= 1 && isCount(note.at)) {
    return { version, sha256, unfinished: note.unfinished, attempts: note.attempts, at: note.at };
  }
  return null;
}

/**
 * Note a check that did not pass on the row that was read, if it still
 * holds the copy that was checked and no pass has been recorded since.
 * Everything else the row keeps beside the seal cost stays (`writtenBy`);
 * the copy's own columns are not written.
 */
async function recordCopyCheck(
  row: Row,
  note: { fault: CopyFault } | { unfinished: UnfinishedCheck; attempts: number; at: number },
): Promise<void> {
  if (row.canonicalSha256 === null) return;
  const copyCheck = { version: CURRENT_CANONICAL_VERSION, sha256: row.canonicalSha256, ...note };
  await prisma.documentFile.updateMany({
    where: { id: row.id, canonicalSha256: row.canonicalSha256, canonicalVersion: row.canonicalVersion },
    data: { canonicalSealCost: { ...(jsonObject(row.canonicalSealCost) ?? {}), copyCheck } as Prisma.InputJsonObject },
  });
}

/**
 * How a failed check is noted, or null when nothing is: a busy or
 * unavailable worker (or one built with another version of the checks)
 * never started on the copy, and a copy that could not be read may come
 * back. A job that started and timed out, ran out of memory or crashed is
 * noted as that; an error the job itself threw (a decode or complexity
 * limit, a file pdf-lib cannot load) or an answer that is no verdict, as
 * `crashed`, as `canonicalizeStored` reports one.
 */
function unfinishedCheckOf(err: unknown): UnfinishedCheck | null {
  if (err instanceof PdfWorkerError) return isUnfinishedCheck(err.reason) ? err.reason : null;
  if (err instanceof CanonicalUnavailableError) return null;
  return 'crashed';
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
async function checkStoredCopyHeld(doc: CanonicalDocument): Promise<CopyFault | null> {
  let lease: Awaited<ReturnType<typeof reserveResidentBytes>>;
  try {
    lease = await reserveResidentBytes(getPdfSealLimits().maxSealBytes, pdfWorkerQueueMs());
  } catch (err) {
    if (err instanceof ResidentBytesBusyError) throw new PdfWorkerError('busy');
    throw err;
  }
  try {
    const bytes = await readCanonicalPdf(doc);
    lease.resize(bytes.byteLength);
    return await copyFaultOf(bytes);
  } finally {
    lease.release();
  }
}

/**
 * The canonical copy of one stored document, made now if the row has none
 * (`ensureCanonicalDocument`), and known to pass the current copy checks.
 *
 * A copy the current canonicalizer wrote passed them when it was written.
 * A copy an earlier one wrote is held to them at the seal, which comes
 * after the last signer has signed: too late to find out that it fails, and
 * a seal of several such copies ran every check on every one of them inside
 * one job's time. So such a copy is checked here, once, in a job of its
 * own: when an envelope that holds it is sent, and before one that was
 * already sent is sealed. One that passes has its row's `canonicalVersion`
 * set to the current version, which now says "these bytes passed this
 * version's checks", whether that version wrote them or read them: the seal
 * then takes the copy as checked, as it takes a new one, and no later send
 * or seal runs the job again. Which version wrote them is kept beside it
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
 * limit on every request. Within the wait the same `PdfWorkerError` is
 * thrown.
 * `retry` (the backfill's `--recheck`, an operator's own run) checks
 * again whatever is noted: a verdict or a limit may depend on a setting
 * that has since been changed. A busy or unavailable worker is never
 * noted.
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
  options: { record?: boolean; retry?: boolean } = {},
): Promise<{ document: CanonicalDocument; rechecked: boolean }> {
  const row = await loadRow(documentFileId);
  const existing = settled(row);
  // No copy yet: the one made now is this version's own.
  if (!existing) return { document: await ensureCanonicalDocument(documentFileId), rechecked: false };
  if (row.canonicalVersion === CURRENT_CANONICAL_VERSION) return { document: existing, rechecked: false };
  const noted = storedCopyCheck(row);
  if (noted && !options.retry) {
    if ('fault' in noted) throw new CanonicalCopyFaultError(noted.fault);
    // Either side of `at`: a clock set back must not make the wait longer than it is.
    if (Math.abs(Date.now() - noted.at) < unfinishedCheckWaitMs(noted.attempts)) throw new PdfWorkerError(noted.unfinished);
  }
  // A dry run of the backfill asks for the verdict alone (`record: false`).
  const record = options.record !== false;

  // By the file and the bytes it must hold: rows that name one copy share its check.
  const key = `${existing.storagePath}\n${existing.sha256}`;
  let check = checksInFlight.get(key);
  const started = !check;
  if (!check) {
    check = checkStoredCopyHeld(existing);
    checksInFlight.set(key, check);
  }
  try {
    let fault: CopyFault | null;
    try {
      fault = await check;
    } catch (err) {
      const unfinished = unfinishedCheckOf(err);
      if (unfinished && record) {
        const attempts = (noted && 'unfinished' in noted ? noted.attempts : 0) + 1;
        await recordCopyCheck(row, { unfinished, attempts, at: Date.now() });
      }
      throw err;
    }
    if (fault) {
      if (record) await recordCopyCheck(row, { fault });
      throw new CanonicalCopyFaultError(fault);
    }
    // Only the row that was read, holding the copy that was checked. The
    // version that wrote the copy stays on record (`canonicalWriterVersion`).
    if (record) {
      await prisma.documentFile.updateMany({
        where: { id: row.id, canonicalSha256: existing.sha256, canonicalVersion: row.canonicalVersion },
        data: {
          canonicalVersion: CURRENT_CANONICAL_VERSION,
          canonicalSealCost: { ...existing.sealCost, writtenBy: canonicalWriterVersion(row) },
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
