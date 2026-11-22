/**
 * One request at a time per user for the dashboard actions that run PDF jobs
 * on uploaded documents and hold their canonical copies: the builder's
 * preview and Save/Send, and cloning an envelope. Each runs up to one
 * canonicalize job per document and can hold several copies, so a user's
 * parallel requests would take every worker slot and add up in memory; the
 * builder itself prepares one document at a time.
 *
 * In-process, like the worker slots (one app process per deployment). A
 * request that finds the user's slot taken is refused at once with
 * DOCUMENT_WORK_BUSY_MESSAGE rather than queued.
 */

import { pdfUploadJobTimeoutMs, pdfWorkerQueueMs } from '../pdf-worker/timing';

/**
 * How long each of these requests may take in all, from the moment its
 * action starts (requestDeadline, request-deadline.ts). When it passes, the
 * request ends and gives back its user slot, its room in the resident-bytes
 * budget and, as its response ends, its request body's room
 * (net/body-admission.ts, whose hold limit is sized from these). Every wait
 * and job inside is cut to the time left.
 *
 * A preview runs one flatten job: it may wait for its turn and run for as
 * long as one job may (PDF_WORKER_QUEUE_MS + PDF_JOB_TIMEOUT_UPLOAD_MS, 60 s
 * at the defaults). A 100-page document flattens in 9.5 s (text) to 12 s
 * (mixed pages), so it has its whole job limit even after a long wait;
 * before, the wait for room, the wait for a worker and the job each had
 * their own full limit, 90 s together.
 */
export function builderPreviewTimeoutMs(): number {
  return pdfWorkerQueueMs() + pdfUploadJobTimeoutMs();
}

/**
 * A Save/Send runs one flatten job per document, one after another, then
 * writes the envelope. 100 s holds about eight 100-page documents of mixed
 * pages (8 x 12 s), or the roughly 1,000 pages of text (about 95 s; a
 * flattened page of text is about 0.25 MB) that the envelope's 256 MiB cap on
 * flattened copies admits. The documented proxy's 120 s read timeout already
 * cut off any Save/Send longer than that. Never shorter than a preview.
 * BUILDER_SAVE_TIMEOUT_MS sets it; raise the proxy's timeouts with it
 * (DEPLOYMENT.md).
 */
export const DEFAULT_BUILDER_SAVE_TIMEOUT_MS = 100_000;

export function builderSaveTimeoutMs(): number {
  const parsed = Number.parseInt(process.env.BUILDER_SAVE_TIMEOUT_MS ?? '', 10);
  const configured = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BUILDER_SAVE_TIMEOUT_MS;
  return Math.max(builderPreviewTimeoutMs(), configured);
}

export const DOCUMENT_WORK_BUSY_MESSAGE =
  'Another of your documents is still being prepared. Wait for it to finish, then try again.';

// Shared through globalThis: Next can hold several instances of this module.
const IN_FLIGHT = Symbol.for('docuridge.documentWork.inFlight');
const inFlight: Set<string> = ((globalThis as Record<symbol, unknown>)[IN_FLIGHT] ??= new Set<string>()) as Set<string>;

/**
 * Take `userId`'s slot: a one-shot release, or null when a request of theirs
 * already holds it. Release it in a `finally`, so a refusal or a thrown error
 * (a redirect included) gives it back.
 */
export function beginDocumentWork(userId: string): (() => void) | null {
  if (inFlight.has(userId)) return null;
  inFlight.add(userId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlight.delete(userId);
  };
}
