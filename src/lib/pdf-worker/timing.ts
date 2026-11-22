/**
 * The PDF worker's waits and time limits that callers outside the worker
 * size their own limits from: the slot wait and the upload job's time limit
 * (runner.ts applies them). Kept apart from the runner, which loads every
 * job handler, so that code with no PDF work of its own (the HTTP server's
 * body admission, net/body-admission.ts) can read them.
 *
 * Read from `process.env` per call, like the runner's other settings.
 * Imports nothing.
 */

export const DEFAULT_PDF_WORKER_QUEUE_MS = 30_000;
export const DEFAULT_PDF_JOB_TIMEOUT_UPLOAD_MS = 30_000;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The configured slot wait (PDF_WORKER_QUEUE_MS). */
export function pdfWorkerQueueMs(): number {
  return positiveInt('PDF_WORKER_QUEUE_MS', DEFAULT_PDF_WORKER_QUEUE_MS);
}

/** The configured time limit of an upload's job (PDF_JOB_TIMEOUT_UPLOAD_MS): canonicalizing, i.e. flattening, one document. */
export function pdfUploadJobTimeoutMs(): number {
  return positiveInt('PDF_JOB_TIMEOUT_UPLOAD_MS', DEFAULT_PDF_JOB_TIMEOUT_UPLOAD_MS);
}
