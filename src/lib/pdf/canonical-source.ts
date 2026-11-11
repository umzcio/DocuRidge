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
import { PdfWorkerError, runPdfJob } from '../pdf-worker/runner';
import { isCopyFault, type CopyFault } from './copy-fault';
import { CANONICAL_REFUSAL_MESSAGES, type CanonicalRefusalKey, type CanonicalizeResult } from './canonical-result';
import type { PdfSealCost } from './seal-limits';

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
 * checks refuse (copy-checks.ts), by the kind of fault. Nothing is stored:
 * the copy and its row stay as they are, for the envelopes that already
 * showed it to a signer.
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
async function copyFaultOf(bytes: Uint8Array): Promise<CopyFault | null> {
  const output: unknown = await runPdfJob('checkCopy', { bytes: new Uint8Array(bytes) });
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
 * `CanonicalCopyFaultError`, and nothing is stored.
 *
 * `rechecked` says the checks were run now. Throws what
 * `ensureCanonicalDocument` throws, `CanonicalIntegrityError` when the copy
 * is not the bytes its row names, and `PdfWorkerError` when the check job
 * could not run or ran out of time (nothing is stored then either).
 */
export async function ensureCanonicalChecked(
  documentFileId: string,
  options: { record?: boolean } = {},
): Promise<{ document: CanonicalDocument; rechecked: boolean }> {
  const row = await loadRow(documentFileId);
  const existing = settled(row);
  // No copy yet: the one made now is this version's own.
  if (!existing) return { document: await ensureCanonicalDocument(documentFileId), rechecked: false };
  if (row.canonicalVersion === CURRENT_CANONICAL_VERSION) return { document: existing, rechecked: false };
  const fault = await copyFaultOf(await readCanonicalPdf(existing));
  if (fault) throw new CanonicalCopyFaultError(fault);
  // Only the row that was read, holding the copy that was checked. A dry
  // run of the backfill asks for the verdict alone (`record: false`). The
  // version that wrote the copy stays on record (`canonicalWriterVersion`).
  if (options.record !== false) {
    await prisma.documentFile.updateMany({
      where: { id: row.id, canonicalSha256: existing.sha256, canonicalVersion: row.canonicalVersion },
      data: {
        canonicalVersion: CURRENT_CANONICAL_VERSION,
        canonicalSealCost: { ...existing.sealCost, writtenBy: canonicalWriterVersion(row) },
      },
    });
  }
  return { document: existing, rechecked: true };
}

/** `ensureCanonicalDocument` for each envelope item, one at a time, in item order. */
export async function ensureEnvelopeCanonical(
  items: ReadonlyArray<{ title: string; documentFileId: string }>,
): Promise<CanonicalDocument[]> {
  const docs: CanonicalDocument[] = [];
  for (const item of items) docs.push(await ensureCanonicalDocument(item.documentFileId));
  return docs;
}
