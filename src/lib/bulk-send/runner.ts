import type { BulkStatus } from '@prisma/client';
import { prisma } from '../prisma';
import type { AuthnContext } from '../authz/can';
import { instantiateTemplate } from '../templates/service';
import { sendEnvelope } from '../envelopes/lifecycle';
import { mayMailRecipient } from '../mail';
import { childLogger } from '../logger';
import { hasBulkSendEntry, isBulkSendLive, type BulkSendSignal } from './queue';

/**
 * The life of a bulk-send job once it is written, and every way it ends.
 *
 *   PENDING    written, waiting for a place in the queue (queue.ts)
 *   RUNNING    its loop is sending rows
 *   COMPLETED  the loop reached the last row
 *   CANCELLED  its owner or an admin stopped it
 *   FAILED     it was stopped by the server: it waited too long for a place,
 *              ran out of time, or the server restarted under it
 *
 * Every end but COMPLETED marks the rows still PENDING as FAILED with one of
 * the NOT_SENT messages below, so a job that is over has no row that claims
 * to be on its way, and the job page can say what happened from the rows.
 *
 * Nothing here ever sends a row of a job that stopped. A job found PENDING
 * or RUNNING with no loop in this process (the process restarted) is ended
 * as interrupted, not resumed: its recipients are real people, and mail must
 * not go out on its own hours after a sender thought the job was dead.
 */

const log = childLogger({ action: 'bulk_send' });

/**
 * Longest one row may take: instantiate, send and mail. A stored document's
 * first row may wait for a PDF worker slot (30 s) and run its job (30 s);
 * every later one is database round trips and one mail (20 s socket timeout).
 */
export const BULK_ROW_DEADLINE_MS = 90_000;
/**
 * Longest a job's loop may send for. Measured against a database double at
 * 1 ms a round trip and 50 ms a mail, 200 rows of a 2,000-field template
 * take about 7 minutes (2,030 round trips a row), of a 3-field one 17 s.
 */
export const BULK_JOB_DEADLINE_MS = 15 * 60_000;
/**
 * When the queue takes a job's place back whatever its loop is doing: after
 * the job deadline, the row that was in flight at it, and the writes that
 * end the job.
 */
export const BULK_JOB_MAX_HOLD_MS = BULK_JOB_DEADLINE_MS + BULK_ROW_DEADLINE_MS + 30_000;

export const NOT_SENT_CANCELLED = 'Not sent: the bulk send was cancelled.';
export const NOT_SENT_WAIT_EXPIRED =
  'Not sent: the bulk send waited too long for other bulk sends to finish and was not started.';
export const NOT_SENT_JOB_DEADLINE = 'Not sent: the bulk send ran out of time before it finished.';
export const NOT_SENT_ROW_TIMED_OUT = 'Not sent: the bulk send was stopped because an earlier row timed out.';
export const NOT_SENT_INTERRUPTED =
  'Not sent: the bulk send was interrupted before it finished (the server restarted, or the job stalled).';
/** On the row that was in flight: its envelope may exist, and may even have been mailed. */
export const ROW_TIMED_OUT =
  'Timed out. This envelope may still have been created or sent: check your envelopes before sending to this recipient again.';

/** The NOT_SENT reasons, for the job page: a stopped job says why from its rows. */
export const BULK_STOP_REASONS: readonly string[] = [
  NOT_SENT_CANCELLED,
  NOT_SENT_WAIT_EXPIRED,
  NOT_SENT_JOB_DEADLINE,
  NOT_SENT_ROW_TIMED_OUT,
  NOT_SENT_INTERRUPTED,
];

const ACTIVE: BulkStatus[] = ['PENDING', 'RUNNING'];

async function rowCounts(jobId: string): Promise<{ succeededRows: number; failedRows: number }> {
  const counts = await prisma.bulkSendRow.groupBy({
    by: ['status'],
    where: { jobId },
    _count: { _all: true },
  });
  const of = (status: string) => counts.find((c) => c.status === status)?._count._all ?? 0;
  return { succeededRows: of('DISPATCHED'), failedRows: of('FAILED') + of('SKIPPED_ALLOWLIST') };
}

/**
 * End a job that is still PENDING or RUNNING as `status`: rows still PENDING
 * become FAILED with `notSent`, the counts are taken from the rows, and the
 * job is closed. A job that has already ended is left as it ended (false).
 */
export async function endBulkSendJob(
  jobId: string,
  status: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  notSent: string,
): Promise<boolean> {
  // The job first, compare-and-set: of two ends racing (a cancel and the
  // loop's own), one closes it and the other changes nothing.
  const { count } = await prisma.bulkSendJob.updateMany({
    where: { id: jobId, status: { in: ACTIVE } },
    data: { status, completedAt: new Date() },
  });
  if (count === 0) return false;
  await prisma.bulkSendRow.updateMany({
    where: { jobId, status: 'PENDING' },
    data: { status: 'FAILED', error: notSent },
  });
  await recountBulkSendJob(jobId);
  return true;
}

/** Bring a job's sent and failed counts up to its rows (a row that was in flight when the job ended may finish after it). */
export async function recountBulkSendJob(jobId: string): Promise<void> {
  await prisma.bulkSendJob.updateMany({ where: { id: jobId }, data: await rowCounts(jobId) });
}

class RowTimeout extends Error {}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RowTimeout()), ms);
    timer.unref?.();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * The loop of one job: called by the queue when the job gets a place. Sends
 * the rows one after another until the last one, or until the job is no
 * longer RUNNING in the database (cancelled), `signal` says stop, or a
 * deadline passes. However it ends, the job and its rows are left in an
 * ended state, unless the database itself stopped answering: then the
 * queue's own limit frees the place and the job is ended as interrupted when
 * it is next looked at.
 */
export async function runBulkSendJob(args: {
  jobId: string;
  ctx: AuthnContext;
  targetRoleRecipientId: string;
  signal: BulkSendSignal;
  /** Test-only overrides of the two deadlines. */
  rowDeadlineMs?: number;
  jobDeadlineMs?: number;
}): Promise<void> {
  const { jobId, ctx, signal } = args;
  const rowDeadlineMs = args.rowDeadlineMs ?? BULK_ROW_DEADLINE_MS;
  const jobDeadline = Date.now() + (args.jobDeadlineMs ?? BULK_JOB_DEADLINE_MS);

  // Cancelled, or ended as not started, while it waited: nothing to do.
  const claimed = await prisma.bulkSendJob.updateMany({
    where: { id: jobId, status: 'PENDING' },
    data: { status: 'RUNNING' },
  });
  if (claimed.count === 0) return;

  const rows = await prisma.bulkSendRow.findMany({
    where: { jobId, status: 'PENDING' },
    orderBy: { rowNumber: 'asc' },
  });
  for (const row of rows) {
    if (signal.stopped()) {
      await recountBulkSendJob(jobId);
      return;
    }
    // Read per row: the template id, and whether a cancel ended the job.
    const job = await prisma.bulkSendJob.findUnique({
      where: { id: jobId },
      select: { templateEnvelopeId: true, status: true },
    });
    if (!job || job.status !== 'RUNNING') {
      await recountBulkSendJob(jobId);
      return;
    }
    const left = jobDeadline - Date.now();
    if (left <= 0) {
      log.warn({ jobId }, 'bulk send stopped: job deadline');
      await endBulkSendJob(jobId, 'FAILED', NOT_SENT_JOB_DEADLINE);
      return;
    }

    const m = row.recipientMap as { name: string; email: string };
    if (!mayMailRecipient(m.email)) {
      await prisma.bulkSendRow.updateMany({
        where: { id: row.id, status: 'PENDING' },
        data: { status: 'SKIPPED_ALLOWLIST', error: 'Email not on allowlist (smtp_relay mode)' },
      });
      continue;
    }

    // Once the deadline has passed nobody waits for this row any more. If
    // its instantiate comes back late it is not sent; if its send does, the
    // row says so (it is the truth) and the job's counts follow.
    const flight = { abandoned: false };
    const sendRow = async (): Promise<void> => {
      let envelopeId: string | undefined;
      try {
        ({ envelopeId } = await instantiateTemplate({
          ctx,
          templateId: job.templateEnvelopeId,
          roleMappings: { [args.targetRoleRecipientId]: { name: m.name, email: m.email } },
        }));
        if (flight.abandoned) {
          await prisma.bulkSendRow.update({ where: { id: row.id }, data: { envelopeId } });
          return;
        }
        await sendEnvelope({ ctx, envelopeId });
        await prisma.bulkSendRow.update({
          where: { id: row.id },
          data: { status: 'DISPATCHED', envelopeId, error: null },
        });
      } catch (err) {
        if (flight.abandoned) return;
        const msg = err instanceof Error ? err.message : String(err);
        await prisma.bulkSendRow.update({
          where: { id: row.id },
          data: { status: 'FAILED', error: msg.slice(0, 500), ...(envelopeId ? { envelopeId } : {}) },
        });
      }
      if (flight.abandoned) await recountBulkSendJob(jobId);
    };

    try {
      await withDeadline(sendRow(), Math.min(rowDeadlineMs, left));
    } catch (err) {
      if (!(err instanceof RowTimeout)) throw err;
      // Not on to the next row: this one may still be at work, and a second
      // beside it would be two rows in flight for one place in the queue.
      flight.abandoned = true;
      log.warn({ jobId, rowNumber: row.rowNumber }, 'bulk send stopped: row timed out');
      await prisma.bulkSendRow.updateMany({
        where: { id: row.id, status: 'PENDING' },
        data: { status: 'FAILED', error: ROW_TIMED_OUT },
      });
      await endBulkSendJob(jobId, 'FAILED', NOT_SENT_ROW_TIMED_OUT);
      return;
    }
  }

  if (!(await endBulkSendJob(jobId, 'COMPLETED', NOT_SENT_CANCELLED))) {
    // Ended meanwhile (cancelled while the last row was in flight): that row's outcome still counts.
    await recountBulkSendJob(jobId);
  }
}

/**
 * End, as interrupted, the jobs in `scope` that the database shows PENDING
 * or RUNNING but that no loop in this process holds: what a restart leaves
 * behind. Called where such a job would be looked at or would get in the
 * way (the job page, starting a job, cancelling one), so nobody is shown a
 * job that claims to run while nothing runs it. Returns how many it ended.
 *
 * A job whose creator holds a reservation here is skipped: it may be the one
 * being written right now, not yet handed to the queue.
 */
export async function endInterruptedBulkSends(scope: { orgId?: string; jobId?: string }): Promise<number> {
  const stale = await prisma.bulkSendJob.findMany({
    where: {
      status: { in: ACTIVE },
      ...(scope.orgId ? { orgId: scope.orgId } : {}),
      ...(scope.jobId ? { id: scope.jobId } : {}),
    },
    select: { id: true, createdById: true },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  let ended = 0;
  for (const job of stale) {
    if (isBulkSendLive(job.id) || hasBulkSendEntry(job.createdById)) continue;
    if (await endBulkSendJob(job.id, 'FAILED', NOT_SENT_INTERRUPTED)) {
      log.warn({ jobId: job.id }, 'bulk send ended: interrupted by a restart');
      ended += 1;
    }
  }
  return ended;
}

// Shared through globalThis: Next can hold several instances of this module.
const SWEPT = Symbol.for('docuridge.bulkSend.swept');

/**
 * Once per process, on the first bulk-send request it serves: end every job
 * a previous process left PENDING or RUNNING, whichever organisation it
 * belongs to (in batches of 100; the per-organisation check on later
 * requests ends any that remain). A failure is logged and tried again on
 * the next request.
 */
export async function endInterruptedBulkSendsOnce(): Promise<void> {
  const g = globalThis as Record<symbol, unknown>;
  if (g[SWEPT]) return;
  g[SWEPT] = true;
  try {
    await endInterruptedBulkSends({});
  } catch (err) {
    g[SWEPT] = false;
    log.error({ err: err instanceof Error ? err.message : String(err) }, 'bulk send start-up sweep failed');
  }
}

/** Test-only: let the once-per-process sweep run again. */
export function _resetBulkSendSweep(): void {
  (globalThis as Record<symbol, unknown>)[SWEPT] = false;
}
