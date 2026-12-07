import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { getEnv } from './env';
import { toSingleLineText } from './storable-text';
import {
  CANONICAL_REFUSAL_MESSAGES,
  canonicalRefusalUploadCode,
  parseCanonicalizeResult,
  parseLegacyCanonicalizeResult,
  type CanonicalizeResult,
} from './pdf/canonical-result';
import { getPdfSealLimits, type PdfSealCost } from './pdf/seal-limits';
import { PdfWorkerError, pdfUploadJobTimeoutMs, pdfWorkerQueueMs, runPdfJob } from './pdf-worker/runner';
import type { RequestDeadline } from './request-deadline';
import { ResidentBytesBusyError, reserveResidentBytes, type PdfWorkFor, type ResidentBytesGroup } from './resident-bytes';
import { StorageFullError, admitStorageWrite, noteRemoved } from './storage-quota';
import { pinStoredPaths } from './storage-pins';

/**
 * Local-FS storage for uploaded PDFs and sealed outputs. Phase 2 wires this
 * into the upload flow; later phases can swap to S3 by replacing this module
 * (consumers depend only on the exported helpers).
 *
 * Paths are constructed as <root>/<orgId>/<sha256>.<ext> — a content-addressed
 * layout, so the same file is never stored twice and the path traversal
 * surface is bounded.
 */

export interface StoredFile {
  storagePath: string;   // absolute path on disk
  relativePath: string;  // org-scoped relative path stored in DB
  sizeBytes: number;
  sha256: string;
  mimeType: string;
}

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46]); // %PDF

/**
 * Sniff the magic bytes to confirm a buffer is actually a PDF. Header may
 * include a few leading whitespace bytes; we tolerate up to 1024 bytes
 * before the marker (per RFC 8118).
 */
export function sniffPdf(buffer: Buffer): boolean {
  const idx = buffer.indexOf(PDF_MAGIC);
  return idx >= 0 && idx < 1024;
}

/**
 * Run the canonicalize job and validate its answer in the parent. A failure
 * of the worker itself rejects with PdfWorkerError (callers map the reason).
 * `who`: the organisation the document belongs to, which the job's turn for
 * a worker goes by (pdf-worker/runner.ts).
 */
export async function runCanonicalizeJob(
  bytes: Uint8Array,
  opts: { ignoreEncryption?: boolean; who?: PdfWorkFor; queueMs?: number; timeoutMs?: number } = {},
): Promise<CanonicalizeResult> {
  return parseCanonicalizeResult(
    await runPdfJob(
      'canonicalize',
      {
        bytes: new Uint8Array(bytes),
        ...(opts.ignoreEncryption ? { ignoreEncryption: true } : {}),
      },
      {
        caller: opts.who?.caller,
        forSeal: opts.who?.forSeal,
        ...(opts.queueMs !== undefined ? { queueMs: opts.queueMs } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      },
    ),
  );
}

/**
 * Run the version 6 canonicalize job (`canonicalizeV6`) and validate its
 * answer: only for a row that reaches its seal with no copy
 * (canonical-source.ts).
 */
export async function runLegacyCanonicalizeJob(
  bytes: Uint8Array,
  opts: { ignoreEncryption?: boolean; who?: PdfWorkFor } = {},
): Promise<CanonicalizeResult> {
  return parseLegacyCanonicalizeResult(
    await runPdfJob(
      'canonicalizeV6',
      {
        bytes: new Uint8Array(bytes),
        ...(opts.ignoreEncryption ? { ignoreEncryption: true } : {}),
      },
      { caller: opts.who?.caller, forSeal: opts.who?.forSeal },
    ),
  );
}

export const BUSY_MESSAGE = 'DocuRidge is busy processing other documents. Try again in a minute.';
/**
 * The request's overall time limit (request-deadline.ts) passed, or cut a job
 * short, before its documents were ready: not a verdict on any document.
 */
export const OUT_OF_TIME_MESSAGE =
  'DocuRidge ran out of time preparing your documents. Try again in a minute, or send fewer documents at once.';

/**
 * Run the canonicalize job; a worker failure becomes the matching upload
 * refusal. With a `deadline`, the wait for a worker and the job's time limit
 * are cut to the time the request has left, and a job that runs out of time
 * only because of that cut is refused as out of time, not as too complex.
 */
export async function canonicalizeInWorker(
  bytes: Uint8Array,
  opts: { ignoreEncryption?: boolean; who?: PdfWorkFor; deadline?: RequestDeadline } = {},
): Promise<CanonicalizeResult> {
  const { deadline, ...job } = opts;
  if (deadline?.expired()) throw new UploadValidationError('busy', OUT_OF_TIME_MESSAGE);
  const jobLimit = pdfUploadJobTimeoutMs();
  const timeoutMs = deadline?.clamp(jobLimit);
  try {
    return await runCanonicalizeJob(bytes, {
      ...job,
      ...(deadline ? { queueMs: deadline.clamp(pdfWorkerQueueMs()), timeoutMs } : {}),
    });
  } catch (err) {
    if (err instanceof PdfWorkerError) {
      if (err.reason === 'busy' || err.reason === 'unavailable') {
        throw new UploadValidationError('busy', BUSY_MESSAGE);
      }
      if (err.reason === 'timeout' && timeoutMs !== undefined && timeoutMs < jobLimit) {
        throw new UploadValidationError('busy', OUT_OF_TIME_MESSAGE);
      }
      return { ok: false, key: 'pdf_too_complex' };
    }
    // The job itself failed (a child `fail`). Its message is the child's, so
    // it is never shown: the upload gets the fixed unreadable text.
    return { ok: false, key: 'unreadable_pdf' };
  }
}

export interface StoredCanonical {
  /** `<orgId>/canonical/<sha256>.pdf` */
  relativePath: string;
  sha256: string;
  pageCount: number;
  sealCost: PdfSealCost;
}

/** An upload that passed every check, with its canonical copy, before anything is stored. */
export interface PreparedUpload {
  /** The bytes to store as the original: the upload, or its qpdf-decrypted copy. */
  buffer: Buffer;
  canonical: {
    bytes: Uint8Array;
    /** sha256 of `bytes`, computed here, as writeCanonicalPdf names the file. */
    sha256: string;
    pageCount: number;
    sealCost: PdfSealCost;
  };
  /**
   * Give back this upload's share of the process-wide budget on PDF bytes
   * held in memory (resident-bytes.ts): its canonical copy, plus its
   * decrypted copy if it had one. Call it once those bytes are stored or
   * dropped, on every path; it is idempotent.
   */
  release(): void;
}

/**
 * Validate an uploaded PDF and make its canonical copy, storing nothing. The
 * one pipeline behind both saving an upload and showing a sender, before
 * they save it, the canonical copy it will store (the canonicalizer is
 * deterministic, so the same upload gives the same copy). Throws
 * UploadValidationError with the message a sender is shown.
 *
 * The bytes it returns count against the process-wide resident-bytes budget
 * until the caller calls `release()`. Before the job runs, the most it can
 * return (PDF_MAX_SEAL_BYTES) is reserved; a reservation that does not fit
 * within PDF_WORKER_QUEUE_MS is refused as busy. A refusal or error releases
 * the reservation before it is thrown. A caller that holds several copies at
 * once passes its `group` (reserved up front), so it never waits here while
 * holding the others. `orgId`: the uploader's organisation, which the
 * reservation and the job's turn for a worker are counted under. `deadline`:
 * the request's overall time limit, to which every wait and job here is cut
 * (a refusal for running out of it has code `busy` and OUT_OF_TIME_MESSAGE).
 */
export async function prepareUploadedPdf(
  buffer: Buffer,
  opts: { group?: ResidentBytesGroup; orgId?: string; deadline?: RequestDeadline } = {},
): Promise<PreparedUpload> {
  const env = getEnv();
  if (!sniffPdf(buffer)) {
    throw new UploadValidationError('not_pdf', 'File does not look like a PDF.');
  }
  if (buffer.length > env.MAX_UPLOAD_BYTES) {
    throw new UploadValidationError(
      'too_large',
      `File exceeds size limit of ${buffer.length}B vs cap ${env.MAX_UPLOAD_BYTES}B.`,
    );
  }
  const maxCanonicalBytes = getPdfSealLimits().maxSealBytes;
  const who: PdfWorkFor = { caller: opts.orgId };
  const { deadline } = opts;
  if (deadline?.expired()) throw new UploadValidationError('busy', OUT_OF_TIME_MESSAGE);
  let lease: Awaited<ReturnType<typeof reserveResidentBytes>>;
  try {
    lease = opts.group
      ? opts.group.lease(maxCanonicalBytes)
      : await reserveResidentBytes(maxCanonicalBytes, deadline?.clamp(pdfWorkerQueueMs()) ?? pdfWorkerQueueMs(), who);
  } catch (err) {
    if (err instanceof ResidentBytesBusyError) throw new UploadValidationError('busy', BUSY_MESSAGE);
    throw err;
  }
  try {
    const prepared = await prepareHeld(buffer, who, deadline, (decrypted) => lease.resize(maxCanonicalBytes + decrypted.byteLength));
    lease.resize(
      prepared.canonical.bytes.byteLength + (prepared.buffer === buffer ? 0 : prepared.buffer.byteLength),
    );
    return { ...prepared, release: () => lease.release() };
  } catch (err) {
    lease.release();
    throw err;
  }
}

/** `prepareUploadedPdf` under its reservation; `onDecrypted` counts a decrypted copy as soon as it exists. */
async function prepareHeld(
  buffer: Buffer,
  who: PdfWorkFor,
  deadline: RequestDeadline | undefined,
  onDecrypted: (decrypted: Buffer) => void,
): Promise<Omit<PreparedUpload, 'release'>> {
  const env = getEnv();
  // Canonicalization (parse under the decode ceilings, apply the source
  // policy, flatten the form, lay the pages out as the seal does, measure the
  // seal cost) runs in the PDF worker: a disposable, capped child process.
  //
  // Encryption: the job refuses any encrypted source, since pdf-lib parses one
  // but never decrypts its strings and streams, and a canonical file copied
  // from them would be noise. When it reports `encrypted`, hand the bytes to
  // qpdf here in the parent, which actually decrypts (owner-password PDFs
  // decrypt with no password; user-password PDFs throw QpdfPasswordError),
  // then canonicalize the decrypted bytes in a second job. The decrypted bytes
  // are capped (measured before they are read) at DECRYPTED_OUTPUT_CAP_FACTOR
  // times the upload cap: decryption leaves object streams uncompressed.
  let workingBuffer = buffer;
  let result = await canonicalizeInWorker(buffer, { who, deadline });
  if (!result.ok && result.key === 'encrypted') {
    const {
      DECRYPTED_OUTPUT_CAP_FACTOR,
      QPDF_QUEUE_MS,
      QPDF_TIMEOUT_MS,
      decryptPdf,
      QpdfBusyError,
      QpdfOutputTooLargeError,
      QpdfPasswordError,
    } = await import('./pdf/decrypt');
    const maxOutputBytes = env.MAX_UPLOAD_BYTES * DECRYPTED_OUTPUT_CAP_FACTOR;
    if (deadline?.expired()) throw new UploadValidationError('busy', OUT_OF_TIME_MESSAGE);
    const qpdfTimeoutMs = deadline?.clamp(QPDF_TIMEOUT_MS) ?? QPDF_TIMEOUT_MS;
    try {
      workingBuffer = await decryptPdf(buffer, {
        maxOutputBytes,
        ...(deadline ? { queueMs: deadline.clamp(QPDF_QUEUE_MS), timeoutMs: qpdfTimeoutMs } : {}),
      });
    } catch (decryptErr) {
      if (decryptErr instanceof QpdfPasswordError) {
        throw new UploadValidationError(
          'password_protected',
          'This PDF requires a password to open. Open it in a PDF reader, save a copy without the password, and re-upload.',
        );
      }
      if (decryptErr instanceof QpdfOutputTooLargeError) {
        throw new UploadValidationError(
          'too_large',
          `File exceeds size limit once decrypted (cap ${maxOutputBytes}B).`,
        );
      }
      if (decryptErr instanceof QpdfBusyError) {
        throw new UploadValidationError('busy', BUSY_MESSAGE);
      }
      // Stopped only because the request's time ran out: not a verdict on the file.
      if (qpdfTimeoutMs < QPDF_TIMEOUT_MS && deadline?.expired()) {
        throw new UploadValidationError('busy', OUT_OF_TIME_MESSAGE);
      }
      throw new UploadValidationError(
        'unreadable_pdf',
        'Could not decrypt this PDF. Save a copy from your PDF tool without security restrictions and re-upload.',
      );
    }
    onDecrypted(workingBuffer);
    result = await canonicalizeInWorker(workingBuffer, { who, deadline });
  }
  if (!result.ok) {
    // Still encrypted after qpdf: treat as unreadable, as the old reload did.
    const key = result.key === 'encrypted' ? 'unreadable_pdf' : result.key;
    // parseCanonicalizeResult keeps a message only on `unsupported_form`: the
    // flattener's own short "flattened PDF" text.
    throw new UploadValidationError(canonicalRefusalUploadCode(key), result.message ?? CANONICAL_REFUSAL_MESSAGES[key]);
  }
  return {
    buffer: workingBuffer,
    canonical: {
      bytes: result.bytes,
      sha256: createHash('sha256').update(result.bytes).digest('hex'),
      pageCount: result.pageCount,
      sealCost: result.sealCost,
    },
  };
}

/**
 * Save a PDF buffer to org-scoped storage, with its canonical copy (what
 * signers see and the seal is built from). Returns the metadata needed for a
 * `DocumentFile` row. Idempotent — re-uploading the same content reuses the
 * existing files (content-addressed).
 */
export async function saveUploadedPdf(args: {
  orgId: string;
  buffer: Buffer;
  declaredMime: string;
  /** `prepareUploadedPdf(buffer)`'s result when the caller already has it (one canonicalize job, not two). */
  prepared?: PreparedUpload;
}): Promise<StoredFile & { canonical: StoredCanonical }> {
  const prepared = args.prepared ?? await prepareUploadedPdf(args.buffer, { orgId: args.orgId });
  try {
    return await storePrepared(args.orgId, prepared);
  } finally {
    // A caller that passed `prepared` releases it; one prepared here is done with.
    if (!args.prepared) prepared.release();
  }
}

async function storePrepared(
  orgId: string,
  prepared: PreparedUpload,
): Promise<StoredFile & { canonical: StoredCanonical }> {
  const env = getEnv();
  // From here on, work with the (possibly decrypted) buffer.
  // The hash + storage path is computed from this — re-uploading the same
  // encrypted source gives the same content-addressed path because the
  // decrypted output is byte-identical for a given input.
  const workingBuffer = prepared.buffer;

  const sha256 = createHash('sha256').update(workingBuffer).digest('hex');
  const dir = orgUploadDir(env.UPLOADS_DIR, orgId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const storagePath = join(dir, `${sha256}.pdf`);
  const canonicalPath = join(dir, 'canonical', `${prepared.canonical.sha256}.pdf`);
  // The organisation's budget and the volume's reserve, for what is not
  // stored yet, before anything is written (storage-quota.ts).
  const newBytes =
    (existsSync(storagePath) ? 0 : workingBuffer.length) + (existsSync(canonicalPath) ? 0 : prepared.canonical.bytes.byteLength);
  let admission;
  try {
    admission = await admitStorageWrite(orgId, newBytes, 'upload');
  } catch (err) {
    if (err instanceof StorageFullError) throw new UploadValidationError('storage_full', err.message);
    throw err;
  }
  // Both files are about to be named by a new row: the reclaiming of a
  // deleted draft that held the same bytes leaves them alone meanwhile
  // (storage-pins.ts), and a file already there is marked as just used, for
  // the operator's sweep, which leaves recent files alone.
  pinStoredPaths(orgId, [`${orgId}/${sha256}.pdf`, `${orgId}/canonical/${prepared.canonical.sha256}.pdf`]);
  let canonical: Awaited<ReturnType<typeof writeCanonicalPdf>>;
  try {
    if (!existsSync(storagePath)) {
      await writeFile(storagePath, workingBuffer, { mode: 0o600 });
    } else {
      await touch(storagePath);
    }
    canonical = await writeCanonicalPdf({ orgId, bytes: prepared.canonical.bytes, admitted: true });
    admission.written(newBytes);
  } catch (err) {
    admission.release();
    throw err;
  }
  return {
    storagePath,
    relativePath: `${orgId}/${sha256}.pdf`,
    sizeBytes: workingBuffer.length,
    sha256,
    mimeType: 'application/pdf',
    canonical: {
      relativePath: canonical.relativePath,
      sha256: canonical.sha256,
      pageCount: prepared.canonical.pageCount,
      sealCost: prepared.canonical.sealCost,
    },
  };
}

/**
 * Store a canonical PDF at `<UPLOADS_DIR>/<orgId>/canonical/<sha256>.pdf`
 * (mode 0600). The sha256 is computed here, never taken from the worker. The
 * bytes go to a unique temporary name first and are renamed into place, so a
 * reader never sees a partial file; a file already at that name holds the
 * same bytes and is kept as it is.
 */
export async function writeCanonicalPdf(args: {
  orgId: string;
  bytes: Uint8Array;
  /**
   * Replace a file already at that name. Only the backfill's `--repair` sets
   * it, for a file that no longer holds its name's bytes (the new bytes are
   * the name's, as the sha256 in the name is computed here).
   */
  replace?: boolean;
  /**
   * The caller admitted these bytes already (`storePrepared`, under the
   * organisation's budget). Otherwise a copy written here is for an envelope
   * already sent (its seal, its signing page, the backfill) and is held only
   * to the half of the volume's reserve that seals keep (storage-quota.ts).
   */
  admitted?: boolean;
}): Promise<{ relativePath: string; sha256: string; sizeBytes: number }> {
  const env = getEnv();
  const sha256 = createHash('sha256').update(args.bytes).digest('hex');
  const dir = join(orgUploadDir(env.UPLOADS_DIR, args.orgId), 'canonical');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const finalPath = join(dir, `${sha256}.pdf`);
  if (args.replace || !existsSync(finalPath)) {
    const admission = args.admitted ? null : await admitStorageWrite(args.orgId, args.bytes.byteLength, 'seal');
    const stagedPath = join(dir, `.${sha256}.${randomUUID()}.pdf.partial`);
    try {
      await writeFile(stagedPath, args.bytes, { mode: 0o600, flag: 'wx' });
      if (!args.replace && existsSync(finalPath)) await rm(stagedPath, { force: true });
      else await rename(stagedPath, finalPath);
      admission?.written();
    } catch (err) {
      admission?.release();
      await rm(stagedPath, { force: true });
      throw err;
    }
  } else if (args.admitted) {
    await touch(finalPath);
  }
  return { relativePath: `${args.orgId}/canonical/${sha256}.pdf`, sha256, sizeBytes: args.bytes.byteLength };
}

/**
 * Mark a stored file as just used: the operator's sweep (storage-reclaim.ts)
 * leaves a file whose time is recent, so a file a new row is about to name
 * is not taken for one nobody names. Best effort.
 */
async function touch(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now).catch(() => undefined);
}

/** The canonical file is missing, unreadable, or not the bytes its row names. */
export class CanonicalUnavailableError extends Error {
  constructor(message = 'The prepared copy of this document could not be read.') {
    super(message);
    this.name = 'CanonicalUnavailableError';
  }
}

/**
 * The canonical file is there but holds other bytes than its row names: it
 * was changed on disk. Callers log it (by document id) and treat it as
 * unavailable.
 */
export class CanonicalIntegrityError extends CanonicalUnavailableError {
  constructor() {
    super('The prepared copy of this document does not match its record.');
    this.name = 'CanonicalIntegrityError';
  }
}

/**
 * Read a canonical file (pass a `CanonicalDocument`) and check its bytes
 * against the sha256 its row records. Anything else, a missing file, a path
 * outside the uploads root, or other bytes, is CanonicalUnavailableError
 * (CanonicalIntegrityError for other bytes): callers never serve or seal
 * bytes the row does not describe.
 */
export async function readCanonicalPdf(doc: { storagePath: string; sha256: string }): Promise<Buffer> {
  const full = canonicalPdfPath(doc);
  let bytes: Buffer;
  try {
    bytes = await readFile(full);
  } catch {
    throw new CanonicalUnavailableError();
  }
  if ((await sha256InSlices(bytes)) !== doc.sha256) {
    throw new CanonicalIntegrityError();
  }
  return bytes;
}

/**
 * The size of a canonical file, found without reading it: what a seal
 * reserves room in memory for before it reads the file (pdf/seal.ts). A
 * missing or unreadable file, or a path outside the uploads root, is
 * CanonicalUnavailableError, as for `readCanonicalPdf`.
 */
export async function canonicalPdfSize(doc: { storagePath: string }): Promise<number> {
  const full = canonicalPdfPath(doc);
  try {
    return (await stat(full)).size;
  } catch {
    throw new CanonicalUnavailableError();
  }
}

/** Bytes hashed between two turns of the event loop (a few milliseconds' work). */
const HASH_SLICE_BYTES = 4 * 1024 * 1024;

/**
 * sha256 of bytes already in memory, without holding the event loop for the
 * whole of a large file: one synchronous digest of a copy at the size cap
 * kept every other request waiting while it ran.
 */
async function sha256InSlices(bytes: Buffer): Promise<string> {
  const hash = createHash('sha256');
  for (let at = 0; at < bytes.length; at += HASH_SLICE_BYTES) {
    if (at > 0) await new Promise<void>((next) => setImmediate(next));
    hash.update(bytes.subarray(at, at + HASH_SLICE_BYTES));
  }
  return hash.digest('hex');
}

/**
 * Where a canonical file lives on disk; a path outside the uploads root is
 * CanonicalUnavailableError. For the routes that stream a stored file
 * (documents/serve.ts); everything else reads through `readCanonicalPdf`.
 */
export function canonicalPdfPath(doc: { storagePath: string }): string {
  const root = resolve(getEnv().UPLOADS_DIR);
  const full = resolve(root, doc.storagePath);
  if (!full.startsWith(root + '/')) {
    throw new CanonicalUnavailableError('Invalid canonical storage path');
  }
  return full;
}

/** Where an uploaded file lives on disk; throws for a path outside the uploads root. */
export function uploadedPdfPath(relativePath: string): string {
  const root = resolve(getEnv().UPLOADS_DIR);
  const full = resolve(root, relativePath);
  // Path-traversal guard.
  if (!full.startsWith(root + '/')) {
    throw new Error('Invalid storage path');
  }
  return full;
}

export async function readPdfFromStorage(relativePath: string): Promise<Buffer> {
  return readFile(uploadedPdfPath(relativePath));
}

export interface StagedSealedPdf {
  /** Where the sealed PDF lives once committed: `<orgId>/<envelopeId>.pdf`. */
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  /**
   * Atomically move the staged bytes to `relativePath`. Call it only while
   * holding the right to publish this envelope's seal (the persist
   * transaction's row lock, with no SealedDocument row yet), so a concurrent
   * attempt can never replace the file a committed row describes.
   */
  commit(): Promise<void>;
  /** Remove the staged bytes. Idempotent, and a no-op after `commit`. */
  discard(): Promise<void>;
}

const STORAGE_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Write a sealed PDF next to its final location under a unique temporary
 * name. Nothing is visible at `<orgId>/<envelopeId>.pdf` until `commit()`, so
 * an attempt that loses the race to persist the seal, or fails before its
 * database rows commit, leaves the published file untouched.
 */
export async function stageSealedPdf(args: {
  orgId: string;
  envelopeId: string;
  buffer: Buffer;
}): Promise<StagedSealedPdf> {
  if (!STORAGE_ID.test(args.orgId) || !STORAGE_ID.test(args.envelopeId)) {
    throw new Error('Invalid sealed storage path');
  }
  const env = getEnv();
  const sha256 = createHash('sha256').update(args.buffer).digest('hex');
  const dir = join(env.SEALED_DIR, args.orgId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const finalPath = join(dir, `${args.envelopeId}.pdf`);
  const stagedPath = join(dir, `.${args.envelopeId}.${randomUUID()}.pdf.partial`);
  // Never refused for the organisation's budget (the send was), only to keep
  // the half of the volume's reserve that is the database's (storage-quota.ts).
  const admission = await admitStorageWrite(args.orgId, args.buffer.length, 'seal');
  try {
    await writeFile(stagedPath, args.buffer, { mode: 0o600, flag: 'wx' });
    admission.written();
  } catch (err) {
    admission.release();
    await rm(stagedPath, { force: true });
    throw err;
  }
  let staged = true;
  return {
    relativePath: `${args.orgId}/${args.envelopeId}.pdf`,
    sizeBytes: args.buffer.length,
    sha256,
    async commit() {
      await rename(stagedPath, finalPath);
      staged = false;
    },
    async discard() {
      if (!staged) return;
      staged = false;
      await rm(stagedPath, { force: true });
      noteRemoved(args.orgId, args.buffer.length);
    },
  };
}

/** Where a sealed file lives on disk; throws for a path outside the sealed root. */
export function sealedPdfPath(relativePath: string): string {
  const root = resolve(getEnv().SEALED_DIR);
  const full = resolve(root, relativePath);
  if (!full.startsWith(root + '/')) {
    throw new Error('Invalid sealed path');
  }
  return full;
}

/**
 * A sealed file, whole, in memory. Not for a request that serves it: those
 * stream it through documents/serve.ts, which bounds the reads in flight.
 */
export async function readSealedPdf(relativePath: string): Promise<Buffer> {
  return readFile(sealedPdfPath(relativePath));
}

/**
 * Default MIME allowlist for recipient-uploaded attachments. Senders can
 * override per-field via `meta.allowedMime`. Restricting to common,
 * preview-able formats by default keeps the attack surface narrow —
 * adding e.g. ZIP / executable types is an explicit opt-in.
 */
export const DEFAULT_ATTACHMENT_MIMES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
] as const;

/** Default number of uploads one recipient may make to one ATTACHMENT field. */
export const DEFAULT_ATTACHMENT_MAX_UPLOADS_PER_FIELD = 10;

/**
 * How many uploads (the first and every replacement) one recipient may make
 * to one ATTACHMENT field: `ATTACHMENT_MAX_UPLOADS_PER_FIELD`, read on every
 * upload. Each upload appends an audit event for good and, before the
 * superseded file is deleted, briefly holds a second file, so a signing link
 * must not be able to repeat it without end.
 */
export function getAttachmentUploadCap(): number {
  const raw = process.env.ATTACHMENT_MAX_UPLOADS_PER_FIELD;
  if (!raw) return DEFAULT_ATTACHMENT_MAX_UPLOADS_PER_FIELD;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ATTACHMENT_MAX_UPLOADS_PER_FIELD;
}

export type AttachmentValidationCode =
  | 'mime_not_allowed'
  | 'too_large'
  | 'empty'
  | 'too_many_uploads'
  /** The organisation is at its storage budget, or the volume under its reserve (storage-quota.ts). */
  | 'storage_full';

export class AttachmentValidationError extends Error {
  readonly code: AttachmentValidationCode;
  constructor(code: AttachmentValidationCode, message: string) {
    super(message);
    this.name = 'AttachmentValidationError';
    this.code = code;
  }
}

export interface StagedAttachment {
  /** Content-addressed `<orgId>/<sha256>.<ext>`, where `commit` puts the file. */
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string;
  filename: string;
  /** Move the staged bytes to `relativePath` (kept as is if already there). */
  commit(): Promise<void>;
  /** Remove the staged bytes. Idempotent, and a no-op after `commit`. */
  discard(): Promise<void>;
}

/**
 * Validate a recipient-uploaded supporting file and write it under a unique
 * temporary name. The final path is content-addressed (sha256-named), so it
 * may already hold the same bytes for another field; nothing is placed there
 * until the caller, having recorded the FieldAttachment row, calls `commit`.
 * A refused upload is `discard`ed and leaves nothing behind, without ever
 * deleting a file another attachment row may reference.
 */
export async function stageRecipientAttachment(args: {
  orgId: string;
  buffer: Buffer;
  filename: string;
  declaredMime: string;
  /** Optional override of the project default MIME allowlist. */
  allowedMimes?: readonly string[];
  /** Optional override of the per-attachment size cap. */
  maxBytes?: number;
}): Promise<StagedAttachment> {
  const env = getEnv();
  const allowed = args.allowedMimes ?? DEFAULT_ATTACHMENT_MIMES;
  if (args.buffer.length === 0) {
    throw new AttachmentValidationError('empty', 'Attachment is empty.');
  }
  const limit = args.maxBytes ?? env.MAX_ATTACHMENT_BYTES;
  if (args.buffer.length > limit) {
    throw new AttachmentValidationError(
      'too_large',
      `Attachment exceeds ${Math.round(limit / 1024 / 1024)} MB limit.`,
    );
  }
  if (!allowed.includes(args.declaredMime)) {
    throw new AttachmentValidationError(
      'mime_not_allowed',
      `File type "${args.declaredMime}" is not accepted.`,
    );
  }

  const filename = attachmentFilename(args.filename);
  const sha256 = createHash('sha256').update(args.buffer).digest('hex');
  if (!/^[a-z0-9]+$/i.test(args.orgId)) {
    throw new Error('Invalid orgId for storage path');
  }
  const dir = join(env.ATTACHMENTS_DIR, args.orgId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase().replace(/[^a-z0-9]/g, '') : 'bin';
  const safeExt = ext && ext.length <= 12 ? ext : 'bin';
  const storagePath = join(dir, `${sha256}.${safeExt}`);
  const stagedPath = join(dir, `.${sha256}.${randomUUID()}.partial`);
  // The organisation's budget and the volume's reserve, before anything is written (storage-quota.ts).
  let admission;
  try {
    admission = await admitStorageWrite(args.orgId, args.buffer.length, 'attachment');
  } catch (err) {
    if (err instanceof StorageFullError) throw new AttachmentValidationError('storage_full', err.message);
    throw err;
  }
  try {
    await writeFile(stagedPath, args.buffer, { mode: 0o600, flag: 'wx' });
    admission.written();
  } catch (err) {
    admission.release();
    await rm(stagedPath, { force: true });
    throw err;
  }
  let staged = true;
  const discard = async () => {
    if (!staged) return;
    staged = false;
    await rm(stagedPath, { force: true });
    noteRemoved(args.orgId, args.buffer.length);
  };
  return {
    relativePath: `${args.orgId}/${sha256}.${safeExt}`,
    sizeBytes: args.buffer.length,
    sha256,
    mimeType: args.declaredMime,
    filename,
    async commit() {
      // Same name, same bytes: an existing file is already the right one.
      if (existsSync(storagePath)) return discard();
      await rename(stagedPath, storagePath);
      staged = false;
    },
    discard,
  };
}

/** Longest stored attachment filename, in characters (code points). */
export const MAX_ATTACHMENT_FILENAME_LENGTH = 128;

/**
 * The filename stored for a recipient's attachment. It is the signer's own
 * text and the sealed audit page draws it ahead of the size, hash and
 * uploader DocuRidge recorded, so it is held to one short line: control
 * characters (which the page's fonts cannot encode) become "_", runs of
 * spaces become one, and a name longer than MAX_ATTACHMENT_FILENAME_LENGTH
 * keeps its start and its extension with "..." between them.
 */
export function attachmentFilename(name: string): string {
  const filename = toSingleLineText(name, '_').replace(/ {2,}/g, ' ').trim();
  const chars = Array.from(filename);
  if (chars.length <= MAX_ATTACHMENT_FILENAME_LENGTH) return filename;
  const ext = /\.[A-Za-z0-9]{1,12}$/.exec(filename)?.[0] ?? '';
  return `${chars.slice(0, MAX_ATTACHMENT_FILENAME_LENGTH - ext.length - 3).join('')}...${ext}`;
}

export async function readAttachment(relativePath: string): Promise<Buffer> {
  return readFile(attachmentFullPath(relativePath));
}

/**
 * Delete a committed attachment file (`<orgId>/<sha256>.<ext>`). Files are
 * content-addressed and shared by every row with the same bytes in the org,
 * so the caller must hold the path's lock and have found no FieldAttachment
 * row referencing it (see `releaseSupersededAttachment` in lifecycle.ts).
 * A file already gone is not an error.
 */
export async function removeAttachmentFile(relativePath: string): Promise<void> {
  await rm(attachmentFullPath(relativePath), { force: true });
}

function attachmentFullPath(relativePath: string): string {
  const root = resolve(getEnv().ATTACHMENTS_DIR);
  const full = resolve(root, relativePath);
  if (!full.startsWith(root + '/')) {
    throw new Error('Invalid attachment path');
  }
  return full;
}

function orgUploadDir(uploadsDir: string, orgId: string): string {
  // Defensive: orgId is a cuid, so should never contain path separators,
  // but explicitly reject anything other than [a-z0-9].
  if (!/^[a-z0-9]+$/i.test(orgId)) {
    throw new Error('Invalid orgId for storage path');
  }
  return join(uploadsDir, orgId);
}

export type UploadValidationCode =
  | 'not_pdf'
  | 'too_large'
  | 'password_protected'
  | 'unreadable_pdf'
  | 'pdf_too_complex'
  | 'unsupported_form'
  /** Annotations or optional-content layers the canonical file could not show alike (canonical-result.ts). */
  | 'unsupported_content'
  /** The PDF worker has no free slot (or is not installed). */
  | 'busy'
  /** The envelope already holds PDF_MAX_ENVELOPE_ITEMS documents. */
  | 'too_many_documents'
  /** This document would push the envelope past its envelope-wide seal caps. */
  | 'envelope_too_complex'
  /** The canonical copy stored is not the one the sender reviewed (by its sha256). */
  | 'changed_since_review'
  /** The organisation is at its storage budget, or the volume under its reserve (storage-quota.ts). */
  | 'storage_full'
  /** The document's name is longer than MAX_DOCUMENT_TITLE_LENGTH (envelopes/document-title.ts). */
  | 'title_too_long';

/** The stored canonical copy is not the one the sender reviewed (`changed_since_review`). */
export const CHANGED_SINCE_REVIEW_MESSAGE = 'This document changed since you reviewed it. Add it again.';

export class UploadValidationError extends Error {
  readonly code: UploadValidationCode;
  constructor(code: UploadValidationCode, message: string) {
    super(message);
    this.name = 'UploadValidationError';
    this.code = code;
  }
}

/** Virus-scan extension point. v1 returns CLEAN unconditionally; ClamAV swap documented in DEPLOYMENT.md. */
export async function scanFile(_buffer: Buffer): Promise<'CLEAN' | 'INFECTED' | 'ERROR'> {
  return 'CLEAN';
}
