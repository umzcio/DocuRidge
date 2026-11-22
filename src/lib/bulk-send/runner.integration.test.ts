import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The bulk-send runner's own SQL against a real Postgres: the job row lock
 * that serialises row changes and their counts (`SELECT … FOR UPDATE` in
 * withJobCounts), the begin compare-and-set with its relation filter, the
 * sweep's relation filter, and the envelope lookup that settles a row.
 * runner.test.ts covers the rules themselves over an in-memory stand-in,
 * which has no locks and no transactions.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/bulk-send/runner.integration.test.ts
 *
 * Use a throwaway database. Each run leaves an organisation, a user and a
 * few envelopes of its own behind; its bulk-send jobs are deleted.
 *
 * Template instantiation, sending and mail are stand-ins that write the
 * rows the real ones would leave (an envelope with one recipient, then its
 * status and the recipient's send status): the runner's writes and reads
 * are what is under test.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

const mocks = vi.hoisted(() => ({
  instantiateTemplate: vi.fn(),
  sendEnvelope: vi.fn(),
}));
vi.mock('../templates/service', () => ({ instantiateTemplate: mocks.instantiateTemplate }));
vi.mock('../envelopes/lifecycle', () => ({ sendEnvelope: mocks.sendEnvelope }));
vi.mock('../mail', () => ({ mayMailRecipient: () => true }));
vi.mock('../logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { prisma } from '../prisma';
import { _resetBulkSendQueue } from './queue';
import {
  NOT_SENT_CANCELLED,
  NOT_SENT_INTERRUPTED,
  ROW_SENDING,
  _resetBulkSendSweep,
  bulkRowView,
  endBulkSendJob,
  endInterruptedBulkSends,
  runBulkSendJob,
  withJobCounts,
} from './runner';

const run = randomUUID().slice(0, 8);
let orgId = '';
let userId = '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function addJob(rowCount: number, status: 'PENDING' | 'RUNNING' | 'CANCELLED' = 'RUNNING'): Promise<string> {
  const job = await prisma.bulkSendJob.create({
    data: {
      orgId, createdById: userId, templateEnvelopeId: `tpl-${run}`, status,
      totalRows: rowCount, csvFilename: 'integration.csv', csvSha256: 'x',
    },
  });
  await prisma.bulkSendRow.createMany({
    data: Array.from({ length: rowCount }, (_, i) => ({
      jobId: job.id, rowNumber: i + 2, recipientMap: { name: `Signer ${i}`, email: `signer${i}@example.com` },
    })),
  });
  return job.id;
}

async function addEnvelope(status: 'DRAFT' | 'SENT' | 'IN_PROGRESS', sendStatus: 'NOT_SENT' | 'SENT' | 'FAILED'): Promise<string> {
  const envelope = await prisma.envelope.create({
    data: {
      orgId, createdById: userId, type: 'DOCUMENT', title: `bulk-send ${run}`, status,
      recipients: { create: [{ email: 'signer@example.com', name: 'Signer', signingOrder: 1, sendStatus }] },
    },
  });
  return envelope.id;
}

const rowsOf = (jobId: string) => prisma.bulkSendRow.findMany({ where: { jobId }, orderBy: { rowNumber: 'asc' } });
const jobOf = (jobId: string) => prisma.bulkSendJob.findUniqueOrThrow({ where: { id: jobId } });
const viewsOf = async (jobId: string) => (await rowsOf(jobId)).map((r) => bulkRowView(r));
const ctx = () => ({ userId, orgId, role: 'SENDER' as const });

describe.skipIf(!TEST_DATABASE_URL)('the bulk-send runner against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `bulk-send ${run}`, slug: `bulk-send-${run}` } });
    const user = await prisma.user.create({ data: { email: `bulk-send-${run}@example.com`, name: 'Bulk Send' } });
    orgId = org.id;
    userId = user.id;
  });
  beforeEach(() => {
    vi.clearAllMocks();
    _resetBulkSendQueue();
    _resetBulkSendSweep();
    mocks.instantiateTemplate.mockImplementation(async () => ({ envelopeId: await addEnvelope('DRAFT', 'NOT_SENT') }));
    mocks.sendEnvelope.mockImplementation(async ({ envelopeId }: { envelopeId: string }) => {
      await prisma.envelope.update({
        where: { id: envelopeId },
        data: { status: 'IN_PROGRESS', recipients: { updateMany: { where: {}, data: { sendStatus: 'SENT' } } } },
      });
    });
  });
  afterAll(async () => {
    await prisma.bulkSendJob.deleteMany({ where: { orgId } });
    await prisma.$disconnect();
  });

  it('two row changes on one job at once run one after the other, and the counts are right after both', async () => {
    const jobId = await addJob(3);
    const [first, second] = await rowsOf(jobId);
    const done: string[] = [];

    // A holds the job's lock for 400 ms after changing its row.
    const a = withJobCounts(jobId, async (tx) => {
      await tx.bulkSendRow.update({ where: { id: first!.id }, data: { status: 'DISPATCHED' } });
      await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.4)`;
    }).then(() => done.push('a'));
    await sleep(100);
    // B starts while A is open. Without the lock it would count before A commits and write 0 sent.
    const startedB = Date.now();
    const b = withJobCounts(jobId, (tx) =>
      tx.bulkSendRow.update({ where: { id: second!.id }, data: { status: 'FAILED', error: 'x' } }),
    ).then(() => done.push('b'));
    await Promise.all([a, b]);

    expect(done).toEqual(['a', 'b']);
    expect(Date.now() - startedB).toBeGreaterThanOrEqual(200);
    expect(await jobOf(jobId)).toMatchObject({ succeededRows: 1, failedRows: 1 });
  });

  it('many row changes at once leave the counts equal to the rows', async () => {
    const jobId = await addJob(12);
    const rows = await rowsOf(jobId);
    await Promise.all(rows.map((row, i) =>
      withJobCounts(jobId, (tx) =>
        tx.bulkSendRow.update({ where: { id: row.id }, data: { status: i % 3 === 0 ? 'FAILED' : 'DISPATCHED' } }))));
    expect(await jobOf(jobId)).toMatchObject({ succeededRows: 8, failedRows: 4 });
  });

  it('a cancel that arrives while a row change holds the lock waits for it, then ends the job with both counted', async () => {
    const jobId = await addJob(3);
    const [first] = await rowsOf(jobId);
    await prisma.bulkSendRow.update({ where: { id: first!.id }, data: { error: ROW_SENDING } });

    const settle = withJobCounts(jobId, async (tx) => {
      await tx.bulkSendRow.update({ where: { id: first!.id }, data: { status: 'DISPATCHED', error: null } });
      await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.3)`;
    });
    await sleep(100);
    const cancelled = endBulkSendJob(jobId, 'CANCELLED', NOT_SENT_CANCELLED);
    expect(await cancelled).toBe(true);
    await settle;

    expect(await viewsOf(jobId)).toEqual(['sent', 'not_sent', 'not_sent']);
    expect(await jobOf(jobId)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
    // A second end changes nothing.
    expect(await endBulkSendJob(jobId, 'FAILED', NOT_SENT_INTERRUPTED)).toBe(false);
    expect((await jobOf(jobId)).status).toBe('CANCELLED');
  });

  it('the loop sends every row and ends COMPLETED: claim, begin, envelope mark, outcome and counts', async () => {
    const jobId = await addJob(3, 'PENDING');
    await runBulkSendJob({ jobId, ctx: ctx(), targetRoleRecipientId: 'role_1', signal: { stopped: () => false } });

    const rows = await rowsOf(jobId);
    expect(rows.map((r) => r.status)).toEqual(['DISPATCHED', 'DISPATCHED', 'DISPATCHED']);
    expect(rows.every((r) => r.envelopeId !== null && r.error === null)).toBe(true);
    const job = await jobOf(jobId);
    expect(job).toMatchObject({ status: 'COMPLETED', succeededRows: 3, failedRows: 0 });
    expect(job.completedAt).toBeInstanceOf(Date);
  });

  it('a cancel during a send: no further row is begun, the row in flight ends as sent, the rest as not sent', async () => {
    const jobId = await addJob(3, 'PENDING');
    let stopped = false;
    let release!: () => void;
    const sendOne = mocks.sendEnvelope.getMockImplementation()!;
    mocks.sendEnvelope.mockImplementationOnce(async (args: { envelopeId: string }) => {
      await new Promise<void>((resolve) => { release = resolve; });
      await sendOne(args);
    });
    const loop = runBulkSendJob({ jobId, ctx: ctx(), targetRoleRecipientId: 'role_1', signal: { stopped: () => stopped } });
    while (!release) await sleep(20);

    // What the cancel action does: the signal, then the record.
    stopped = true;
    expect(await endBulkSendJob(jobId, 'CANCELLED', NOT_SENT_CANCELLED)).toBe(true);
    expect(await viewsOf(jobId)).toEqual(['sending', 'not_sent', 'not_sent']);
    release();
    await loop;

    expect(await viewsOf(jobId)).toEqual(['sent', 'not_sent', 'not_sent']);
    expect(await jobOf(jobId)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(1);
  });

  it('no row of a job that has ended is begun', async () => {
    const jobId = await addJob(2, 'CANCELLED');
    const [first] = await rowsOf(jobId);
    // The loop's begin, as it writes it.
    const begun = await prisma.bulkSendRow.updateMany({
      where: { id: first!.id, status: 'PENDING', error: null, job: { status: 'RUNNING' } },
      data: { error: ROW_SENDING },
    });
    expect(begun.count).toBe(0);
  });

  it('the sweep ends a job no loop holds and settles its row in flight from the envelope', async () => {
    const jobId = await addJob(4);
    const rows = await rowsOf(jobId);
    const mark = (i: number, envelopeId: string | null) =>
      prisma.bulkSendRow.update({ where: { id: rows[i]!.id }, data: { error: ROW_SENDING, envelopeId } });
    await mark(0, await addEnvelope('IN_PROGRESS', 'SENT'));
    await mark(1, await addEnvelope('DRAFT', 'NOT_SENT'));
    await mark(2, await addEnvelope('SENT', 'NOT_SENT'));

    expect(await endInterruptedBulkSends({ orgId, jobId })).toBe(1);
    expect(await viewsOf(jobId)).toEqual(['sent', 'not_sent', 'check', 'not_sent']);
    expect(await jobOf(jobId)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 3 });
  });

  it('the sweep settles the begun row of a job that had already ended', async () => {
    const jobId = await addJob(2, 'CANCELLED');
    const rows = await rowsOf(jobId);
    await prisma.bulkSendRow.update({
      where: { id: rows[0]!.id },
      data: { error: ROW_SENDING, envelopeId: await addEnvelope('IN_PROGRESS', 'SENT') },
    });
    await prisma.bulkSendRow.update({ where: { id: rows[1]!.id }, data: { status: 'FAILED', error: NOT_SENT_CANCELLED } });

    expect(await endInterruptedBulkSends({ orgId, jobId })).toBe(0);
    expect(await viewsOf(jobId)).toEqual(['sent', 'not_sent']);
    expect(await jobOf(jobId)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 1 });
  });
});
