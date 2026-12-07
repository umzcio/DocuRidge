/**
 * Completions that failed only because the PDF work was busy, tried again
 * by themselves.
 *
 * A seal build waits a while for room in memory (resident-bytes.ts) and for
 * a worker, and when neither comes it fails as busy: nothing is wrong with
 * the envelope, and the same completion moments later succeeds. Left to the
 * sender's "Retry sealing", a burst of completions on a loaded host would
 * leave envelopes signed and unsealed until someone noticed. So a busy
 * build is tried again after BUSY_SEAL_RETRY_DELAYS_MS (30 s, then longer),
 * up to their number of times; each try is the completion itself, so it
 * claims, seals and sends the completion emails exactly once, and records
 * `envelope.seal_failed` again if it is still busy. The "Retry sealing"
 * button stays for whatever this gives up on.
 *
 * In this process only: a restart forgets the tries pending, and the sender
 * retries those, as before. An envelope already has at most one try
 * pending; a try that fails busy again schedules the next one.
 */
import { childLogger } from '../logger';
import { PdfWorkerError } from '../pdf-worker/errors';
import { CanonicalCheckDeferredError } from '../pdf/seal-errors';

const log = childLogger({ module: 'seal-retry' });

/** The waits before each try: about 16 minutes in all. */
export const BUSY_SEAL_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 480_000];
/** A failure this long after an envelope's last try starts its count again. */
const FORGET_AFTER_MS = 60 * 60_000;

interface Pending {
  /** Tries scheduled so far. */
  tries: number;
  at: number;
  timer: ReturnType<typeof setTimeout> | null;
  run: () => Promise<void>;
}

const STATE = Symbol.for('docuridge.busySealRetries');
const pending = ((globalThis as Record<symbol, unknown>)[STATE] ??= new Map()) as Map<string, Pending>;

/** A build that failed because no room or worker came within its wait, and nothing else. */
export function isBusySealFailure(err: unknown): boolean {
  // A copy check waiting out a deferral says when it may run; it is not tried here.
  return err instanceof PdfWorkerError && err.reason === 'busy' && !(err instanceof CanonicalCheckDeferredError);
}

/**
 * Try `run` (the envelope's completion) again later, unless a try is already
 * pending or the tries are used up. Returns whether one was scheduled.
 */
export function scheduleBusySealRetry(envelopeId: string, run: () => Promise<void>, now: number = Date.now()): boolean {
  const known = pending.get(envelopeId);
  if (known?.timer) return true;
  const tries = known && now - known.at < FORGET_AFTER_MS ? known.tries : 0;
  const delay = BUSY_SEAL_RETRY_DELAYS_MS[tries];
  if (delay === undefined) {
    log.warn({ envelopeId, tries }, 'sealing stayed busy; left for the sender to retry');
    pending.delete(envelopeId);
    return false;
  }
  const entry: Pending = { tries: tries + 1, at: now, timer: null, run };
  entry.timer = setTimeout(() => void fire(envelopeId, entry), delay);
  entry.timer.unref?.();
  pending.set(envelopeId, entry);
  log.info({ envelopeId, try: tries + 1, delayMs: delay }, 'sealing was busy; trying again later');
  return true;
}

async function fire(envelopeId: string, entry: Pending): Promise<void> {
  entry.timer = null;
  try {
    await entry.run();
  } catch (err) {
    log.error({ envelopeId, err: err instanceof Error ? err.name : 'unknown' }, 'a retry of a busy seal failed');
  }
}

/** Run every pending try now, and wait for them (tests). */
export async function runBusySealRetriesNow(): Promise<void> {
  const due = [...pending].filter(([, entry]) => entry.timer);
  for (const [, entry] of due) clearTimeout(entry.timer!);
  await Promise.all(due.map(([id, entry]) => fire(id, entry)));
}

/** Envelopes with a try pending (tests and diagnostics). */
export function busySealRetriesPending(): string[] {
  return [...pending].filter(([, entry]) => entry.timer).map(([id]) => id);
}

/** Forget every pending try (tests). */
export function clearBusySealRetries(): void {
  for (const entry of pending.values()) if (entry.timer) clearTimeout(entry.timer);
  pending.clear();
}
