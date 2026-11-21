import type { BulkStatus, Prisma } from '@prisma/client';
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
 *              a row made no progress, it ran past its cap, or the server
 *              restarted under it
 *
 * A row's recipient is a real person, so what a row says about its mail is
 * never more than is known. There is no column for "being sent", so a row's
 * state is its status together with two marks that are written before the
 * step they describe:
 *
 *   PENDING, no mark                 untouched. Only such a row is ever
 *                                    marked "Not sent" by a job's end, and a
 *                                    row is begun by a compare-and-set on
 *                                    exactly this state, so a row once
 *                                    marked "Not sent" this way is never sent.
 *   PENDING, error = ROW_SENDING     begun: its envelope is being made.
 *   PENDING, ROW_SENDING, envelopeId the envelope exists and was recorded
 *                                    BEFORE sendEnvelope was called.
 *   DISPATCHED                       sendEnvelope returned.
 *   FAILED, "Not sent: …"            certainly no mail went.
 *   FAILED, "May have been sent: …"  a send was begun and its outcome is not
 *                                    known; the envelope is linked.
 *   FAILED, anything else            the row's own error (envelope linked
 *                                    when there is one).
 *
 * A begun row is settled by the flight that began it. When no flight is
 * left to do that (the process restarted, or the loop lost its place), it
 * is settled from what the envelope itself records (settleBegunRows): a
 * DRAFT envelope was never mailed, because sendEnvelope moves it out of
 * DRAFT before any invite is dispatched; a recipient marked SENT was mailed.
 *
 * Nothing here ever sends a row of a job that stopped. After a cancel no
 * send is started: the stop signal is read immediately before sendEnvelope.
 * A job found PENDING or RUNNING with no loop in this process is ended as
 * interrupted, not resumed: mail must not go out on its own hours after a
 * sender thought the job was dead.
 */

const log = childLogger({ action: 'bulk_send' });

/**
 * Longest one row may take: instantiate, send and mail. This is the job's
 * progress rule: rows are sent one after another, so a job in which no row
 * has completed for this long is ended. A stored document's first row may
 * wait for a PDF worker slot (30 s) and run its job (30 s); every later one
 * is database round trips and one mail (20 s socket timeout). The worst
 * template allowed (2,000 fields, 2,030 round trips a row) leaves room for
 * 40 ms a round trip.
 */
export const BULK_ROW_DEADLINE_MS = 90_000;
/**
 * The absolute cap on a job's sending time, checked between rows only (a
 * row begun before it keeps its own deadline). It is not the working limit,
 * the row deadline is: a job is not ended for being large on a slow
 * database as long as its rows keep completing. Measured against a database
 * double at 1 ms a round trip and 50 ms a mail, 200 rows of a 2,000-field
 * template take about 7 minutes; the cap leaves that job room for 8 ms a
 * round trip.
 */
export const BULK_JOB_MAX_MS = 60 * 60_000;
/**
 * When the queue takes a job's place back whatever its loop is doing: the
 * cap, the row in flight at it, and the writes that end the job. This is
 * the longest a job can hold a place.
 */
export const BULK_JOB_MAX_HOLD_MS = BULK_JOB_MAX_MS + BULK_ROW_DEADLINE_MS + 30_000;

/** The mark of a row whose work has begun, in the row's `error` column while it is PENDING. */
export const ROW_SENDING = 'Sending…';

const NOT_SENT = 'Not sent: ';
const MAY_HAVE = 'May have been sent: ';
export const NOT_SENT_CANCELLED = `${NOT_SENT}the bulk send was cancelled.`;
export const NOT_SENT_WAIT_EXPIRED =
  `${NOT_SENT}the bulk send waited too long for other bulk sends to finish and was not started.`;
export const NOT_SENT_JOB_CAP = `${NOT_SENT}the bulk send reached its time limit before it finished.`;
export const NOT_SENT_ROW_STALLED = `${NOT_SENT}the bulk send was stopped because an earlier row did not finish in time.`;
export const NOT_SENT_INTERRUPTED =
  `${NOT_SENT}the bulk send was interrupted before it finished (the server restarted, or the job stalled).`;
/** On a begun row that was stopped before its envelope was sent. */
export const NOT_SENT_NO_ENVELOPE = `${NOT_SENT}the bulk send stopped while this envelope was being prepared.`;
export const NOT_SENT_DRAFT_LEFT =
  `${NOT_SENT}the bulk send stopped before this envelope was sent. Its draft is linked here and was not sent.`;
/** On a row whose send was begun and whose outcome is not known. */
export const MAY_HAVE_BEEN_SENT =
  `${MAY_HAVE}the bulk send stopped while this envelope was being sent. Open the envelope to check before sending to this recipient again.`;
export const MAY_STILL_BE_SENT =
  `${MAY_HAVE}this envelope did not finish sending in time and may still go out. Open the envelope to check before sending to this recipient again.`;
/** The envelope left DRAFT but its invitation is recorded as not delivered. */
export const NOT_DELIVERED =
  'The envelope was created but its email was not delivered. Open the envelope and use Send reminder; do not send to this recipient again.';

/** How the job page labels a row. */
export type BulkRowView = 'pending' | 'sending' | 'sent' | 'not_sent' | 'check' | 'failed' | 'skipped';
export function bulkRowView(row: { status: string; error: string | null }): BulkRowView {
  if (row.status === 'DISPATCHED') return 'sent';
  if (row.status === 'SKIPPED_ALLOWLIST') return 'skipped';
  if (row.status === 'PENDING') return row.error === ROW_SENDING ? 'sending' : 'pending';
  if (row.error?.startsWith(NOT_SENT)) return 'not_sent';
  if (row.error?.startsWith(MAY_HAVE)) return 'check';
  return 'failed';
}

/** The reasons a job was stopped, for the job page: it says why from the rows it never reached. */
export const BULK_STOP_REASONS: readonly string[] = [
  NOT_SENT_CANCELLED,
  NOT_SENT_WAIT_EXPIRED,
  NOT_SENT_JOB_CAP,
  NOT_SENT_ROW_STALLED,
  NOT_SENT_INTERRUPTED,
];

const ACTIVE: BulkStatus[] = ['PENDING', 'RUNNING'];
const ENDED: BulkStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

type Db = Prisma.TransactionClient | typeof prisma;

async function rowCounts(db: Db, jobId: string): Promise<{ succeededRows: number; failedRows: number }> {
  const counts = await db.bulkSendRow.groupBy({
    by: ['status'],
    where: { jobId },
    _count: { _all: true },
  });
  const of = (status: string) => counts.find((c) => c.status === status)?._count._all ?? 0;
  return { succeededRows: of('DISPATCHED'), failedRows: of('FAILED') + of('SKIPPED_ALLOWLIST') };
}

/**
 * End a job that is still PENDING or RUNNING as `status`, in one
 * transaction: untouched rows become FAILED with `notSent`, the counts are
 * taken from the rows, and the job is closed. A job that has already ended
 * is left as it ended (false).
 *
 * A row whose work has begun is left as it is: "not sent" is not known of
 * it. The flight that began it settles it, or settleBegunRows does when no
 * flight is left.
 */
export async function endBulkSendJob(
  jobId: string,
  status: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  notSent: string,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // Compare-and-set: of two ends racing (a cancel and the loop's own), one
    // closes the job and the other changes nothing.
    const { count } = await tx.bulkSendJob.updateMany({
      where: { id: jobId, status: { in: ACTIVE } },
      data: { status, completedAt: new Date() },
    });
    if (count === 0) return false;
    await tx.bulkSendRow.updateMany({
      where: { jobId, status: 'PENDING', error: null, envelopeId: null },
      data: { status: 'FAILED', error: notSent },
    });
    await tx.bulkSendJob.updateMany({ where: { id: jobId }, data: await rowCounts(tx, jobId) });
    return true;
  });
}

/** Bring a job's sent and failed counts up to its rows (a row that was in flight when the job ended is settled after it). */
export async function recountBulkSendJob(jobId: string): Promise<void> {
  await prisma.bulkSendJob.updateMany({ where: { id: jobId }, data: await rowCounts(prisma, jobId) });
}

// Rows whose sendEnvelope call is in progress in this process. A send that
// is stuck is still a send that may complete, whatever the envelope's
// status says so far. Shared through globalThis, like the queue.
const SENDING = Symbol.for('docuridge.bulkSend.sendingRows');
const sendingRows: Set<string> = ((globalThis as Record<symbol, unknown>)[SENDING] ??= new Set<string>()) as Set<string>;

/**
 * Settle the begun rows of a job that no flight will settle, from what is
 * durably recorded, and never beyond it:
 *
 *   no envelope recorded          no send was begun               Not sent
 *   envelope still DRAFT          sendEnvelope moves an envelope out of
 *                                 DRAFT before it dispatches any invite
 *                                                                 Not sent, draft linked
 *   a recipient marked SENT       the invitation was handed over  Sent
 *   a recipient marked FAILED,    the mail was refused or failed  not delivered,
 *   none SENT                                                     envelope linked
 *   out of DRAFT, nothing more    the outcome is not recorded     May have been sent,
 *   (or the envelope is gone)                                     envelope linked
 *
 * A row whose sendEnvelope call is still in progress in this process is
 * "may still be sent" whatever the envelope says: its flight corrects the
 * row if it ever returns.
 */
export async function settleBegunRows(jobId: string): Promise<number> {
  const begun = await prisma.bulkSendRow.findMany({
    where: { jobId, status: 'PENDING', error: ROW_SENDING },
    select: { id: true, envelopeId: true },
  });
  for (const row of begun) {
    let data: { status: 'FAILED' | 'DISPATCHED'; error: string | null };
    if (sendingRows.has(row.id)) {
      data = { status: 'FAILED', error: MAY_STILL_BE_SENT };
    } else if (!row.envelopeId) {
      data = { status: 'FAILED', error: NOT_SENT_NO_ENVELOPE };
    } else {
      const envelope = await prisma.envelope.findUnique({
        where: { id: row.envelopeId },
        select: { status: true, recipients: { select: { sendStatus: true } } },
      });
      if (envelope?.status === 'DRAFT') data = { status: 'FAILED', error: NOT_SENT_DRAFT_LEFT };
      else if (envelope?.recipients.some((r) => r.sendStatus === 'SENT')) data = { status: 'DISPATCHED', error: null };
      else if (envelope?.recipients.some((r) => r.sendStatus === 'FAILED' || r.sendStatus === 'BOUNCED')) {
        data = { status: 'FAILED', error: NOT_DELIVERED };
      } else data = { status: 'FAILED', error: MAY_HAVE_BEEN_SENT };
    }
    // Only if it is still as it was read: a flight that returned meanwhile has said what happened.
    await prisma.bulkSendRow.updateMany({ where: { id: row.id, status: 'PENDING', error: ROW_SENDING }, data });
  }
  if (begun.length > 0) await recountBulkSendJob(jobId);
  return begun.length;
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
 * longer RUNNING in the database (cancelled), `signal` says stop, a row
 * does not finish in time, or the cap passes. However it ends, the job and
 * its rows are left in an ended state, unless the database itself stopped
 * answering: then the queue's own limit frees the place and the job is
 * ended as interrupted when it is next looked at.
 */
export async function runBulkSendJob(args: {
  jobId: string;
  ctx: AuthnContext;
  targetRoleRecipientId: string;
  signal: BulkSendSignal;
  /** Test-only overrides of the row deadline and the cap. */
  rowDeadlineMs?: number;
  jobMaxMs?: number;
}): Promise<void> {
  const { jobId, ctx, signal } = args;
  const rowDeadlineMs = args.rowDeadlineMs ?? BULK_ROW_DEADLINE_MS;
  const cap = Date.now() + (args.jobMaxMs ?? BULK_JOB_MAX_MS);

  // Cancelled, or ended as not started, while it waited: nothing to do.
  const claimed = await prisma.bulkSendJob.updateMany({
    where: { id: jobId, status: 'PENDING' },
    data: { status: 'RUNNING' },
  });
  if (claimed.count === 0) return;

  const rows = await prisma.bulkSendRow.findMany({
    where: { jobId, status: 'PENDING', error: null },
    orderBy: { rowNumber: 'asc' },
  });
  // False once the loop stops short of the last row for a reason that is
  // somebody else's to record (a cancel, a lost place).
  let reachedEnd = true;
  for (const row of rows) {
    if (signal.stopped()) { reachedEnd = false; break; }
    // Read per row: the template id, and whether a cancel ended the job.
    const job = await prisma.bulkSendJob.findUnique({
      where: { id: jobId },
      select: { templateEnvelopeId: true, status: true },
    });
    if (!job || job.status !== 'RUNNING') { reachedEnd = false; break; }
    if (Date.now() >= cap) {
      log.warn({ jobId }, 'bulk send stopped: time limit');
      await endBulkSendJob(jobId, 'FAILED', NOT_SENT_JOB_CAP);
      return;
    }

    const m = row.recipientMap as { name: string; email: string };
    if (!mayMailRecipient(m.email)) {
      await prisma.bulkSendRow.updateMany({
        where: { id: row.id, status: 'PENDING', error: null },
        data: { status: 'SKIPPED_ALLOWLIST', error: 'Email not on allowlist (smtp_relay mode)' },
      });
      continue;
    }

    // Begin the row, compare-and-set on "untouched": a row that an end of
    // the job has just marked "Not sent" is not begun, so that mark stays true.
    const begun = await prisma.bulkSendRow.updateMany({
      where: { id: row.id, status: 'PENDING', error: null },
      data: { error: ROW_SENDING },
    });
    if (begun.count === 0) { reachedEnd = false; break; }

    // `abandoned`: the row's deadline passed and nobody waits for it any
    // more. `phase` says how far it had got, which decides what is known.
    const flight = { abandoned: false, phase: 'preparing' as 'preparing' | 'sending' | 'settled' };
    const halted = () => flight.abandoned || signal.stopped();
    const sendRow = async (): Promise<void> => {
      let envelopeId: string | undefined;
      try {
        ({ envelopeId } = await instantiateTemplate({
          ctx,
          templateId: job.templateEnvelopeId,
          roleMappings: { [args.targetRoleRecipientId]: { name: m.name, email: m.email } },
        }));
        // The durable "a send may follow" mark, before the send.
        await prisma.bulkSendRow.update({ where: { id: row.id }, data: { envelopeId } });
        // Immediately before the send: after a cancel, a lost place or a
        // passed deadline, no send is started. The draft stays, linked.
        if (halted()) {
          flight.phase = 'settled';
          await prisma.bulkSendRow.update({
            where: { id: row.id },
            data: { status: 'FAILED', error: NOT_SENT_DRAFT_LEFT },
          });
          return;
        }
        flight.phase = 'sending';
        sendingRows.add(row.id);
        try {
          await sendEnvelope({ ctx, envelopeId });
        } finally {
          sendingRows.delete(row.id);
        }
        flight.phase = 'settled';
        await prisma.bulkSendRow.update({
          where: { id: row.id },
          data: { status: 'DISPATCHED', envelopeId, error: null },
        });
      } catch (err) {
        flight.phase = 'settled';
        const msg = err instanceof Error ? err.message : String(err);
        await prisma.bulkSendRow.update({
          where: { id: row.id },
          data: { status: 'FAILED', error: msg.slice(0, 500), ...(envelopeId ? { envelopeId } : {}) },
        });
      } finally {
        // The job may have ended while this row was in flight: its counts follow the row.
        if (halted()) await recountBulkSendJob(jobId).catch(() => undefined);
      }
    };

    try {
      await withDeadline(sendRow(), rowDeadlineMs);
    } catch (err) {
      if (!(err instanceof RowTimeout)) throw err;
      // Not on to the next row: this one may still be at work, and a second
      // beside it would be two rows in flight for one place in the queue.
      flight.abandoned = true;
      log.warn({ jobId, rowNumber: row.rowNumber, phase: flight.phase }, 'bulk send stopped: row did not finish in time');
      // What is known of it now. Still preparing: it will not be sent (the
      // flight reads `abandoned` before it sends). Sending: it may yet go
      // out. Either way the flight corrects the row if it returns.
      if (flight.phase !== 'settled') {
        await prisma.bulkSendRow.updateMany({
          where: { id: row.id, status: 'PENDING', error: ROW_SENDING },
          data: {
            status: 'FAILED',
            error: flight.phase === 'sending' ? MAY_STILL_BE_SENT : NOT_SENT_NO_ENVELOPE,
          },
        });
      }
      await endBulkSendJob(jobId, 'FAILED', NOT_SENT_ROW_STALLED);
      await recountBulkSendJob(jobId);
      return;
    }
  }

  // A loop that was told to stop does not call the job complete: whoever
  // stopped it ends it (a cancel), or the next look at it does.
  if (!reachedEnd || signal.stopped() || !(await endBulkSendJob(jobId, 'COMPLETED', NOT_SENT_CANCELLED))) {
    // The rows this loop finished still count.
    await recountBulkSendJob(jobId);
  }
}

/**
 * Give the jobs in `scope` that no loop in this process holds a defined
 * end: what a restart, or a loop that lost its place, leaves behind.
 *
 *  - a job the database shows PENDING or RUNNING is ended as interrupted:
 *    FAILED, its untouched rows marked not sent;
 *  - a job that has ended, by whatever path, but still has a begun row
 *    (the process died, or the loop stalled, while that row was in flight)
 *    has those rows settled from the envelope's own record.
 *
 * Called where such a job would be looked at or would get in the way (the
 * job page, starting a job, cancelling one), so nobody is shown a job or a
 * row that claims to be at work while nothing works on it. Returns how many
 * jobs it ended.
 *
 * A job whose creator holds a reservation or a job here is skipped: it may
 * be the one being written right now, not yet handed to the queue.
 */
export async function endInterruptedBulkSends(scope: { orgId?: string; jobId?: string }): Promise<number> {
  const inScope = {
    ...(scope.orgId ? { orgId: scope.orgId } : {}),
    ...(scope.jobId ? { id: scope.jobId } : {}),
  };
  const held = (job: { id: string; createdById: string }) => isBulkSendLive(job.id) || hasBulkSendEntry(job.createdById);

  const stale = await prisma.bulkSendJob.findMany({
    where: { status: { in: ACTIVE }, ...inScope },
    select: { id: true, createdById: true },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  let ended = 0;
  for (const job of stale) {
    if (held(job)) continue;
    if (await endBulkSendJob(job.id, 'FAILED', NOT_SENT_INTERRUPTED)) {
      log.warn({ jobId: job.id }, 'bulk send ended: interrupted');
      ended += 1;
      // The row that was in flight when its loop went away.
      await settleBegunRows(job.id);
    }
  }

  const unsettled = await prisma.bulkSendJob.findMany({
    where: { status: { in: ENDED }, ...inScope, rows: { some: { status: 'PENDING' } } },
    select: { id: true, createdById: true },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  for (const job of unsettled) {
    if (held(job)) continue;
    // Untouched rows of an ended job (an end that was cut short before this
    // code wrote it in one transaction), then the begun ones.
    await prisma.bulkSendRow.updateMany({
      where: { jobId: job.id, status: 'PENDING', error: null, envelopeId: null },
      data: { status: 'FAILED', error: NOT_SENT_INTERRUPTED },
    });
    await settleBegunRows(job.id);
    await recountBulkSendJob(job.id);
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

/** Test-only: let the once-per-process sweep run again, and forget sends in progress. */
export function _resetBulkSendSweep(): void {
  (globalThis as Record<symbol, unknown>)[SWEPT] = false;
  sendingRows.clear();
}
