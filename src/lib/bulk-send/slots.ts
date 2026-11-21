/**
 * How many bulk-send jobs run at once. One request to start a job returns at
 * once and leaves a loop running behind it: up to 200 times over, a
 * transaction that copies the template, signed audit events under the
 * envelope's advisory lock, and an email. Left unbounded, repeated requests
 * stack those loops on the database pool, the audit chain and the mail
 * transport that every tenant shares.
 *
 * So a user runs one job at a time, and the process runs
 * BULK_SEND_MAX_RUNNING across all users. A job over either bound is refused
 * before anything is written, with a message that says which; nothing is
 * queued, as with the document-work slot (../envelopes/document-work.ts).
 * That slot is not reused here: it is held for the length of one request,
 * and a bulk job holding it for minutes would refuse the same user's builder.
 *
 * In-process, like the worker slots (one app process per deployment): a
 * restart frees every slot, and the loops it held die with the process.
 */

/** Jobs in flight across the process. Each sends its rows one after another, so this is also the number of rows in work. */
export const BULK_SEND_MAX_RUNNING = 2;

export const BULK_SEND_USER_BUSY_MESSAGE =
  'Another bulk send of yours is still running. Wait for it to finish, then start this one.';
export const BULK_SEND_SERVER_BUSY_MESSAGE =
  'The server is busy with other bulk sends. Try again in a few minutes.';

// Shared through globalThis: Next can hold several instances of this module.
const RUNNING = Symbol.for('docuridge.bulkSend.running');
const running: Set<string> = ((globalThis as Record<symbol, unknown>)[RUNNING] ??= new Set<string>()) as Set<string>;

export type BulkSendSlot = { ok: true; release: () => void } | { ok: false; error: string };

/**
 * Take a slot for a job of `userId`: a one-shot release, or the message to
 * refuse with when the user already runs a job or the process runs its
 * fill. Whoever takes it releases it when the job's loop ends, however it
 * ends, and at once if the job is never started.
 */
export function beginBulkSend(userId: string): BulkSendSlot {
  if (running.has(userId)) return { ok: false, error: BULK_SEND_USER_BUSY_MESSAGE };
  if (running.size >= BULK_SEND_MAX_RUNNING) return { ok: false, error: BULK_SEND_SERVER_BUSY_MESSAGE };
  running.add(userId);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      running.delete(userId);
    },
  };
}

/** Test-only: forget every job in flight. */
export function _resetBulkSendSlots(): void {
  running.clear();
}
