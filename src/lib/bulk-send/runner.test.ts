import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  instantiateTemplate: vi.fn(),
  sendEnvelope: vi.fn(),
  mayMailRecipient: vi.fn(),
}));

vi.mock('../prisma', async () => ({ prisma: (await import('./__fixtures__/fake-db')).fakeDb.client }));
vi.mock('../templates/service', () => ({ instantiateTemplate: mocks.instantiateTemplate }));
vi.mock('../envelopes/lifecycle', () => ({ sendEnvelope: mocks.sendEnvelope }));
vi.mock('../mail', () => ({ mayMailRecipient: mocks.mayMailRecipient }));
vi.mock('../logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { fakeDb as db } from './__fixtures__/fake-db';
import { _resetBulkSendQueue, admitBulkSend, isBulkSendLive, signalBulkSend, stopBulkSend } from './queue';
import {
  MAY_HAVE_BEEN_SENT,
  MAY_STILL_BE_SENT,
  NOT_DELIVERED,
  NOT_SENT_CANCELLED,
  NOT_SENT_DB_DOWN,
  NOT_SENT_DRAFT_LEFT,
  NOT_SENT_INTERRUPTED,
  NOT_SENT_JOB_CAP,
  NOT_SENT_NO_ENVELOPE,
  NOT_SENT_ROW_STALLED,
  ROW_SENDING,
  _resetBulkSendSweep,
  bulkRowView,
  endBulkSendJob,
  endInterruptedBulkSends,
  endInterruptedBulkSendsOnce,
  runBulkSendJob,
} from './runner';

const ctx = { userId: 'u_sender', orgId: 'org_1', role: 'SENDER' as const };
const never = { stopped: () => false };
// Retries of a database write wait 1 ms here, not half a second and two.
const run = (jobId: string, extra: Partial<Parameters<typeof runBulkSendJob>[0]> = {}) =>
  runBulkSendJob({ jobId, ctx, targetRoleRecipientId: 'role_1', signal: never, retryDelaysMs: [1, 1], ...extra });
const statuses = (jobId: string) => db.rowsOf(jobId).map((r) => r.status);
const errors = (jobId: string) => db.rowsOf(jobId).map((r) => r.error);
const views = (jobId: string) => db.rowsOf(jobId).map((r) => bulkRowView(r));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const forever = () => new Promise<never>(() => undefined);

/** Every envelope sendEnvelope was called for: the people who were mailed. */
const mailed: string[] = [];
/** What the real sendEnvelope leaves behind once the invitation has gone. */
function recordSent(envelopeId: string) {
  mailed.push(envelopeId);
  db.setEnvelope(envelopeId, 'IN_PROGRESS', 'SENT');
}

/** The job's loop under the queue, as the start action runs it: cancel then works as the cancel action does. */
function runQueued(jobId: string, extra: Partial<Parameters<typeof runBulkSendJob>[0]> = {}): Promise<void> {
  const admission = admitBulkSend({ userId: 'u_sender', orgId: 'org_1' });
  if (!admission.ok) throw new Error(admission.error);
  return new Promise<void>((resolve, reject) => {
    admission.ticket.start(jobId, {
      run: (signal) =>
        runBulkSendJob({ jobId, ctx, targetRoleRecipientId: 'role_1', signal, retryDelaysMs: [1, 1], ...extra }).then(resolve, reject),
      onWaitExpired: async () => undefined,
      maxRunMs: 60_000,
      onError: reject,
    });
  });
}

/** What cancelBulkSendAction does once it has authorised the caller. */
async function cancelAsTheActionDoes(jobId: string) {
  signalBulkSend(jobId);
  try {
    await endBulkSendJob(jobId, 'CANCELLED', NOT_SENT_CANCELLED);
  } finally {
    stopBulkSend(jobId);
  }
}

/** A new process: nothing in memory survives. */
function restart() {
  _resetBulkSendQueue();
  _resetBulkSendSweep();
}

beforeEach(() => {
  vi.clearAllMocks();
  db.reset();
  restart();
  mailed.length = 0;
  let n = 0;
  mocks.instantiateTemplate.mockImplementation(async () => {
    const envelopeId = `env_${++n}`;
    db.setEnvelope(envelopeId);
    return { envelopeId };
  });
  mocks.sendEnvelope.mockImplementation(async ({ envelopeId }: { envelopeId: string }) => recordSent(envelopeId));
  mocks.mayMailRecipient.mockReturnValue(true);
});

afterEach(() => {
  // Spies on the database stand-in, with any failures still queued on them.
  vi.restoreAllMocks();
});

describe('runBulkSendJob — an ordinary job', () => {
  it('sends every row in order and ends COMPLETED with its counts', async () => {
    const job = db.addJob({ rowCount: 3 });
    await run(job.id);
    expect(statuses(job.id)).toEqual(['DISPATCHED', 'DISPATCHED', 'DISPATCHED']);
    expect(errors(job.id)).toEqual([null, null, null]);
    expect(db.rowsOf(job.id).map((r) => r.envelopeId)).toEqual(['env_1', 'env_2', 'env_3']);
    expect(mailed).toEqual(['env_1', 'env_2', 'env_3']);
    expect(mocks.instantiateTemplate.mock.calls.map(([a]) => a.roleMappings.role_1.email)).toEqual([
      'signer0@example.com', 'signer1@example.com', 'signer2@example.com',
    ]);
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 3, failedRows: 0 });
    expect(db.job(job.id).completedAt).toBeInstanceOf(Date);
  });

  it('records the envelope on the row before it sends it, and shows the row as sending meanwhile', async () => {
    const job = db.addJob({ rowCount: 1 });
    let seen: unknown;
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      seen = { ...db.rowsOf(job.id)[0] };
      recordSent(envelopeId);
    });
    await run(job.id);
    expect(seen).toMatchObject({ status: 'PENDING', error: ROW_SENDING, envelopeId: 'env_1' });
    expect(bulkRowView(seen as { status: string; error: string })).toBe('sending');
  });

  it('records a row that fails or is off the allowlist and goes on to the next', async () => {
    const job = db.addJob({ rowCount: 3 });
    mocks.sendEnvelope.mockRejectedValueOnce(new Error('Envelope has no required fields'));
    mocks.mayMailRecipient.mockImplementation((email: string) => email !== 'signer1@example.com');
    await run(job.id);
    expect(statuses(job.id)).toEqual(['FAILED', 'SKIPPED_ALLOWLIST', 'DISPATCHED']);
    // The send was refused while the envelope was still a draft: certainly not sent, and the row says why.
    expect(db.rowsOf(job.id)[0]).toMatchObject({
      error: 'Not sent: Envelope has no required fields (its draft is linked here and was not sent)',
      envelopeId: 'env_1',
    });
    expect(views(job.id)).toEqual(['not_sent', 'skipped', 'sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 1, failedRows: 2 });
  });

  it('does nothing for a job that is no longer PENDING when its turn comes', async () => {
    const job = db.addJob({ rowCount: 2, status: 'CANCELLED' });
    await run(job.id);
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(db.job(job.id).status).toBe('CANCELLED');
  });

  it('is not ended for taking long in total, as long as its rows keep completing', async () => {
    const job = db.addJob({ rowCount: 6 });
    mocks.sendEnvelope.mockImplementation(async ({ envelopeId }: { envelopeId: string }) => {
      await sleep(25);
      recordSent(envelopeId);
    });
    // Six rows of 25 ms: three times the row deadline in total.
    await run(job.id, { rowDeadlineMs: 50 });
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 6, failedRows: 0 });
  });
});

describe('a row whose instantiate or send throws', () => {
  it('instantiate throws: no envelope exists, the row is Failed with the error', async () => {
    const job = db.addJob({ rowCount: 1 });
    mocks.instantiateTemplate.mockRejectedValueOnce(new Error('Template not found'));
    await run(job.id);
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: 'Template not found', envelopeId: null });
    expect(views(job.id)).toEqual(['failed']);
  });

  it('the send throws after the invitation went out: the row is Sent, with a note, never Failed', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      throw new Error('Timed out waiting for the audit chain lock');
    });
    await run(job.id);
    expect(mailed).toEqual(['env_1', 'env_2']);
    expect(db.rowsOf(job.id)[0]).toMatchObject({
      status: 'DISPATCHED',
      envelopeId: 'env_1',
      error: 'Sent. A later step failed: Timed out waiting for the audit chain lock',
    });
    expect(views(job.id)).toEqual(['sent', 'sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 2, failedRows: 0 });
  });

  it('the send throws after the envelope left DRAFT with nothing recorded of the mail: "May have been sent", error kept', async () => {
    const job = db.addJob({ rowCount: 1 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      db.setEnvelope(envelopeId, 'SENT', 'NOT_SENT');
      throw new Error('prisma: connection reset');
    });
    await run(job.id);
    const row = db.rowsOf(job.id)[0]!;
    expect(row).toMatchObject({ status: 'FAILED', envelopeId: 'env_1' });
    expect(row.error).toBe(`${MAY_HAVE_BEEN_SENT} (prisma: connection reset)`);
    expect(bulkRowView(row)).toBe('check');
  });

  it('the send throws with the invitation recorded as failed: not delivered, envelope linked', async () => {
    const job = db.addJob({ rowCount: 1 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      db.setEnvelope(envelopeId, 'SENT', 'FAILED');
      throw new Error('The email was not delivered.');
    });
    await run(job.id);
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: NOT_DELIVERED, envelopeId: 'env_1' });
  });

  it('a throw after the row deadline never turns "may still be sent" into Failed', async () => {
    const job = db.addJob({ rowCount: 1 });
    let fire!: () => void;
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      db.setEnvelope(envelopeId, 'SENT', 'NOT_SENT');
      mailed.push(envelopeId);
      await new Promise<void>((resolve) => { fire = resolve; });
      throw new Error('prisma: connection reset');
    });
    await run(job.id, { rowDeadlineMs: 30 });
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: MAY_STILL_BE_SENT });
    fire();
    await sleep(30);
    const row = db.rowsOf(job.id)[0]!;
    expect(bulkRowView(row)).toBe('check');
    expect(row.error).toBe(`${MAY_HAVE_BEEN_SENT} (prisma: connection reset)`);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 0, failedRows: 1 });
  });
});

describe('the database fails while a row\'s outcome is being recorded', () => {
  /** Make the next `n` outcome transactions fail as a timed-out interactive transaction does. */
  function failNextTransactions(n: number) {
    const spy = vi.spyOn(db.client, '$transaction');
    for (let i = 0; i < n; i++) {
      spy.mockRejectedValueOnce(new Error('Transaction API error: Transaction already closed: the timeout for this transaction was 10000 ms'));
    }
    return spy;
  }

  it('a failure that passes is retried: the row is recorded as sent and the job goes on to its end', async () => {
    const job = db.addJob({ rowCount: 3 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      failNextTransactions(2); // the mail has gone; recording it fails twice, then works
    });
    await run(job.id);
    expect(mailed).toEqual(['env_1', 'env_2', 'env_3']);
    expect(views(job.id)).toEqual(['sent', 'sent', 'sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 3, failedRows: 0 });
  });

  it('a row whose outcome cannot be recorded is left as begun, and the rows after it are still sent', async () => {
    const job = db.addJob({ rowCount: 3 });
    let seen: string[] = [];
    mocks.sendEnvelope
      .mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
        recordSent(envelopeId);
        failNextTransactions(3); // every attempt for this row
      })
      .mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
        seen = views(job.id); // what the page shows while row 2 is being sent
        recordSent(envelopeId);
      });
    await run(job.id);
    // Row 1 was not called anything it was not known to be.
    expect(seen).toEqual(['sending', 'sending', 'pending']);
    expect(mailed).toEqual(['env_1', 'env_2', 'env_3']);
    // And at the end of the job, with the database answering again, it is settled from its envelope.
    expect(views(job.id)).toEqual(['sent', 'sent', 'sent']);
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'DISPATCHED', envelopeId: 'env_1' });
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 3, failedRows: 0 });
  });

  it('three rows in a row that cannot be recorded end the job FAILED: nothing more is sent, the rest say why', async () => {
    const job = db.addJob({ rowCount: 5 });
    mocks.sendEnvelope.mockImplementation(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      if (mailed.length <= 3) failNextTransactions(3);
    });
    await run(job.id);
    expect(mailed).toEqual(['env_1', 'env_2', 'env_3']);
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(3);
    expect(db.job(job.id).status).toBe('FAILED');
    expect(errors(job.id).slice(3)).toEqual([NOT_SENT_DB_DOWN, NOT_SENT_DB_DOWN]);
    // The three that were mailed are found sent from their envelopes, not guessed.
    expect(views(job.id)).toEqual(['sent', 'sent', 'sent', 'not_sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ succeededRows: 3, failedRows: 2 });
  });

  it('a failure between two that were recorded does not count towards ending the job', async () => {
    const job = db.addJob({ rowCount: 5 });
    mocks.sendEnvelope.mockImplementation(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      if (mailed.length % 2 === 1) failNextTransactions(3); // rows 1, 3 and 5
    });
    await run(job.id);
    expect(mailed).toHaveLength(5);
    expect(views(job.id)).toEqual(['sent', 'sent', 'sent', 'sent', 'sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 5, failedRows: 0 });
  });

  it('a database that stays down: the loop returns, its place is free, nothing more is sent, and the next look settles everything', async () => {
    const job = db.addJob({ rowCount: 3 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      db.fault.error = new Error('Can\'t reach database server');
    });
    await runQueued(job.id); // resolves: the loop does not throw
    await sleep(5);
    expect(isBulkSendLive(job.id)).toBe(false);
    expect(mailed).toEqual(['env_1']);
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(1);

    db.fault.error = null;
    expect(db.job(job.id).status).toBe('RUNNING');
    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(1);
    expect(views(job.id)).toEqual(['sent', 'not_sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 2 });
  });

  it('a read that fails once before a row is begun is retried, and the job completes', async () => {
    const job = db.addJob({ rowCount: 2 });
    vi.spyOn(db.client.bulkSendJob, 'findUnique').mockRejectedValueOnce(new Error('connection reset'));
    await run(job.id);
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 2, failedRows: 0 });
  });
});

describe('a cancel and the next row', () => {
  it('a signal set while the loop reads the job: no row is begun and no draft is made', async () => {
    const job = db.addJob({ rowCount: 2 });
    const findUnique = db.client.bulkSendJob.findUnique;
    const spy = vi.spyOn(db.client.bulkSendJob, 'findUnique').mockImplementationOnce(async (args) => {
      const found = await findUnique(args);
      signalBulkSend(job.id); // the cancel's signal lands while this read is in flight
      return found;
    });
    const loop = runQueued(job.id);
    await sleep(0);
    await cancelAsTheActionDoes(job.id);
    await loop;
    spy.mockRestore();
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(mailed).toEqual([]);
    expect(errors(job.id)).toEqual([NOT_SENT_CANCELLED, NOT_SENT_CANCELLED]);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 0, failedRows: 2 });
  });

  it('a signal set while the row is being begun: the row is not prepared, and says it was not sent', async () => {
    const job = db.addJob({ rowCount: 2 });
    const updateMany = db.client.bulkSendRow.updateMany;
    const spy = vi.spyOn(db.client.bulkSendRow, 'updateMany').mockImplementationOnce(async (args) => {
      const out = await updateMany(args);
      signalBulkSend(job.id); // lands while the begin is in flight
      return out;
    });
    const loop = runQueued(job.id);
    await sleep(0);
    await cancelAsTheActionDoes(job.id);
    await loop;
    spy.mockRestore();
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(views(job.id)).toEqual(['not_sent', 'not_sent']);
    expect(errors(job.id)).toEqual([NOT_SENT_NO_ENVELOPE, NOT_SENT_CANCELLED]);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 0, failedRows: 2 });
  });

  it('a job ended in the database is not begun on, whatever the loop last read', async () => {
    const job = db.addJob({ rowCount: 2 });
    const findUnique = db.client.bulkSendJob.findUnique;
    const spy = vi.spyOn(db.client.bulkSendJob, 'findUnique').mockImplementationOnce(async (args) => {
      const found = await findUnique(args);
      // Ended by another path, with no signal, right after the read; its rows are deliberately left untouched here.
      db.job(job.id).status = 'CANCELLED';
      return found;
    });
    await run(job.id);
    spy.mockRestore();
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(statuses(job.id)).toEqual(['PENDING', 'PENDING']);
    expect(errors(job.id)).toEqual([null, null]);
  });
});

describe('a cancel and the row in flight', () => {
  it('during instantiate: the row shows Sending, never "Not sent", and no mail goes out once the draft exists', async () => {
    const job = db.addJob({ rowCount: 3 });
    let releaseInstantiate!: () => void;
    mocks.instantiateTemplate.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseInstantiate = () => {
          db.setEnvelope('env_A');
          resolve({ envelopeId: 'env_A' });
        };
      }),
    );
    const loop = runQueued(job.id);
    await sleep(20);

    await cancelAsTheActionDoes(job.id);
    // What the page shows right after the cancel: the row at work is not claimed to be unsent.
    expect(views(job.id)).toEqual(['sending', 'not_sent', 'not_sent']);
    expect(errors(job.id).slice(1)).toEqual([NOT_SENT_CANCELLED, NOT_SENT_CANCELLED]);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 0, failedRows: 2 });

    releaseInstantiate();
    await loop;
    // No send was started after the cancel. The draft is linked from the row.
    expect(mailed).toEqual([]);
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: NOT_SENT_DRAFT_LEFT, envelopeId: 'env_A' });
    expect(views(job.id)).toEqual(['not_sent', 'not_sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 0, failedRows: 3 });
  });

  it('during the send: the row shows Sending until the send returns, then Sent; no other row is sent', async () => {
    const job = db.addJob({ rowCount: 3 });
    let releaseSend!: () => void;
    mocks.sendEnvelope.mockImplementationOnce(
      ({ envelopeId }: { envelopeId: string }) => new Promise<void>((resolve) => {
        releaseSend = () => {
          recordSent(envelopeId);
          resolve();
        };
      }),
    );
    const loop = runQueued(job.id);
    await sleep(20);

    await cancelAsTheActionDoes(job.id);
    expect(views(job.id)).toEqual(['sending', 'not_sent', 'not_sent']);
    expect(db.rowsOf(job.id)[0]!.envelopeId).toBe('env_1');

    releaseSend();
    await loop;
    expect(mailed).toEqual(['env_1']);
    expect(views(job.id)).toEqual(['sent', 'not_sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(1);
  });

  it('a row an end of the job has marked "Not sent" is never begun afterwards', async () => {
    const job = db.addJob({ rowCount: 3 });
    // The job is ended (not through the queue's signal) while row 1 is being sent.
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED);
    });
    await run(job.id);
    expect(mailed).toEqual(['env_1']);
    expect(views(job.id)).toEqual(['sent', 'not_sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
  });

  it('a loop told to stop does not call the job complete: its untouched rows stay untouched for whoever ends it', async () => {
    const job = db.addJob({ rowCount: 3 });
    let stopped = false;
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      stopped = true;
    });
    await run(job.id, { signal: { stopped: () => stopped } });
    expect(mailed).toEqual(['env_1']);
    expect(statuses(job.id)).toEqual(['DISPATCHED', 'PENDING', 'PENDING']);
    expect(db.job(job.id).status).toBe('RUNNING');
    // The next look at it ends it.
    expect(await endInterruptedBulkSends({ jobId: job.id })).toBe(1);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 2 });
    expect(errors(job.id).slice(1)).toEqual([NOT_SENT_INTERRUPTED, NOT_SENT_INTERRUPTED]);
  });
});

describe('a row that does not finish in time', () => {
  it('stuck in the send: it "may still be sent", the rest are not sent, the job ends FAILED and no row is started beside it', async () => {
    const job = db.addJob({ rowCount: 4 });
    mocks.sendEnvelope
      .mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => recordSent(envelopeId))
      .mockImplementationOnce(forever);
    const started = Date.now();
    await run(job.id, { rowDeadlineMs: 40 });
    expect(Date.now() - started).toBeLessThan(2_000);

    expect(views(job.id)).toEqual(['sent', 'check', 'not_sent', 'not_sent']);
    expect(db.rowsOf(job.id)[1]).toMatchObject({ error: MAY_STILL_BE_SENT, envelopeId: 'env_2' });
    expect(errors(job.id).slice(2)).toEqual([NOT_SENT_ROW_STALLED, NOT_SENT_ROW_STALLED]);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 3 });
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(2);
  });

  it('a send that returns after its deadline turns the row to Sent, and the counts follow', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      await sleep(80);
      recordSent(envelopeId);
    });
    await run(job.id, { rowDeadlineMs: 20 });
    expect(views(job.id)).toEqual(['check', 'not_sent']);
    await sleep(120);
    expect(views(job.id)).toEqual(['sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 1 });
    expect(mailed).toEqual(['env_1']);
  });

  it('stuck in instantiate: it is not sent, and is not sent when the draft arrives late, which the row then links', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.instantiateTemplate.mockImplementationOnce(async () => {
      await sleep(80);
      db.setEnvelope('env_late');
      return { envelopeId: 'env_late' };
    });
    await run(job.id, { rowDeadlineMs: 20 });
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: NOT_SENT_NO_ENVELOPE, envelopeId: null });
    await sleep(120);
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: NOT_SENT_DRAFT_LEFT, envelopeId: 'env_late' });
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 0, failedRows: 2 });
  });
});

describe('the cap on a job', () => {
  it('is checked between rows: the rows not reached say the job reached its time limit', async () => {
    const job = db.addJob({ rowCount: 3 });
    // Row 1 is skipped (off the allowlist), but only after the cap has passed.
    mocks.mayMailRecipient.mockImplementationOnce(() => {
      const until = Date.now() + 30;
      while (Date.now() < until) { /* the clock moves past the cap */ }
      return false;
    });
    await run(job.id, { jobMaxMs: 20 });
    expect(statuses(job.id)).toEqual(['SKIPPED_ALLOWLIST', 'FAILED', 'FAILED']);
    expect(errors(job.id).slice(1)).toEqual([NOT_SENT_JOB_CAP, NOT_SENT_JOB_CAP]);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 0, failedRows: 3 });
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
  });

  it('does not cut short a row that was begun before it: that row keeps its own deadline and its true outcome', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      await sleep(60);
      recordSent(envelopeId);
    });
    await run(job.id, { jobMaxMs: 20, rowDeadlineMs: 5_000 });
    expect(views(job.id)).toEqual(['sent', 'not_sent']);
    expect(errors(job.id)).toEqual([null, NOT_SENT_JOB_CAP]);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 1 });
  });
});

describe('endBulkSendJob', () => {
  it('ends an active job once: a second end changes nothing', async () => {
    const job = db.addJob({ rowCount: 2, status: 'RUNNING' });
    expect(await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED)).toBe(true);
    expect(await endBulkSendJob(job.id, 'FAILED', NOT_SENT_INTERRUPTED)).toBe(false);
    expect(db.job(job.id).status).toBe('CANCELLED');
    expect(errors(job.id)).toEqual([NOT_SENT_CANCELLED, NOT_SENT_CANCELLED]);
  });

  it('marks only untouched rows: a row whose work has begun is not called "Not sent"', async () => {
    const job = db.addJob({ rowCount: 3, status: 'RUNNING' });
    Object.assign(db.rowsOf(job.id)[0]!, { error: ROW_SENDING });
    Object.assign(db.rowsOf(job.id)[1]!, { error: ROW_SENDING, envelopeId: 'env_x' });
    await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED);
    expect(views(job.id)).toEqual(['sending', 'sending', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 0, failedRows: 1 });
  });
});

describe('what a restart leaves behind', () => {
  it('the mail went out but the row was not updated: the row is found Sent from the envelope, not "Not sent"', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.sendEnvelope.mockImplementationOnce(async ({ envelopeId }: { envelopeId: string }) => {
      recordSent(envelopeId);
      await forever(); // the process dies here
    });
    void run(job.id);
    await sleep(20);
    expect(mailed).toEqual(['env_1']);

    restart();
    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(1);
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'DISPATCHED', error: null, envelopeId: 'env_1' });
    expect(db.rowsOf(job.id)[1]).toMatchObject({ status: 'FAILED', error: NOT_SENT_INTERRUPTED });
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 1 });
    // Ended, never resumed.
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no envelope was recorded', null, null, null, 'FAILED', NOT_SENT_NO_ENVELOPE, 'not_sent'],
    ['the envelope is still a draft', 'env_x', 'DRAFT', 'NOT_SENT', 'FAILED', NOT_SENT_DRAFT_LEFT, 'not_sent'],
    ['the recipient is marked sent', 'env_x', 'SENT', 'SENT', 'DISPATCHED', null, 'sent'],
    ['the envelope has moved on since', 'env_x', 'COMPLETED', 'SENT', 'DISPATCHED', null, 'sent'],
    ['the invitation is recorded as failed', 'env_x', 'SENT', 'FAILED', 'FAILED', NOT_DELIVERED, 'failed'],
    ['the envelope left DRAFT and nothing more is recorded', 'env_x', 'SENT', 'NOT_SENT', 'FAILED', MAY_HAVE_BEEN_SENT, 'check'],
    ['the envelope cannot be found', 'env_gone', null, null, 'FAILED', MAY_HAVE_BEEN_SENT, 'check'],
  ] as const)('settles the row in flight from what is recorded: %s', async (_what, envelopeId, envStatus, sendStatus, status, error, view) => {
    const job = db.addJob({ rowCount: 2, status: 'RUNNING' });
    Object.assign(db.rowsOf(job.id)[0]!, { error: ROW_SENDING, envelopeId });
    if (envelopeId && envStatus) db.setEnvelope(envelopeId, envStatus, sendStatus ?? 'NOT_SENT');

    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(1);
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status, error, envelopeId });
    expect(bulkRowView(db.rowsOf(job.id)[0]!)).toBe(view);
    expect(db.rowsOf(job.id)[1]!.error).toBe(NOT_SENT_INTERRUPTED);
    expect(db.job(job.id).status).toBe('FAILED');
    expect(db.job(job.id).succeededRows + db.job(job.id).failedRows).toBe(2);
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('settles the rows of a job that had already ended when the process died with a row in flight', async () => {
    // Cancelled while row 1 was being sent; the process died before that send returned.
    const job = db.addJob({ rowCount: 3, status: 'CANCELLED' });
    Object.assign(db.rowsOf(job.id)[0]!, { error: ROW_SENDING, envelopeId: 'env_x' });
    db.setEnvelope('env_x', 'IN_PROGRESS', 'SENT');
    Object.assign(db.rowsOf(job.id)[1]!, { status: 'FAILED', error: NOT_SENT_CANCELLED });
    // Row 3 is as an end that was cut short would have left it.

    expect(await endInterruptedBulkSends({ orgId: 'org_1', jobId: job.id })).toBe(0);
    expect(views(job.id)).toEqual(['sent', 'not_sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
  });

  it('a send still in progress in this process is "may still be sent" even while its envelope reads DRAFT', async () => {
    const job = db.addJob({ rowCount: 2 });
    let releaseSend!: () => void;
    mocks.sendEnvelope.mockImplementationOnce(
      ({ envelopeId }: { envelopeId: string }) => new Promise<void>((resolve) => {
        releaseSend = () => {
          recordSent(envelopeId);
          resolve();
        };
      }),
    );
    // The loop lost its place (the queue's own limit) while its send was stuck: nothing holds the job.
    let lost = false;
    const loop = run(job.id, { signal: { stopped: () => lost } });
    await sleep(20);
    lost = true;

    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(1);
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: MAY_STILL_BE_SENT, envelopeId: 'env_1' });
    expect(views(job.id)).toEqual(['check', 'not_sent']);

    releaseSend();
    await loop;
    expect(views(job.id)).toEqual(['sent', 'not_sent']);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 1 });
  });

  it('ends a RUNNING or PENDING job no loop holds as FAILED, rows already sent kept, and leaves finished jobs alone', async () => {
    const running = db.addJob({ rowCount: 3, status: 'RUNNING' });
    Object.assign(db.rowsOf(running.id)[0]!, { status: 'DISPATCHED', envelopeId: 'env_1' });
    const waiting = db.addJob({ rowCount: 2, status: 'PENDING', createdById: 'u_other' });
    const finished = db.addJob({ rowCount: 1, status: 'COMPLETED' });
    Object.assign(db.rowsOf(finished.id)[0]!, { status: 'DISPATCHED' });

    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(2);

    expect(db.job(running.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 2 });
    expect(db.job(running.id).completedAt).toBeInstanceOf(Date);
    expect(errors(running.id)).toEqual([null, NOT_SENT_INTERRUPTED, NOT_SENT_INTERRUPTED]);
    expect(db.job(waiting.id)).toMatchObject({ status: 'FAILED', succeededRows: 0, failedRows: 2 });
    expect(db.job(finished.id).status).toBe('COMPLETED');
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('leaves alone a job this process holds, and a job whose creator is writing one right now', async () => {
    const live = db.addJob({ rowCount: 1, status: 'PENDING', createdById: 'u_live' });
    const admission = admitBulkSend({ userId: 'u_live', orgId: 'org_1' });
    if (!admission.ok) throw new Error(admission.error);
    // Reserved, job written, not yet handed to the queue.
    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(0);
    admission.ticket.start(live.id, {
      run: forever, onWaitExpired: async () => undefined, maxRunMs: 60_000, onError: () => undefined,
    });
    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(0);
    expect(db.job(live.id).status).toBe('PENDING');
  });

  it('a cancel of a waiting job is never overtaken by a sweep: the job ends CANCELLED, not interrupted', async () => {
    // Both places taken, so the job waits.
    for (const user of ['u_a', 'u_b']) {
      const holder = admitBulkSend({ userId: user, orgId: `org_${user}` });
      if (!holder.ok) throw new Error(holder.error);
      holder.ticket.start(`held_${user}`, { run: forever, onWaitExpired: async () => undefined, maxRunMs: 60_000, onError: () => undefined });
    }
    const job = db.addJob({ rowCount: 2, status: 'PENDING' });
    const admission = admitBulkSend({ userId: 'u_sender', orgId: 'org_1' });
    if (!admission.ok) throw new Error(admission.error);
    admission.ticket.start(job.id, { run: forever, onWaitExpired: async () => undefined, maxRunMs: 60_000, onError: () => undefined });

    // The cancel has signalled; before it writes, another request's sweep looks at the job.
    signalBulkSend(job.id);
    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(0);
    expect(db.job(job.id).status).toBe('PENDING');
    await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED);
    expect(stopBulkSend(job.id)).toBe('dequeued');
    expect(db.job(job.id).status).toBe('CANCELLED');
    expect(errors(job.id)).toEqual([NOT_SENT_CANCELLED, NOT_SENT_CANCELLED]);
  });

  it('keeps to its scope', async () => {
    const mine = db.addJob({ rowCount: 1, status: 'RUNNING' });
    const theirs = db.addJob({ rowCount: 1, status: 'RUNNING', orgId: 'org_2', createdById: 'u_them' });
    expect(await endInterruptedBulkSends({ orgId: 'org_1', jobId: theirs.id })).toBe(0);
    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(1);
    expect(db.job(mine.id).status).toBe('FAILED');
    expect(db.job(theirs.id).status).toBe('RUNNING');
  });

  it('once per process, ends every organisation\'s leftovers; a failed sweep is tried again', async () => {
    const a = db.addJob({ rowCount: 1, status: 'RUNNING', orgId: 'org_1' });
    const b = db.addJob({ rowCount: 1, status: 'PENDING', orgId: 'org_2', createdById: 'u_them' });
    db.fault.error = new Error('database is down');
    await endInterruptedBulkSendsOnce();
    db.fault.error = null;
    expect(db.job(a.id).status).toBe('RUNNING');

    await endInterruptedBulkSendsOnce();
    expect(db.job(a.id).status).toBe('FAILED');
    expect(db.job(b.id).status).toBe('FAILED');

    // Not again: a job that appears later is not this sweep's business.
    const later = db.addJob({ rowCount: 1, status: 'RUNNING', orgId: 'org_3', createdById: 'u_later' });
    await endInterruptedBulkSendsOnce();
    expect(db.job(later.id).status).toBe('RUNNING');
  });
});
