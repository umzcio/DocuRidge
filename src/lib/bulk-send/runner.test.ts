import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import { _resetBulkSendQueue, admitBulkSend } from './queue';
import {
  NOT_SENT_CANCELLED,
  NOT_SENT_INTERRUPTED,
  NOT_SENT_JOB_DEADLINE,
  NOT_SENT_ROW_TIMED_OUT,
  ROW_TIMED_OUT,
  _resetBulkSendSweep,
  endBulkSendJob,
  endInterruptedBulkSends,
  endInterruptedBulkSendsOnce,
  runBulkSendJob,
} from './runner';

const ctx = { userId: 'u_sender', orgId: 'org_1', role: 'SENDER' as const };
const never = { stopped: () => false };
const run = (jobId: string, extra: Partial<Parameters<typeof runBulkSendJob>[0]> = {}) =>
  runBulkSendJob({ jobId, ctx, targetRoleRecipientId: 'role_1', signal: never, ...extra });
const statuses = (jobId: string) => db.rowsOf(jobId).map((r) => r.status);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  vi.clearAllMocks();
  db.reset();
  _resetBulkSendQueue();
  _resetBulkSendSweep();
  let n = 0;
  mocks.instantiateTemplate.mockImplementation(async () => ({ envelopeId: `env_${++n}` }));
  mocks.sendEnvelope.mockResolvedValue(undefined);
  mocks.mayMailRecipient.mockReturnValue(true);
});

describe('runBulkSendJob — an ordinary job', () => {
  it('sends every row in order and ends COMPLETED with its counts', async () => {
    const job = db.addJob({ rowCount: 3 });
    await run(job.id);
    expect(statuses(job.id)).toEqual(['DISPATCHED', 'DISPATCHED', 'DISPATCHED']);
    expect(db.rowsOf(job.id).map((r) => r.envelopeId)).toEqual(['env_1', 'env_2', 'env_3']);
    expect(mocks.instantiateTemplate.mock.calls.map(([a]) => a.roleMappings.role_1.email)).toEqual([
      'signer0@example.com', 'signer1@example.com', 'signer2@example.com',
    ]);
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 3, failedRows: 0 });
    expect(db.job(job.id).completedAt).toBeInstanceOf(Date);
  });

  it('records a row that fails or is off the allowlist and goes on to the next', async () => {
    const job = db.addJob({ rowCount: 3 });
    mocks.sendEnvelope.mockRejectedValueOnce(new Error('Envelope has no required fields'));
    mocks.mayMailRecipient.mockImplementation((email: string) => email !== 'signer1@example.com');
    await run(job.id);
    expect(statuses(job.id)).toEqual(['FAILED', 'SKIPPED_ALLOWLIST', 'DISPATCHED']);
    expect(db.rowsOf(job.id)[0]!.error).toBe('Envelope has no required fields');
    expect(db.job(job.id)).toMatchObject({ status: 'COMPLETED', succeededRows: 1, failedRows: 2 });
  });

  it('does nothing for a job that is no longer PENDING when its turn comes', async () => {
    const job = db.addJob({ rowCount: 2, status: 'CANCELLED' });
    await run(job.id);
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(db.job(job.id).status).toBe('CANCELLED');
  });
});

describe('runBulkSendJob — deadlines', () => {
  it('stops at a row that outlasts its deadline: that row and the rest are marked, the job ends FAILED', async () => {
    const job = db.addJob({ rowCount: 4 });
    // Row 2's send never returns.
    mocks.sendEnvelope.mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise(() => undefined));
    const started = Date.now();
    await run(job.id, { rowDeadlineMs: 40 });
    expect(Date.now() - started).toBeLessThan(2_000);

    expect(statuses(job.id)).toEqual(['DISPATCHED', 'FAILED', 'FAILED', 'FAILED']);
    expect(db.rowsOf(job.id).map((r) => r.error)).toEqual([null, ROW_TIMED_OUT, NOT_SENT_ROW_TIMED_OUT, NOT_SENT_ROW_TIMED_OUT]);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 3 });
    // No row was started beside the one still in flight.
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(2);
  });

  it('does not send a row whose envelope was only instantiated after its deadline', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.instantiateTemplate.mockImplementationOnce(async () => {
      await sleep(80);
      return { envelopeId: 'env_late' };
    });
    await run(job.id, { rowDeadlineMs: 20 });
    await sleep(120);
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
    // The row keeps its timed-out state and points at the draft that was left.
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: ROW_TIMED_OUT, envelopeId: 'env_late' });
    expect(db.job(job.id).status).toBe('FAILED');
  });

  it('says so when a timed-out row was sent after all, and counts it', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.sendEnvelope.mockImplementationOnce(() => sleep(80));
    await run(job.id, { rowDeadlineMs: 20 });
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'FAILED', error: ROW_TIMED_OUT });
    await sleep(120);
    expect(db.rowsOf(job.id)[0]).toMatchObject({ status: 'DISPATCHED', error: null });
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 1 });
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(1);
  });

  it('stops between rows when the whole job is out of time', async () => {
    const job = db.addJob({ rowCount: 3 });
    // Row 1 is skipped (off the allowlist), but only after the job's time has run out.
    mocks.mayMailRecipient.mockImplementationOnce(() => {
      const until = Date.now() + 30;
      while (Date.now() < until) { /* the clock moves past the job deadline */ }
      return false;
    });
    await run(job.id, { jobDeadlineMs: 20 });
    expect(statuses(job.id)).toEqual(['SKIPPED_ALLOWLIST', 'FAILED', 'FAILED']);
    expect(db.rowsOf(job.id).map((r) => r.error).slice(1)).toEqual([NOT_SENT_JOB_DEADLINE, NOT_SENT_JOB_DEADLINE]);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 0, failedRows: 3 });
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
  });

  it('gives a row no longer than the job has left', async () => {
    const job = db.addJob({ rowCount: 2 });
    mocks.sendEnvelope.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    await run(job.id, { jobDeadlineMs: 40, rowDeadlineMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(db.job(job.id).status).toBe('FAILED');
    expect(statuses(job.id)).toEqual(['FAILED', 'FAILED']);
  });
});

describe('runBulkSendJob — stopping', () => {
  it('stops before the next row once the job was cancelled; the row in flight finishes and counts as sent', async () => {
    const job = db.addJob({ rowCount: 3 });
    mocks.sendEnvelope.mockImplementationOnce(async () => {
      // The owner cancels while row 1 is being sent.
      await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED);
    });
    await run(job.id);
    expect(statuses(job.id)).toEqual(['DISPATCHED', 'FAILED', 'FAILED']);
    expect(db.rowsOf(job.id).map((r) => r.error)).toEqual([null, NOT_SENT_CANCELLED, NOT_SENT_CANCELLED]);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(1);
  });

  it('stops before the next row when its signal says so', async () => {
    const job = db.addJob({ rowCount: 3 });
    let stopped = false;
    mocks.sendEnvelope.mockImplementationOnce(async () => { stopped = true; });
    await run(job.id, { signal: { stopped: () => stopped } });
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(1);
    expect(statuses(job.id)).toEqual(['DISPATCHED', 'PENDING', 'PENDING']);
    // Left RUNNING with rows PENDING: whoever stopped it ends it (a cancel), or the next look at it does.
    expect(await endInterruptedBulkSends({ jobId: job.id })).toBe(1);
    expect(db.job(job.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 2 });
  });

  it('a cancel during the last row keeps the job CANCELLED, with that row counted', async () => {
    const job = db.addJob({ rowCount: 1 });
    mocks.sendEnvelope.mockImplementationOnce(async () => {
      await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED);
    });
    await run(job.id);
    expect(db.job(job.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 0 });
  });
});

describe('endBulkSendJob', () => {
  it('ends an active job once: a second end changes nothing', async () => {
    const job = db.addJob({ rowCount: 2, status: 'RUNNING' });
    expect(await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED)).toBe(true);
    expect(await endBulkSendJob(job.id, 'FAILED', NOT_SENT_INTERRUPTED)).toBe(false);
    expect(db.job(job.id).status).toBe('CANCELLED');
    expect(db.rowsOf(job.id).map((r) => r.error)).toEqual([NOT_SENT_CANCELLED, NOT_SENT_CANCELLED]);
  });
});

describe('endInterruptedBulkSends — what a restart leaves behind', () => {
  it('ends a RUNNING or PENDING job no loop holds as FAILED, its PENDING rows marked not sent, rows already sent kept', async () => {
    const running = db.addJob({ rowCount: 3, status: 'RUNNING' });
    db.rowsOf(running.id)[0]!.status = 'DISPATCHED';
    const waiting = db.addJob({ rowCount: 2, status: 'PENDING', createdById: 'u_other' });
    const finished = db.addJob({ rowCount: 1, status: 'COMPLETED' });

    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(2);

    expect(db.job(running.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 2 });
    expect(db.job(running.id).completedAt).toBeInstanceOf(Date);
    expect(db.rowsOf(running.id).map((r) => r.error)).toEqual([null, NOT_SENT_INTERRUPTED, NOT_SENT_INTERRUPTED]);
    expect(db.job(waiting.id)).toMatchObject({ status: 'FAILED', succeededRows: 0, failedRows: 2 });
    expect(db.job(finished.id).status).toBe('COMPLETED');
    // Ended, never resumed: nothing was instantiated or sent.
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
      run: () => new Promise(() => undefined), onWaitExpired: async () => undefined, maxRunMs: 60_000, onError: () => undefined,
    });
    expect(await endInterruptedBulkSends({ orgId: 'org_1' })).toBe(0);
    expect(db.job(live.id).status).toBe('PENDING');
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
