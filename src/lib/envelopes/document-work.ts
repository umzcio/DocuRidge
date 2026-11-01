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
