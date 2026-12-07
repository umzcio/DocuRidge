import type { BulkStatus, Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import type { AuthnContext } from '../authz/can';
import { instantiateTemplate } from '../templates/service';
import { TEMPLATE_COPY_BULK_QUEUE_MS } from '../templates/copy-gate';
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
 *   DISPATCHED                       sendEnvelope returned, or it threw after
 *                                    the invitation was recorded as sent
 *                                    (the row then carries a note).
 *   FAILED, "Not sent: …"            certainly no mail went.
 *   FAILED, "May have been sent: …"  a send was begun and its outcome is not
 *                                    known; the envelope is linked.
 *   FAILED, anything else            no envelope was made (the error says
 *                                    why), or the envelope's mail is on
 *                                    record as not delivered.
 *
 * An error from sendEnvelope is not proof that nothing was sent, so a row
 * whose envelope has left DRAFT is never plain "Failed" on the strength of
 * an error alone: rowOutcome decides it from the envelope's record, for the
 * flight that caught the error and for the sweep alike.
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
 * cap, the row in flight at it, the longest that row's outcome can take to
 * be recorded or given up on (50 s, see BULK_DB_RETRY_DELAYS_MS), and the
 * writes that end the job. This is the longest a job can hold a place:
 * just under 63 minutes.
 */
export const BULK_JOB_MAX_HOLD_MS = BULK_JOB_MAX_MS + BULK_ROW_DEADLINE_MS + 50_000 + 30_000;

/**
 * The transactions that change a row's status and the job's counts
 * together (withJobCounts). Each locks one job row, writes at most the
 * job's 200 rows in one statement, reads a handful of envelopes, counts
 * the job's rows and writes the job: tens of milliseconds of work. What it
 * may have to wait for is another such transaction on the same job, which
 * holds the job's lock for as long as it runs. So `timeout` is a few times
 * what the slowest of them should ever take, and `maxWait` (for a pool
 * connection) is longer than Prisma's 2 s default because the loop it
 * serves is not a request somebody is waiting on. Prisma's defaults are
 * 2 s and 5 s.
 */
export const BULK_TX_MAX_WAIT_MS = 5_000;
export const BULK_TX_TIMEOUT_MS = 10_000;
/**
 * How a database call of the loop is retried: this many more attempts,
 * after these waits. What is retried is safe to repeat: reads,
 * compare-and-sets, and a row's outcome, which is decided again from the
 * envelope's record on each attempt. With the transaction limits above an
 * outcome that cannot be recorded takes at most 3 x 15 s + 2.5 s, the
 * 50 seconds counted into BULK_JOB_MAX_HOLD_MS.
 */
export const BULK_DB_RETRY_DELAYS_MS: readonly number[] = [500, 2_000];
/** Rows in a row whose outcome could not be recorded before the job is ended: the database is not answering. */
export const BULK_MAX_UNRECORDED_ROWS = 3;

/** The mark of a row whose work has begun, in the row's `error` column while it is PENDING. */
export const ROW_SENDING = 'Sending…';

const NOT_SENT = 'Not sent: ';
const MAY_HAVE = 'May have been sent: ';
export const NOT_SENT_CANCELLED = `${NOT_SENT}the bulk send was cancelled.`;
export const NOT_SENT_WAIT_EXPIRED =
  `${NOT_SENT}the bulk send waited too long for other bulk sends to finish and was not started.`;
export const NOT_SENT_JOB_CAP = `${NOT_SENT}the bulk send reached its time limit before it finished.`;
export const NOT_SENT_ROW_STALLED = `${NOT_SENT}the bulk send was stopped because an earlier row did not finish in time.`;
export const NOT_SENT_DB_DOWN = `${NOT_SENT}the bulk send was stopped because the database was not answering.`;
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
/** Before the error text, on a row that is Sent although `sendEnvelope` threw after the invitation went out. */
export const SENT_LATER_STEP_FAILED = 'Sent. A later step failed: ';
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
  NOT_SENT_DB_DOWN,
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
 * Run `change` and bring the job's sent and failed counts up to its rows,
 * in one transaction that holds the job's row lock from its first
 * statement. Every write that changes a row's status goes through here, so
 * the counts are never computed from rows another such write is still
 * changing: two of them on one job run one after the other, and the later
 * one counts what the earlier one committed.
 */
export async function withJobCounts<T>(jobId: string, change: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bulk_send_job" WHERE "id" = ${jobId} FOR UPDATE`;
      const out = await change(tx);
      await tx.bulkSendJob.updateMany({ where: { id: jobId }, data: await rowCounts(tx, jobId) });
      return out;
    },
    { maxWait: BULK_TX_MAX_WAIT_MS, timeout: BULK_TX_TIMEOUT_MS },
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * Run a database call that is safe to repeat, again after each of `delays`
 * when it throws. Throws what the last attempt threw.
 */
async function retrying<T>(delays: readonly number[], call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (attempt >= delays.length) throw err;
      await sleep(delays[attempt]!);
    }
  }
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
  return withJobCounts(jobId, async (tx) => {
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
    return true;
  });
}

// Rows whose sendEnvelope call is in progress in this process. A send that
// is stuck is still a send that may complete, whatever the envelope's
// status says so far. Shared through globalThis, like the queue.
const SENDING = Symbol.for('docuridge.bulkSend.sendingRows');
const sendingRows: Set<string> = ((globalThis as Record<symbol, unknown>)[SENDING] ??= new Set<string>()) as Set<string>;

type RowOutcome = { status: 'FAILED' | 'DISPATCHED'; error: string | null };

/**
 * What is known of a row whose work was begun and did not end in a plain
 * success, from what is durably recorded and never beyond it. The one
 * place this is decided: for a row whose flight caught an error (`failure`
 * is that error's text) and for a row no flight is left to settle.
 *
 *   its send is still in progress   it may complete, whatever the envelope
 *   in this process                 reads so far              May still be sent
 *   no envelope recorded            no send was begun         Not sent
 *   envelope still DRAFT            sendEnvelope moves an envelope out of
 *                                   DRAFT before it dispatches any invite
 *                                                             Not sent, draft linked
 *   a recipient marked SENT         the invitation was handed over
 *                                                             Sent (with a note if a
 *                                                             later step failed)
 *   a recipient marked FAILED,      the mail was refused or failed
 *   none SENT                                                 not delivered, envelope linked
 *   out of DRAFT, nothing more      the outcome is not recorded
 *   (or the envelope is gone)                                 May have been sent, envelope linked
 *
 * A row with an envelope that has left DRAFT is therefore never plain
 * "Failed" unless the failure of its mail is itself on record.
 */
async function rowOutcome(
  db: Db,
  row: { id: string; envelopeId: string | null },
  failure?: string,
): Promise<RowOutcome> {
  const why = failure?.trim().replace(/\.$/, '').slice(0, 300);
  if (sendingRows.has(row.id)) return { status: 'FAILED', error: MAY_STILL_BE_SENT };
  if (!row.envelopeId) return { status: 'FAILED', error: why ?? NOT_SENT_NO_ENVELOPE };
  const envelope = await db.envelope.findUnique({
    where: { id: row.envelopeId },
    select: { status: true, recipients: { select: { sendStatus: true } } },
  });
  if (envelope?.status === 'DRAFT') {
    return {
      status: 'FAILED',
      error: why ? `${NOT_SENT}${why} (its draft is linked here and was not sent)` : NOT_SENT_DRAFT_LEFT,
    };
  }
  if (envelope?.recipients.some((r) => r.sendStatus === 'SENT')) {
    return { status: 'DISPATCHED', error: why ? `${SENT_LATER_STEP_FAILED}${why}` : null };
  }
  if (envelope?.recipients.some((r) => r.sendStatus === 'FAILED' || r.sendStatus === 'BOUNCED')) {
    return { status: 'FAILED', error: NOT_DELIVERED };
  }
  return { status: 'FAILED', error: why ? `${MAY_HAVE_BEEN_SENT} (${why})` : MAY_HAVE_BEEN_SENT };
}

/**
 * Settle the begun rows of a job that no flight will settle, each by
 * rowOutcome. A row whose flight returns meanwhile has said what happened
 * and is left as the flight wrote it.
 */
export async function settleBegunRows(jobId: string): Promise<number> {
  return withJobCounts(jobId, async (tx) => {
    const begun = await tx.bulkSendRow.findMany({
      where: { jobId, status: 'PENDING', error: ROW_SENDING },
      select: { id: true, envelopeId: true },
    });
    for (const row of begun) {
      await tx.bulkSendRow.updateMany({
        where: { id: row.id, status: 'PENDING', error: ROW_SENDING },
        data: await rowOutcome(tx, row),
      });
    }
    return begun.length;
  });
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
 * does not finish in time, or the cap passes.
 *
 * It does not throw for anything the database does: its calls are retried
 * (BULK_DB_RETRY_DELAYS_MS), a row whose outcome still cannot be recorded
 * is left as begun and the next row is sent, and only
 * BULK_MAX_UNRECORDED_ROWS such rows in a row, or another call that keeps
 * failing, stop the job, as FAILED with the rows not reached saying the
 * database was not answering. If even that cannot be written the job stays
 * RUNNING and is ended as interrupted when it is next looked at. On every
 * one of these paths the loop returns, so its place in the queue is given
 * back.
 */
export async function runBulkSendJob(args: {
  jobId: string;
  ctx: AuthnContext;
  targetRoleRecipientId: string;
  signal: BulkSendSignal;
  /** Test-only overrides of the row deadline, the cap and the waits between retries. */
  rowDeadlineMs?: number;
  jobMaxMs?: number;
  retryDelaysMs?: readonly number[];
}): Promise<void> {
  const { jobId, ctx, signal } = args;
  const retryDelays = args.retryDelaysMs ?? BULK_DB_RETRY_DELAYS_MS;
  const rowDeadlineMs = args.rowDeadlineMs ?? BULK_ROW_DEADLINE_MS;
  const cap = Date.now() + (args.jobMaxMs ?? BULK_JOB_MAX_MS);

  const db = <T>(call: () => Promise<T>) => retrying(retryDelays, call);

  // Cancelled, or ended as not started, while it waited: nothing to do.
  // (Not retried: a claim that was written but reported as failed would read as "not ours".)
  const claimed = await prisma.bulkSendJob.updateMany({
    where: { id: jobId, status: 'PENDING' },
    data: { status: 'RUNNING' },
  });
  if (claimed.count === 0) return;

  // Rows whose outcome could not be written and are left as begun.
  let unrecorded = 0;
  try {
    const finished = await sendRows();
    if (finished) await db(() => endBulkSendJob(jobId, 'COMPLETED', NOT_SENT_CANCELLED));
  } catch (err) {
    // A database call kept failing through its retries. Nothing was wrong
    // with the rows not yet reached, but they cannot be sent blind: the job
    // is ended, saying why, if the database will take that; if not, the
    // job stays RUNNING, its place is given back when this returns, and the
    // next look at it ends it as interrupted.
    log.error({ jobId, err: err instanceof Error ? err.message : String(err) }, 'bulk send stopped: database not answering');
    await db(() => endBulkSendJob(jobId, 'FAILED', NOT_SENT_DB_DOWN)).catch(() => undefined);
  }
  // Rows left as begun are settled from their envelopes, now that no row is
  // in flight in this loop (one whose send is still in progress says so).
  // If this fails too they stay "Sending…" until the next look at the job.
  if (unrecorded > 0) await db(() => settleBegunRows(jobId)).catch(() => undefined);

  /**
   * Record what became of a begun row, with its job's counts. The mail may
   * already have gone, so a failure here must not be taken for a failure of
   * the row, nor end the job: it is retried, and a row whose outcome still
   * cannot be written is left exactly as it is, begun ("Sending…", its
   * envelope linked), which claims nothing. False then.
   */
  async function recordOutcome(rowId: string, end: FlightEnd): Promise<boolean> {
    try {
      await db(() =>
        withJobCounts(jobId, async (tx) => {
          const data = end.kind === 'known'
            ? end.data
            // Decided again on every attempt, from the envelope as it now reads.
            : await rowOutcome(tx, { id: rowId, envelopeId: end.envelopeId }, end.failure);
          await tx.bulkSendRow.update({
            where: { id: rowId },
            data: { ...data, ...(end.envelopeId ? { envelopeId: end.envelopeId } : {}) },
          });
        }));
      return true;
    } catch (err) {
      log.error({ jobId, rowId, err: err instanceof Error ? err.message : String(err) }, 'bulk send: row outcome not recorded');
      return false;
    }
  }

  /** The rows, one after another. True when the last one was reached; false when the loop stopped for a reason that is somebody else's to record (a cancel, a lost place) or has ended the job itself. */
  async function sendRows(): Promise<boolean> {
    const rows = await db(() =>
      prisma.bulkSendRow.findMany({
        where: { jobId, status: 'PENDING', error: null },
        orderBy: { rowNumber: 'asc' },
      }));
    let unrecordedInARow = 0;
    for (const row of rows) {
      if (signal.stopped()) return false;
      // Read per row: the template id, and whether a cancel ended the job.
      const job = await db(() =>
        prisma.bulkSendJob.findUnique({
          where: { id: jobId },
          select: { templateEnvelopeId: true, status: true },
        }));
      if (!job || job.status !== 'RUNNING') return false;
      if (Date.now() >= cap) {
        log.warn({ jobId }, 'bulk send stopped: time limit');
        await db(() => endBulkSendJob(jobId, 'FAILED', NOT_SENT_JOB_CAP));
        return false;
      }

      const m = row.recipientMap as { name: string; email: string };
      if (!mayMailRecipient(m.email)) {
        await db(() =>
          withJobCounts(jobId, (tx) =>
            tx.bulkSendRow.updateMany({
              where: { id: row.id, status: 'PENDING', error: null },
              data: { status: 'SKIPPED_ALLOWLIST', error: 'Email not on allowlist (smtp_relay mode)' },
            })));
        continue;
      }

      // Begin the row. The signal is read again here, not only at the top of
      // the loop: a cancel may have arrived during the reads above. Then one
      // statement, compare-and-set on "untouched, in a job that is still
      // RUNNING": a row that an end of the job has just marked "Not sent" is
      // not begun, so that mark stays true, and no row of an ended job is begun.
      if (signal.stopped()) return false;
      let unanswered = false;
      const begun = await db(async () => {
        let count: number;
        try {
          ({ count } = await prisma.bulkSendRow.updateMany({
            where: { id: row.id, status: 'PENDING', error: null, job: { status: 'RUNNING' } },
            data: { error: ROW_SENDING },
          }));
        } catch (err) {
          unanswered = true;
          throw err;
        }
        if (count === 1 || !unanswered) return count === 1;
        // An earlier attempt failed without saying whether it had written.
        // If it had, the row reads as begun, and this loop is the only
        // thing that begins rows of this job.
        const now = await prisma.bulkSendRow.findUnique({ where: { id: row.id }, select: { status: true, error: true } });
        return now?.status === 'PENDING' && now.error === ROW_SENDING;
      });
      if (!begun) return false;
      // And once more before any work is done for it: a stop that arrived
      // while the row was being begun leaves it with no envelope at all.
      if (signal.stopped()) {
        await db(() =>
          withJobCounts(jobId, (tx) =>
            tx.bulkSendRow.updateMany({
              where: { id: row.id, status: 'PENDING', error: ROW_SENDING },
              data: { status: 'FAILED', error: NOT_SENT_NO_ENVELOPE },
            })));
        return false;
      }

      // `abandoned`: the row's deadline passed and nobody waits for it any
      // more. `phase` says how far it had got, which decides what is known.
      const flight = { abandoned: false, phase: 'preparing' as 'preparing' | 'sending' | 'settled' };
      const halted = () => flight.abandoned || signal.stopped();
      // The flight does the work and says how it ended; it writes nothing
      // about the outcome itself, so that a failure to write is never
      // mistaken for a failure of the work (recordOutcome).
      const fly = async (): Promise<FlightEnd> => {
        let envelopeId: string | null = null;
        try {
          ({ envelopeId } = await instantiateTemplate({
            ctx,
            templateId: job.templateEnvelopeId,
            roleMappings: { [args.targetRoleRecipientId]: { name: m.name, email: m.email } },
            // Its turn in the copy gate, behind its organisation's other copies:
            // a row waits rather than fails while its senders use templates.
            copyQueueMs: TEMPLATE_COPY_BULK_QUEUE_MS,
          }));
          // The durable "a send may follow" mark, before the send.
          const made = envelopeId;
          await db(() => prisma.bulkSendRow.update({ where: { id: row.id }, data: { envelopeId: made } }));
          // Immediately before the send: after a cancel, a lost place or a
          // passed deadline, no send is started. The draft stays, linked.
          if (halted()) return { kind: 'known', envelopeId, data: { status: 'FAILED', error: NOT_SENT_DRAFT_LEFT } };
          flight.phase = 'sending';
          sendingRows.add(row.id);
          try {
            await sendEnvelope({ ctx, envelopeId: made });
          } finally {
            sendingRows.delete(row.id);
          }
          return { kind: 'known', envelopeId, data: { status: 'DISPATCHED', error: null } };
        } catch (err) {
          // An error is not proof that nothing was sent: sendEnvelope can
          // throw after it has committed the send, or after the mail has
          // gone. The row says what the envelope's own record supports
          // (rowOutcome, as for a row no flight is left to settle), with the
          // error kept as the reason. Whatever this row said before (it may
          // have timed out as "may still be sent"), it is never made plain
          // "Failed" while its envelope has left DRAFT.
          return { kind: 'decide', envelopeId, failure: err instanceof Error ? err.message : String(err) };
        } finally {
          flight.phase = 'settled';
        }
      };

      const flying = fly();
      let end: FlightEnd;
      try {
        end = await withDeadline(flying, rowDeadlineMs);
      } catch (err) {
        if (!(err instanceof RowTimeout)) throw err;
        // Not on to the next row: this one may still be at work, and a second
        // beside it would be two rows in flight for one place in the queue.
        flight.abandoned = true;
        log.warn({ jobId, rowNumber: row.rowNumber, phase: flight.phase }, 'bulk send stopped: row did not finish in time');
        // If the flight ever returns, it corrects the row.
        void flying.then((late) => recordOutcome(row.id, late));
        // What is known of it now. Still preparing: it will not be sent (the
        // flight reads `abandoned` before it sends). Sending: it may yet go out.
        if (flight.phase !== 'settled') {
          const error = flight.phase === 'sending' ? MAY_STILL_BE_SENT : NOT_SENT_NO_ENVELOPE;
          await db(() =>
            withJobCounts(jobId, (tx) =>
              tx.bulkSendRow.updateMany({
                where: { id: row.id, status: 'PENDING', error: ROW_SENDING },
                data: { status: 'FAILED', error },
              })));
        }
        await db(() => endBulkSendJob(jobId, 'FAILED', NOT_SENT_ROW_STALLED));
        return false;
      }

      if (await recordOutcome(row.id, end)) {
        unrecordedInARow = 0;
        continue;
      }
      unrecorded += 1;
      unrecordedInARow += 1;
      if (unrecordedInARow >= BULK_MAX_UNRECORDED_ROWS) {
        // One row's outcome failing to record is a blip and the job goes on.
        // Several in a row is a database that is not answering: stop sending.
        throw new Error(`the outcomes of ${unrecordedInARow} rows in a row could not be recorded`);
      }
    }
    return !signal.stopped();
  }
}

/** How a row's flight ended: with an outcome it knows, or with an error, to be decided from the envelope's record. */
type FlightEnd =
  | { kind: 'known'; envelopeId: string | null; data: RowOutcome }
  | { kind: 'decide'; envelopeId: string | null; failure: string };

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
    await withJobCounts(job.id, (tx) =>
      tx.bulkSendRow.updateMany({
        where: { jobId: job.id, status: 'PENDING', error: null, envelopeId: null },
        data: { status: 'FAILED', error: NOT_SENT_INTERRUPTED },
      }));
    await settleBegunRows(job.id);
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
