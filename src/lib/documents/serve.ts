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
  EnvelopeChainBusyError,
  EnvelopeSealFencedError,
  commitWithEnvelopeEvents,
  lockEnvelopeChain,
  publishEnvelopeEvents,
  type AppendedEnvelopeEvent,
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
  /**
   * The organisation whose document it is. The read gate's limits on what
   * one party may hold are on this, all its callers together (read-gate.ts):
   * callers are cheap to make, organisations are not.
   */
  org: string;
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
  /**
   * The request was aborted (the client went away): nothing failed on the
   * server, nobody reads the answer, and nothing about it is recorded.
   */
  aborted?: true;
  /**
   * Busy because of the caller's own reads under its key (its wait list was
   * full, or it still held its whole share when its wait ran out), not the
   * server: its concurrent requests alone can cause this, so it is not
   * recorded as the server failing to serve.
   */
  ownLoad?: true;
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
  // The line to make a missing copy had no place in time, or the read ran out of time in it.
  if (err instanceof DocumentReadBusyError || err instanceof DocumentReadAbortedError) return 503;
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
  const aborted: DocumentRefusal = { ok: false, status: 503, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS, aborted: true };
  let slot: DocumentReadSlot;
  try {
    // With the signal: an aborted request leaves the wait list at once, and
    // once it holds a slot the abort releases it (which ends the body, or
    // stops the hashing that comes before there is one).
    slot = await admitDocumentRead(reader.key, reader.org, reader.signal);
  } catch (err) {
    if (err instanceof DocumentReadAbortedError) return aborted;
    if (!(err instanceof DocumentReadBusyError)) throw err;
    return { ok: false, status: 503, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS, ...(err.ownLoad ? { ownLoad: true as const } : {}) };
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
async function canonicalOf(documentFileId: string, reader: DocumentReader, slot: DocumentReadSlot | null) {
  const row = await prisma.documentFile.findUnique({
    where: { id: documentFileId },
    select: { canonicalSha256: true, canonicalRefusal: true },
  });
  if (!row || row.canonicalSha256 !== null || row.canonicalRefusal !== null) {
    return ensureCanonicalDocument(documentFileId);
  }
  // Those that waited find the row settled by the one before them.
  return withDocumentMake(reader, slot, () => ensureCanonicalDocument(documentFileId), reader.signal);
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
      const canonical = await canonicalOf(documentFileId, reader, slot);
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
export async function canonicalRefusal(documentFileId: string, reader: DocumentReader): Promise<DocumentRefusal | null> {
  try {
    await canonicalOf(documentFileId, reader, null);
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

/**
 * The downloads of one user and one artifact in flight in this process,
 * from the moment each is recorded (or thinned) until its route has served
 * or refused it, and how many of their records were corrected
 * (`envelope.download_not_served`) meanwhile. A repeat the chain thinned
 * stands on an earlier download's record, and that record can still be
 * corrected after the repeat was let through: the earlier request may yet be
 * refused (busy, gone) while the repeat waits for its own slot. Served then,
 * the repeat would leave the chain saying "downloaded, then not served" of a
 * file the user holds. So before a thinned repeat is served it looks here:
 * while another download of the same user and artifact is in flight with a
 * record of its own, or one was corrected since the repeat was recorded, it
 * asks the chain again under the chain's lock (`confirmThinned`). There is
 * one process, as the read gate assumes too, so this state is the process's.
 */
interface InFlightDownload {
  /** Its own `envelope.downloaded` was appended, so its refusal may append a correction. */
  recorded: boolean;
  /** A thinned repeat was served on the strength of its record: its refusal appends no correction. */
  relied: boolean;
}

interface DownloadWatch {
  inFlight: Set<InFlightDownload>;
  /** Corrections appended for downloads of this user and artifact while any was in flight. */
  corrected: number;
}

// Shared through globalThis: Next can hold several instances of this module, and the chain is the process's.
const WATCHES = Symbol.for('docuridge.documents.downloadWatches');
const watches = ((globalThis as Record<symbol, unknown>)[WATCHES] ??= new Map()) as Map<string, DownloadWatch>;

/**
 * The user and artifact a download is thinned under (chain-budget.ts
 * `downloadKey`, `notServedKey`): the sealed file, a named artifact, or one
 * item's variant. Null for a download with no user, which the chain never
 * thins.
 */
function downloadIdentity(download: Omit<RecordEnvelopeEventArgs, 'type'>): string | null {
  if (!download.actorUserId) return null;
  const data = download.data ?? {};
  const artifact =
    typeof data.artifact === 'string'
      ? ['artifact', data.artifact]
      : typeof data.itemId === 'string'
        ? ['item', data.itemId, typeof data.variant === 'string' ? data.variant : null]
        : ['artifact', 'sealed'];
  return JSON.stringify([download.envelopeId, download.actorUserId, ...artifact]);
}

/** A download as it was recorded, and whether the chain took it (a repeat within its window is left out). */
export interface RecordedDownload {
  download: Omit<RecordEnvelopeEventArgs, 'type'>;
  appended: boolean;
  /** Where it is counted in flight (none for a download no key thins), and the corrections counted when it was recorded. */
  watch?: { identity: string; entry: InFlightDownload; correctedBefore: number };
}

function watchOf(identity: string): DownloadWatch {
  let watch = watches.get(identity);
  if (!watch) {
    watch = { inFlight: new Set(), corrected: 0 };
    watches.set(identity, watch);
  }
  return watch;
}

/** Count a download out of flight; forget its user and artifact once nothing of theirs is. Idempotent. */
function leaveWatch(watch: NonNullable<RecordedDownload['watch']>): void {
  const of = watches.get(watch.identity);
  if (!of) return;
  of.inFlight.delete(watch.entry);
  if (of.inFlight.size === 0) watches.delete(watch.identity);
}

/** Downloads in flight, by user and artifact (tests and diagnostics). */
export function downloadsInFlight(): number {
  let n = 0;
  for (const watch of watches.values()) n += watch.inFlight.size;
  return n;
}

/**
 * Record `envelope.downloaded` before the file is served (so that nothing is
 * served unrecorded), and say whether this request's event was appended.
 * Throws what the chain throws when it cannot record a first download.
 * Pass what it returns to `serveRecorded`, which counts the download out of
 * flight once it is served or refused.
 */
export async function recordDownload(download: Omit<RecordEnvelopeEventArgs, 'type'>): Promise<RecordedDownload> {
  const identity = downloadIdentity(download);
  // In flight before the append commits: a repeat thinned against this
  // record can only be admitted after that, and then finds it here.
  let watch: RecordedDownload['watch'];
  if (identity) {
    const of = watchOf(identity);
    watch = { identity, entry: { recorded: false, relied: false }, correctedBefore: of.corrected };
    of.inFlight.add(watch.entry);
  }
  const appended: AppendedEnvelopeEvent[] = [];
  try {
    await commitWithEnvelopeEvents(
      download.envelopeId,
      (_tx, record) => record({ ...download, type: 'envelope.downloaded' }),
      { collect: appended },
    );
  } catch (err) {
    if (watch) leaveWatch(watch);
    throw err;
  }
  if (watch) watch.entry.recorded = appended.length > 0;
  await publishEnvelopeEvents(appended);
  return { download, appended: appended.length > 0, watch };
}

/**
 * A download was recorded and the server then failed to serve it: the read
 * gate was busy, or the file went missing or failed its check in between.
 * The chain is append-only, so the record stands; this adds
 * `envelope.download_not_served` with the reason, so that it is not left as
 * a record of something that did not happen.
 *
 * It is a correction of this server's own record, and only that:
 *   - nothing is appended unless this request's download event was itself
 *     appended. A repeat the chain left out has no record to correct, so
 *     these can never outnumber the downloads they follow;
 *   - nothing is appended for a request the client aborted. That is the
 *     client's act, not a failure to serve, and recording it would let
 *     anyone write "downloaded, then not served" into an envelope's chain
 *     at will by starting downloads and dropping them;
 *   - nothing is appended for a refusal its caller caused by its own reads
 *     (`ownLoad`: its wait list full, or its own reads holding its whole
 *     share until its wait ran out), for the same reason. The download
 *     stands on record uncorrected: the caller asked for it, and the chain
 *     never says of a file the caller may still be served that it was not;
 *   - nothing is appended once a thinned repeat of the same user and
 *     artifact has been served on this record (`confirmThinned`, decided
 *     under the chain's lock, as this is): the user holds the file, and the
 *     record says so;
 *   - it carries the download's own artifact (the item and variant, or
 *     `artifact: 'sealed'` for the sealed file, whose download carries no
 *     data), so the chain's policy can thin repeats per user and artifact
 *     as it thins the downloads themselves.
 * The application log has a line either way. Never throws: the response is
 * already decided.
 */
export async function recordDownloadNotServed(recorded: RecordedDownload, refusal: DocumentRefusal | 'error'): Promise<void> {
  if (refusal !== 'error' && refusal.aborted) return;
  const { download } = recorded;
  const reason = refusal === 'error' ? 'error' : notServedReason(refusal);
  const ownLoad = refusal !== 'error' && refusal.ownLoad === true;
  log.warn(
    { envelopeId: download.envelopeId, userId: download.actorUserId ?? null, reason, recorded: recorded.appended, ownLoad },
    'a download was not served',
  );
  if (!recorded.appended || ownLoad) return;
  let corrected = false;
  try {
    await commitWithEnvelopeEvents(download.envelopeId, async (tx, record) => {
      corrected = false;
      // The lock before the look: a repeat confirmed under it has either
      // marked this record relied on already, or will see this correction
      // and record a download of its own.
      await lockEnvelopeChain(tx, download.envelopeId);
      if (recorded.watch?.entry.relied) {
        log.info({ envelopeId: download.envelopeId }, 'a repeat of this download was served on its record: no correction');
        return;
      }
      corrected = await record({
        ...download,
        type: 'envelope.download_not_served',
        data: { ...(download.data ?? { artifact: 'sealed' }), reason },
      });
    });
  } catch (err) {
    log.error(
      { envelopeId: download.envelopeId, err: err instanceof Error ? err.name : 'unknown' },
      'could not record that a download was not served',
    );
  }
  // Counted while this download is still in flight, so a repeat that looks
  // finds the one or the other.
  if (corrected && recorded.watch) {
    const of = watches.get(recorded.watch.identity);
    if (of) of.corrected++;
  }
}

/**
 * A thinned repeat about to be served: whether its record still stands.
 * Null to serve it: nothing could have withdrawn the record it stands on;
 * or the chain, asked again under its lock, still leaves it out, and every
 * download of the same user and artifact in flight with a record is then
 * marked relied on, so none of them is corrected later; or the chain now
 * records it in its own right, the record it stood on having been corrected
 * meanwhile. Otherwise the refusal to answer with: the chain cannot record
 * it (as a first download that cannot be recorded is refused), or it cannot
 * be confirmed promptly.
 *
 * The repeat holds a read slot (its `body`) all the while, so the chain is
 * asked `promptly`: a seal fence up, or the chain's lock held past its short
 * wait, refuses it busy (503) at once rather than keep the slot waiting
 * toward its hard limit (read-gate.ts `DOCUMENT_READ_MAX_MS`). A refused
 * repeat marks nothing relied on, so the record it stood on is still
 * corrected if that download is refused too. The same holds when the slot
 * is given back meanwhile (out of time, the request aborted): the body has
 * ended and cannot be served, so it relies on no record.
 */
async function confirmThinned(recorded: RecordedDownload, body: StoredPdfBody): Promise<DocumentRefusal | null> {
  const { watch, download } = recorded;
  if (recorded.appended || !watch) return null;
  const of = watches.get(watch.identity);
  const othersRecorded = !!of && [...of.inFlight].some((e) => e !== watch.entry && e.recorded);
  if (!othersRecorded && (of?.corrected ?? 0) === watch.correctedBefore) return null;
  const busy: DocumentRefusal = { ok: false, status: 503, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS };
  if (body.released) return busy;
  const appended: AppendedEnvelopeEvent[] = [];
  const marked: InFlightDownload[] = [];
  let ended = false;
  try {
    await commitWithEnvelopeEvents(
      download.envelopeId,
      async (_tx, record) => {
        // The append takes the chain's lock and holds it to the commit.
        if (await record({ ...download, type: 'envelope.downloaded' })) return;
        // Its slot was given back while it waited: it will not be served.
        if (body.released) {
          ended = true;
          return;
        }
        for (const e of watches.get(watch.identity)?.inFlight ?? []) {
          if (e !== watch.entry && e.recorded && !e.relied) {
            e.relied = true;
            marked.push(e);
          }
        }
      },
      { collect: appended, promptly: true },
    );
  } catch (err) {
    // Not committed: what this repeat marked is not relied on after all.
    for (const e of marked) e.relied = false;
    if (err instanceof EnvelopeChainBusyError || err instanceof EnvelopeSealFencedError) {
      log.warn({ envelopeId: download.envelopeId }, 'a repeat download could not be confirmed promptly: not served');
      return busy;
    }
    const refused = downloadNotRecordedStatus(err);
    if (!refused) throw err;
    log.warn({ envelopeId: download.envelopeId }, 'a repeat download whose earlier record was corrected cannot be recorded: not served');
    return { ok: false, status: refused.status };
  }
  await publishEnvelopeEvents(appended);
  // Given back after the commit: the body has ended all the same. (A record
  // marked relied on under the lock stays so: the chain then never says of
  // that download that it was not served, as for a refusal of the caller's
  // own load.)
  if (ended || body.released) return busy;
  return null;
}

/**
 * Serve a download that has been recorded: `serve`'s answer, with the
 * chain told (`recordDownloadNotServed`) when the server could not serve it
 * after all, whether by a refusal or by a thrown error (which propagates).
 * A thinned repeat is served only once `confirmThinned` has found the record
 * it stands on still standing, or recorded it in its own right; otherwise
 * its body is dropped unsent.
 */
export async function serveRecorded<T extends { ok: true; body: StoredPdfBody } | DocumentRefusal>(
  recorded: RecordedDownload,
  serve: () => Promise<T>,
): Promise<T> {
  try {
    let served: T;
    try {
      served = await serve();
    } catch (err) {
      await recordDownloadNotServed(recorded, 'error');
      throw err;
    }
    if (!served.ok) {
      await recordDownloadNotServed(recorded, served);
      return served;
    }
    let refused: DocumentRefusal | null;
    try {
      refused = await confirmThinned(recorded, served.body);
    } catch (err) {
      served.body.discard();
      throw err;
    }
    if (refused) {
      served.body.discard();
      return refused as T;
    }
    return served;
  } finally {
    if (recorded.watch) leaveWatch(recorded.watch);
  }
}

/** The reason to record for a refusal that came after the download was recorded. */
function notServedReason(refusal: DocumentRefusal): 'busy' | 'unavailable' | 'gone' {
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
