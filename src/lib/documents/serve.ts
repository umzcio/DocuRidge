/**
 * Serving a stored PDF. Before the seal that is the canonical copy, never
 * the upload (except to the sender who asks for the upload by name);
 * afterwards the sealed file. Shared by every route that shows or hands out
 * a stored PDF, and by the signing submission, so they map the same failures
 * to the same answers and spend the same bounded memory:
 *
 *   - each read counts against its caller's per-minute limit
 *     (`document_read`), then waits for a slot in the process-wide limit on
 *     reads in flight (read-gate.ts);
 *   - the file is streamed from disk a chunk at a time, never read whole
 *     (stored-pdf.ts);
 *   - a canonical copy is served only if it hashes to the sha256 its row
 *     records.
 */

import { CanonicalRefusedError, ensureCanonicalDocument } from '../pdf/canonical-source';
import { QpdfMissingError } from '../pdf/decrypt';
import { PdfWorkerError } from '../pdf-worker/runner';
import { childLogger } from '../logger';
import { prisma } from '../prisma';
import { checkRateLimit } from '../ratelimit';
import { stat } from 'node:fs/promises';
import { chainRefusalMessage } from '../audit/chain-budget';
import {
  ENVELOPE_EVENT_TYPES,
  recordEnvelopeEvent,
  type EnvelopeEventType,
  type RecordEnvelopeEventArgs,
} from '../audit/envelope';
import {
  CanonicalIntegrityError,
  CanonicalUnavailableError,
  canonicalPdfPath,
  sealedPdfPath,
  uploadedPdfPath,
} from '../storage';
import { CANONICAL_BUSY_MESSAGE, CANONICAL_UNAVAILABLE_MESSAGE } from './messages';
import {
  DocumentReadAbortedError,
  DocumentReadBusyError,
  admitDocumentRead,
  withDocumentMake,
  type DocumentReadSlot,
} from './read-gate';
import { StoredPdfIntegrityError, openStoredPdf, type StoredPdfBody } from './stored-pdf';

export { CANONICAL_BUSY_MESSAGE, CANONICAL_UNAVAILABLE_MESSAGE };
export const CANONICAL_RETRY_AFTER_SECONDS = 30;
export const DOCUMENT_READ_LIMITED_MESSAGE = 'Too many requests. Try again shortly.';

const log = childLogger({ module: 'documents-serve' });

/**
 * Who is reading, for the per-caller limits: `sign:<recipient id>`,
 * `user:<user id>`, `share:<share id>` or `api:<token id>`. `limited` says a
 * per-minute limit on this caller was already counted for this request (the
 * API guard's), so `document_read` is not counted on top of it.
 */
export interface DocumentReader {
  key: string;
  limited?: boolean;
  /**
   * The request's abort signal: when the client goes away, the read leaves
   * the wait for a slot, stops hashing, or closes its file and gives its
   * slot back, at once, wherever it has got to.
   */
  signal?: AbortSignal;
}

/** Why a stored PDF is not served: 409 cannot be shown, 410 its file is gone, 429 over the caller's limit, 503 busy. */
export interface DocumentRefusal {
  ok: false;
  status: 409 | 410 | 429 | 503;
  /** For Retry-After on a 429 or 503. */
  retryAfterSeconds?: number;
}

export type StoredServe = { ok: true; body: StoredPdfBody } | DocumentRefusal;
export type CanonicalServe = { ok: true; body: StoredPdfBody; sha256: string } | DocumentRefusal;

/**
 * The answer for a failure to produce or read a canonical copy: 409 when this
 * copy cannot be shown (refused, unreadable, changed on disk, a worker crash,
 * timeout or out-of-memory, or a deployment fault), 503 when the worker is
 * busy or unavailable and a retry may work, or null for anything else (which
 * callers let propagate). A copy whose bytes no longer match its row is
 * logged, by document id only.
 */
export function canonicalFailureStatus(err: unknown, documentFileId: string): 409 | 503 | null {
  if (err instanceof PdfWorkerError) return err.reason === 'busy' || err.reason === 'unavailable' ? 503 : 409;
  if (err instanceof CanonicalIntegrityError) {
    log.error({ documentFileId }, 'canonical copy does not match its record');
    return 409;
  }
  if (err instanceof CanonicalRefusedError || err instanceof CanonicalUnavailableError || err instanceof QpdfMissingError) {
    return 409;
  }
  return null;
}

/**
 * Count one read against its caller's `document_read` limit: the refusal to
 * answer with when it is over, else null. For a route that has work of its
 * own to do between the limit and the read (recording the download): it
 * counts here, does that work holding nothing, and then serves with
 * `limited: true`, so no read slot or open file waits on the audit chain.
 */
export async function documentReadLimit(reader: DocumentReader): Promise<DocumentRefusal | null> {
  const limit = await checkRateLimit(`doc:${reader.key}`, 'document_read');
  return limit.allowed ? null : { ok: false, status: 429, retryAfterSeconds: limit.retryAfterSeconds };
}

/**
 * Count the read against its caller and wait for a slot, then run `open`
 * holding it. The slot passes to the body `open` returns; when `open` throws
 * it is given back here.
 */
async function admitted<T extends { body: StoredPdfBody }>(
  reader: DocumentReader,
  open: (slot: DocumentReadSlot) => Promise<T>,
): Promise<({ ok: true } & T) | DocumentRefusal> {
  if (!reader.limited) {
    const over = await documentReadLimit(reader);
    if (over) return over;
  }
  // Nobody is listening for the answer to an aborted request; it is given one all the same.
  const aborted: DocumentRefusal = { ok: false, status: 503, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS };
  let slot: DocumentReadSlot;
  try {
    // With the signal: an aborted request leaves the wait list at once, and
    // once it holds a slot the abort releases it (which ends the body, or
    // stops the hashing that comes before there is one).
    slot = await admitDocumentRead(reader.key, reader.signal);
  } catch (err) {
    if (err instanceof DocumentReadAbortedError) return aborted;
    if (!(err instanceof DocumentReadBusyError)) throw err;
    return { ok: false, status: 503, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS };
  }
  try {
    return { ok: true, ...(await open(slot)) };
  } catch (err) {
    slot.release();
    if (reader.signal?.aborted) return aborted;
    throw err;
  }
}

/**
 * `ensureCanonicalDocument`, with the rare making of a missing copy (a row
 * from before canonical copies existed) held to a few at a time: each one
 * reads the upload into memory and waits for a worker job, and a burst of
 * requests for such a document would otherwise each hold an upload while
 * they queue for the worker.
 */
async function canonicalOf(documentFileId: string) {
  const row = await prisma.documentFile.findUnique({
    where: { id: documentFileId },
    select: { canonicalSha256: true, canonicalRefusal: true },
  });
  if (!row || row.canonicalSha256 !== null || row.canonicalRefusal !== null) {
    return ensureCanonicalDocument(documentFileId);
  }
  // Those that waited find the row settled by the one before them.
  return withDocumentMake(() => ensureCanonicalDocument(documentFileId));
}

/**
 * The canonical copy of a stored document as a response body, or the status
 * to answer with (`canonicalFailureStatus`, 429 or 503 from admission). Other
 * errors propagate. It never falls back to the original bytes, and serves
 * only bytes that hash to the sha256 the row records.
 */
export async function serveCanonicalDocument(documentFileId: string, reader: DocumentReader): Promise<CanonicalServe> {
  try {
    return await admitted(reader, async (slot) => {
      const canonical = await canonicalOf(documentFileId);
      const path = canonicalPdfPath(canonical);
      const changed = () => log.error({ documentFileId }, 'canonical copy does not match its record');
      let body: StoredPdfBody;
      try {
        body = await openStoredPdf(path, slot, { sha256: canonical.sha256, onIntegrityFailure: changed });
      } catch (err) {
        if (err instanceof StoredPdfIntegrityError) throw new CanonicalIntegrityError();
        // Missing or unreadable; the file system's text (which names paths) goes no further.
        throw new CanonicalUnavailableError();
      }
      return { body, sha256: canonical.sha256 };
    });
  } catch (err) {
    const status = canonicalFailureStatus(err, documentFileId);
    if (status === null) throw err;
    return status === 503 ? { ok: false, status, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS } : { ok: false, status };
  }
}

/**
 * Whether a document has a canonical copy to serve (made now if its row has
 * none), without taking a read slot or opening the file: null, or the
 * refusal `serveCanonicalDocument` would answer with. For a route that
 * records the download before it serves: a document that cannot be shown is
 * refused before anything is recorded.
 */
export async function canonicalRefusal(documentFileId: string): Promise<DocumentRefusal | null> {
  try {
    await canonicalOf(documentFileId);
    return null;
  } catch (err) {
    const status = canonicalFailureStatus(err, documentFileId);
    if (status === null) throw err;
    return status === 503 ? { ok: false, status, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS } : { ok: false, status };
  }
}

/**
 * A sealed file (`sealed`, under SEALED_DIR) or an upload as it was stored
 * (`upload`, under UPLOADS_DIR) as a response body, admitted and streamed
 * like a canonical copy. A missing file or a path outside its root throws,
 * as reading it whole did.
 */
export async function serveStoredPdf(
  kind: 'sealed' | 'upload',
  relativePath: string,
  reader: DocumentReader,
): Promise<StoredServe> {
  const path = kind === 'sealed' ? sealedPdfPath(relativePath) : uploadedPdfPath(relativePath);
  try {
    return await admitted(reader, async (slot) => ({ body: await openStoredPdf(path, slot) }));
  } catch (err) {
    // The row is there and its file is not: gone, not a server error.
    if (isMissingFile(err)) {
      log.error({ kind }, 'a stored file is missing from disk');
      return { ok: false, status: 410 };
    }
    throw err;
  }
}

function isMissingFile(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR';
}

/**
 * Whether a sealed file or an upload is there to serve, without taking a
 * read slot or opening it: null, or the 410 `serveStoredPdf` would answer
 * with. For a route that records the download before it serves, so a file
 * that is gone is refused before anything is recorded.
 */
export async function storedPdfRefusal(kind: 'sealed' | 'upload', relativePath: string): Promise<DocumentRefusal | null> {
  const path = kind === 'sealed' ? sealedPdfPath(relativePath) : uploadedPdfPath(relativePath);
  try {
    if ((await stat(path)).isFile()) return null;
  } catch (err) {
    if (!isMissingFile(err)) throw err;
  }
  log.error({ kind }, 'a stored file is missing from disk');
  return { ok: false, status: 410 };
}

/** The event type that corrects a recorded download that was then not served, once the audit policy has it. */
const NOT_SERVED_EVENT = 'envelope.download_not_served';

/**
 * A download was recorded (`envelope.downloaded`, before its read slot was
 * taken, so that nothing is served unrecorded) and then could not be served:
 * the read gate was busy, or the file went missing or failed its check in
 * between. The chain is append-only, so the record stands; this adds what
 * became of it, so that it is not a record of something that did not happen.
 *
 * It appends `envelope.download_not_served`, carrying the download's own
 * `data` and the reason, when the audit chain knows that type (it needs an
 * entry in audit/chain-budget.ts's EVENT_POLICY, which decides how often it
 * may be recorded); until then, and whenever the append fails, the outcome
 * is in the application log. Never throws: the response is already decided.
 */
export async function recordDownloadNotServed(
  download: Omit<RecordEnvelopeEventArgs, 'type'>,
  reason: 'busy' | 'unavailable' | 'gone' | 'error',
): Promise<void> {
  log.warn({ envelopeId: download.envelopeId, userId: download.actorUserId ?? null, reason }, 'a recorded download was not served');
  if (!(ENVELOPE_EVENT_TYPES as readonly string[]).includes(NOT_SERVED_EVENT)) return;
  try {
    await recordEnvelopeEvent({
      ...download,
      type: NOT_SERVED_EVENT as EnvelopeEventType,
      data: { ...(download.data ?? {}), reason },
    });
  } catch (err) {
    log.error(
      { envelopeId: download.envelopeId, err: err instanceof Error ? err.name : 'unknown' },
      'could not record that a download was not served',
    );
  }
}

/** The reason to record for a refusal that came after the download was recorded. */
export function notServedReason(refusal: DocumentRefusal): 'busy' | 'unavailable' | 'gone' {
  return refusal.status === 410 ? 'gone' : refusal.status === 409 ? 'unavailable' : 'busy';
}

/**
 * Whether every document can be shown to a signer, checked before a signature
 * or approval is recorded: null when each has its canonical copy (made now if
 * missing), else the fixed text to answer with, the "cannot be shown" text or,
 * when the worker is busy, the "try again shortly" text. Other errors
 * propagate.
 */
export async function documentsUnavailableMessage(documentFileIds: readonly string[]): Promise<string | null> {
  for (const documentFileId of documentFileIds) {
    try {
      await ensureCanonicalDocument(documentFileId);
    } catch (err) {
      const status = canonicalFailureStatus(err, documentFileId);
      if (status === null) throw err;
      return status === 503 ? CANONICAL_BUSY_MESSAGE : CANONICAL_UNAVAILABLE_MESSAGE;
    }
  }
  return null;
}

/**
 * Whether the request is a HEAD. Each route exports its own HEAD handler;
 * this also covers a GET handler that is handed one.
 */
export function isHeadRequest(req: Request): boolean {
  return req.method.toUpperCase() === 'HEAD';
}

/**
 * The answer to a HEAD for a stored PDF the caller may read: the headers a
 * GET would carry, without its length. Nothing is opened, hashed or made for
 * it, and it takes no read slot and counts against no read limit, so it does
 * not say whether the file can be served right now.
 */
export function storedPdfHeadResponse(headers: Record<string, string>): Response {
  return new Response(null, { status: 200, headers });
}

/** The 200 response that streams `body`, with its length declared. */
export function storedPdfResponse(body: StoredPdfBody, headers: Record<string, string>): Response {
  // From here the body is the response's to read: the wait for its first read starts now.
  body.arm();
  return new Response(body.stream, { status: 200, headers: { ...headers, 'content-length': String(body.size) } });
}

/**
 * The answer when the audit chain refuses to record a download (a user's
 * first of a file on an unsealed chain that keeps its remaining room for
 * signers; audit/chain-budget.ts): the chain's own text and 409, since the
 * file is not served unrecorded. Null for any other error, which the caller
 * lets propagate.
 */
export function downloadNotRecordedStatus(err: unknown): { status: 409; message: string } | null {
  const message = chainRefusalMessage(err);
  return message === null ? null : { status: 409, message };
}

export const DOCUMENT_GONE_MESSAGE = 'This file is no longer available.';

/** The text for a refusal: fixed, whatever went wrong underneath. */
export function documentRefusalMessage(refusal: DocumentRefusal): string {
  if (refusal.status === 429) return DOCUMENT_READ_LIMITED_MESSAGE;
  return refusal.status === 410 ? DOCUMENT_GONE_MESSAGE : CANONICAL_UNAVAILABLE_MESSAGE;
}

/** The plain-text response for a refused `serveCanonicalDocument` or `serveStoredPdf`. */
export function documentRefusalResponse(refusal: DocumentRefusal): Response {
  return new Response(documentRefusalMessage(refusal), {
    status: refusal.status,
    headers: refusal.retryAfterSeconds ? { 'retry-after': String(refusal.retryAfterSeconds) } : undefined,
  });
}
