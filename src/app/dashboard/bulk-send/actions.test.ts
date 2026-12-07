import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The bulk-send server actions over an in-memory stand-in for the two
 * bulk-send tables, with the real queue and send loop and everything below
 * them (template instantiation, sending, mail) mocked: the tests assert what
 * a refused upload cost, that it wrote and sent nothing, and how a job ends.
 */
type Role = 'ADMIN' | 'SENDER' | 'VIEWER';
const mocks = vi.hoisted(() => ({
  session: null as { user: { id: string; name: string; email: string }; orgId: string; role: Role } | null,
  envelopeFindFirst: vi.fn(),
  instantiateTemplate: vi.fn(),
  sendEnvelope: vi.fn(),
  mayMailRecipient: vi.fn(),
  checkRateLimit: vi.fn(),
  bulkFits: vi.fn(),
}));

vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/templates/service', () => ({ instantiateTemplate: mocks.instantiateTemplate }));
vi.mock('@/lib/envelopes/lifecycle', () => ({ sendEnvelope: mocks.sendEnvelope }));
vi.mock('@/lib/mail', () => ({ mayMailRecipient: mocks.mayMailRecipient }));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/storage-quota', async (actual) => ({
  ...(await actual<typeof import('@/lib/storage-quota')>()),
  assertBulkSendFits: mocks.bulkFits,
}));
vi.mock('@/lib/prisma', async () => {
  const { fakeDb } = await import('@/lib/bulk-send/__fixtures__/fake-db');
  return {
    prisma: {
      ...fakeDb.client,
      envelope: { findFirst: mocks.envelopeFindFirst, findUnique: fakeDb.client.envelope.findUnique },
    },
  };
});

import { cancelBulkSendAction, startBulkSendAction } from './actions';
import { StorageFullError } from '@/lib/storage-quota';
import { fakeDb as db } from '@/lib/bulk-send/__fixtures__/fake-db';
import {
  BULK_SEND_MAX_RUNNING,
  BULK_SEND_ORG_BUSY_MESSAGE,
  BULK_SEND_USER_BUSY_MESSAGE,
  _resetBulkSendQueue,
} from '@/lib/bulk-send/queue';
import {
  NOT_SENT_CANCELLED,
  NOT_SENT_DRAFT_LEFT,
  NOT_SENT_INTERRUPTED,
  ROW_SENDING,
  _resetBulkSendSweep,
  bulkRowView,
} from '@/lib/bulk-send/runner';

function actAs(userId: string, orgId = 'org_1', role: Role = 'SENDER') {
  mocks.session = { user: { id: userId, name: userId, email: `${userId}@example.com` }, orgId, role };
}

function upload(csv: string, name = 'recipients.csv'): FormData {
  const data = new FormData();
  data.set('templateId', 'tpl_1');
  data.set('csv', new File([csv], name, { type: 'text/csv' }));
  return data;
}

/** Runs the action; a queued job ends in a redirect, reported here as `{ redirect, jobId }`. */
async function start(form: FormData): Promise<{ ok?: boolean; error?: string; redirect?: string; jobId?: string }> {
  try {
    return await startBulkSendAction({ ok: false }, form);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.startsWith('REDIRECT:')) throw err;
    const redirect = message.slice('REDIRECT:'.length);
    return { redirect, jobId: redirect.split('/').pop() };
  }
}

async function started(form: FormData): Promise<string> {
  const result = await start(form);
  if (!result.jobId) throw new Error(`not started: ${result.error}`);
  expect(result.redirect).toBe(`/dashboard/bulk-send/${result.jobId}`);
  return result.jobId;
}

function cancel(jobId: string) {
  const data = new FormData();
  data.set('jobId', jobId);
  return cancelBulkSendAction({ ok: false }, data);
}

/** Lets queued send loops run as far as they can. */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Makes the next row sent wait inside sendEnvelope; the returned function lets it go on. */
function holdNextSend(): () => void {
  let resume!: () => void;
  mocks.sendEnvelope.mockImplementationOnce(() => new Promise<void>((resolve) => { resume = resolve; }));
  return () => resume();
}

function expectNothingWrittenOrSent() {
  expect(db.jobs).toHaveLength(0);
  expect(db.rows).toHaveLength(0);
  expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
  expect(mocks.sendEnvelope).not.toHaveBeenCalled();
}

const CSV = 'name,email\nAda,ada@example.com';

beforeEach(() => {
  vi.clearAllMocks();
  db.reset();
  _resetBulkSendQueue();
  _resetBulkSendSweep();
  actAs('u_sender');
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 5, retryAfterSeconds: 30 });
  mocks.envelopeFindFirst.mockResolvedValue({
    id: 'tpl_1',
    recipients: [{ id: 'role_1', recipientRole: 'SIGNER', signingOrder: 1 }],
  });
  mocks.mayMailRecipient.mockReturnValue(true);
  mocks.bulkFits.mockResolvedValue(undefined);
  let n = 0;
  mocks.instantiateTemplate.mockImplementation(async () => {
    const envelopeId = `env_${++n}`;
    db.setEnvelope(envelopeId);
    return { envelopeId };
  });
  mocks.sendEnvelope.mockImplementation(async ({ envelopeId }: { envelopeId: string }) => {
    db.setEnvelope(envelopeId, 'IN_PROGRESS', 'SENT');
  });
});

describe('startBulkSendAction — storage', () => {
  it('asks whether every row fits once sent, and refuses a job that would not before writing or sending anything', async () => {
    mocks.bulkFits.mockRejectedValue(new StorageFullError('org_quota', { needBytes: 900 * 1024 * 1024, leftBytes: 300 * 1024 * 1024 }));
    const result = await start(upload('name,email\nAda,ada@example.com\nGrace,grace@example.com'));
    expect(mocks.bulkFits).toHaveBeenCalledWith('org_1', 'tpl_1', 2);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^These 2 envelopes would need about 900 MB of storage once signed, and your organisation has 300 MB of its storage allowance left\. Nothing was sent\./);
    expectNothingWrittenOrSent();
  });

  it('says a volume short of space as such', async () => {
    mocks.bulkFits.mockRejectedValue(new StorageFullError('volume_low'));
    const result = await start(upload(CSV));
    expect(result.error).toMatch(/short of storage space/);
    expectNothingWrittenOrSent();
  });
});

describe('startBulkSendAction — ordinary use', () => {
  it('writes a job for a small CSV with each row trimmed and the address in lower case, then sends it', async () => {
    const jobId = await started(upload('Name, Email\r\nAda Lovelace, Ada@Example.com\r\n\r\nGrace Hopper,grace@example.com\r\n'));
    expect(db.job(jobId)).toMatchObject({ orgId: 'org_1', createdById: 'u_sender', totalRows: 2, csvFilename: 'recipients.csv' });
    expect(db.rowsOf(jobId).map((r) => [r.rowNumber, r.recipientMap])).toEqual([
      [2, { name: 'Ada Lovelace', email: 'ada@example.com' }],
      [3, { name: 'Grace Hopper', email: 'grace@example.com' }],
    ]);

    await settle();
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(2);
    expect(mocks.instantiateTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: 'tpl_1', roleMappings: { role_1: { name: 'Ada Lovelace', email: 'ada@example.com' } } }),
    );
    expect(mocks.sendEnvelope).toHaveBeenCalledTimes(2);
    expect(db.job(jobId)).toMatchObject({ status: 'COMPLETED', succeededRows: 2, failedRows: 0 });
    expect(db.rowsOf(jobId).map((r) => r.status)).toEqual(['DISPATCHED', 'DISPATCHED']);
  });

  it('names the row of an address that is not one', async () => {
    const result = await start(upload('name,email\nAda,ada@example.com\nGrace,grace.example.com'));
    expect(result).toEqual({ ok: false, error: 'Row 3: "grace.example.com" is not a valid email.' });
    expectNothingWrittenOrSent();
  });
});

describe('startBulkSendAction — an over-long email cell', () => {
  it('is refused by its length, before any pattern reads it and without echoing it back', async () => {
    // 'a@' + n dots + ' x' made the old pattern backtrack n² steps: 0.3 s here, 5 s at 80 KB.
    const evil = `a@${'.'.repeat(20_000)} x`;
    const before = performance.now();
    const result = await start(upload(`name,email\nAda,${evil}`));
    expect(result).toEqual({ ok: false, error: 'Row 2: email is longer than 320 characters.' });
    expect(performance.now() - before).toBeLessThan(200);
    expectNothingWrittenOrSent();
  });
});

describe('startBulkSendAction — who may start one, and how often', () => {
  it('refuses a VIEWER before the upload is read, counted or parsed', async () => {
    actAs('u_viewer', 'org_1', 'VIEWER');
    const readText = vi.spyOn(File.prototype, 'text');
    try {
      const result = await start(upload(CSV));
      expect(result).toEqual({ ok: false, error: 'You do not have permission to start a bulk send.' });
      expect(readText).not.toHaveBeenCalled();
    } finally {
      readText.mockRestore();
    }
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingWrittenOrSent();
  });

  it.each(['SENDER', 'ADMIN'] as const)('counts a %s against their own bulk-send limit', async (role) => {
    actAs('u_sender', 'org_1', role);
    await started(upload(CSV));
    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('bulk:org_1:u_sender', 'bulk_send_create');
    await settle();
  });

  it('refuses a throttled caller before the upload is read or parsed, with nothing written', async () => {
    mocks.checkRateLimit.mockResolvedValue({ allowed: false, count: 6, limit: 5, retryAfterSeconds: 30 });
    const readText = vi.spyOn(File.prototype, 'text');
    try {
      const result = await start(upload(CSV));
      expect(result).toEqual({
        ok: false,
        error: 'Too many bulk sends started in a short time. Wait a minute, then try again.',
      });
      expect(readText).not.toHaveBeenCalled();
    } finally {
      readText.mockRestore();
    }
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingWrittenOrSent();
  });
});

describe('startBulkSendAction — the size of the upload', () => {
  it('refuses a file over the size limit without reading it', async () => {
    const readText = vi.spyOn(File.prototype, 'text');
    try {
      const result = await start(upload(`name,email\n${'Ada,ada@example.com\n'.repeat(60_000)}`));
      expect(result).toEqual({ ok: false, error: 'CSV file is too large: the limit is 1 MB.' });
      expect(readText).not.toHaveBeenCalled();
    } finally {
      readText.mockRestore();
    }
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingWrittenOrSent();
  });

  it('reads a huge header in time linear in the file, whatever the number of rows under it', async () => {
    // 8,000 distinct columns over 8,000 one-character rows is 53 KB. The
    // first parser gave every row a property per column: 5 s and 3 GB of heap.
    const header = Array.from({ length: 8_000 }, (_, i) => `c${i.toString(36)}`).join(',');
    const before = performance.now();
    const result = await start(upload(`${header}\n${'x\n'.repeat(8_000)}`));
    expect(performance.now() - before).toBeLessThan(500);
    expect(result).toEqual({ ok: false, error: 'CSV must include columns named "name" and "email".' });
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingWrittenOrSent();
  });

  it('refuses more rows than the cap, saying how many it found', async () => {
    const before = performance.now();
    const result = await start(upload(`name,email\n${'Ada,ada@example.com\n'.repeat(50_000)}`));
    expect(performance.now() - before).toBeLessThan(500);
    expect(result).toEqual({ ok: false, error: 'Bulk send is capped at 200 rows; got 50000.' });
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingWrittenOrSent();
  });

  it('accepts a wide spreadsheet export: 200 rows under 300 columns, only name and email read', async () => {
    const extra = Array.from({ length: 298 }, (_, i) => `extra${i}`);
    const header = ['email', ...extra, 'name'].join(',');
    const row = (i: number) => [`signer${i}@example.com`, ...extra.map(() => 'x'), `Signer ${i}`].join(',');
    const jobId = await started(upload(`${header}\n${Array.from({ length: 200 }, (_, i) => row(i)).join('\n')}`));
    const stored = db.rowsOf(jobId);
    expect(stored).toHaveLength(200);
    expect(stored[199]).toMatchObject({ rowNumber: 201, recipientMap: { name: 'Signer 199', email: 'signer199@example.com' } });
    await settle();
    expect(db.job(jobId)).toMatchObject({ status: 'COMPLETED', succeededRows: 200 });
  });
});

describe('startBulkSendAction — row values', () => {
  it('accepts a name of 120 characters and refuses one of 121, with nothing written', async () => {
    await started(upload(`name,email\n${'N'.repeat(120)},ada@example.com`));
    await settle();
    db.reset();
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 2, limit: 5, retryAfterSeconds: 30 });

    const result = await start(upload(`name,email\nAda,ada@example.com\n${'N'.repeat(121)},grace@example.com`));
    expect(result).toEqual({ ok: false, error: 'Row 3: name is longer than 120 characters.' });
    expectNothingWrittenOrSent();
  });

  it.each([
    ['a NUL', 'A\u0000da'],
    ['a bell', 'A\u0007da'],
    ['a C1 control', 'A\u0085da'],
    ['a line separator', 'Ada Lovelace'],
  ])('refuses a name holding %s, with nothing written', async (_what, name) => {
    const result = await start(upload(`name,email\n${name},ada@example.com`));
    expect(result).toEqual({ ok: false, error: 'Row 2: name contains unsupported characters.' });
    expectNothingWrittenOrSent();
  });

  it('stores a tab inside a name as a space', async () => {
    const jobId = await started(upload('name,email\nAda\tLovelace,ada@example.com'));
    expect(db.rowsOf(jobId)[0]!.recipientMap).toEqual({ name: 'Ada Lovelace', email: 'ada@example.com' });
    await settle();
  });

  it('refuses an address holding a control character, without echoing it', async () => {
    const result = await start(upload('name,email\nAda,a\u0000da@example.com'));
    expect(result).toEqual({ ok: false, error: 'Row 2: email contains unsupported characters.' });
    expectNothingWrittenOrSent();
  });
});

describe('startBulkSendAction — the queue', () => {
  it('refuses a second job from a user whose first is still running, with nothing more written', async () => {
    const letFirstFinish = holdNextSend();
    const first = await started(upload(CSV));
    await settle();
    expect(db.job(first).status).toBe('RUNNING');

    const second = await start(upload(CSV));
    expect(second).toEqual({ ok: false, error: BULK_SEND_USER_BUSY_MESSAGE });
    expect(db.jobs).toHaveLength(1);

    // Once the first job has finished, the same user can start another.
    letFirstFinish();
    await settle();
    expect(db.job(first).status).toBe('COMPLETED');
    await started(upload(CSV));
    await settle();
  });

  it('queues a job when every place is taken: written as PENDING, sent when a place is free', async () => {
    const finish: Array<() => void> = [];
    for (let i = 0; i < BULK_SEND_MAX_RUNNING; i++) {
      actAs(`u_busy_${i}`, `org_busy_${i}`);
      finish.push(holdNextSend());
      await started(upload(CSV));
      await settle();
    }
    actAs('u_late', 'org_late');
    const late = await started(upload(CSV));
    await settle();
    expect(db.job(late).status).toBe('PENDING');
    expect(db.rowsOf(late).map((r) => r.status)).toEqual(['PENDING']);
    expect(mocks.sendEnvelope).toHaveBeenCalledTimes(BULK_SEND_MAX_RUNNING);

    finish[0]!();
    await settle();
    expect(db.job(late)).toMatchObject({ status: 'COMPLETED', succeededRows: 1 });
    finish[1]?.();
    await settle();
  });

  it('runs one job of an organisation at a time, queues its next two, and refuses a fourth with nothing written', async () => {
    const letFirstFinish = holdNextSend();
    actAs('u_a1');
    const first = await started(upload(CSV));
    await settle();
    actAs('u_a2');
    const second = await started(upload(CSV));
    actAs('u_a3');
    await started(upload(CSV));
    await settle();
    // A place is free, but it is not this organisation's to take.
    expect(db.job(second).status).toBe('PENDING');

    actAs('u_a4');
    const fourth = await start(upload(CSV));
    expect(fourth).toEqual({ ok: false, error: BULK_SEND_ORG_BUSY_MESSAGE });
    expect(db.jobs).toHaveLength(3);

    // Another organisation gets the free place at once.
    actAs('u_b1', 'org_2');
    const other = await started(upload(CSV));
    await settle();
    expect(db.job(other).status).toBe('COMPLETED');

    letFirstFinish();
    await settle();
    expect(db.job(first).status).toBe('COMPLETED');
    expect(db.job(second).status).toBe('COMPLETED');
  });

  it('gives the reservation back when the job could not be written', async () => {
    db.fault.error = new Error('database is down');
    await expect(start(upload(CSV))).rejects.toThrow('database is down');
    db.fault.error = null;
    await started(upload(CSV));
    await settle();
  });

  it('takes no place for an upload it refuses', async () => {
    expect((await start(upload('name,email\nAda,not-an-address'))).ok).toBe(false);
    await started(upload(CSV));
    await settle();
  });
});

describe('startBulkSendAction — jobs a restart left behind', () => {
  it('ends the organisation\'s stale RUNNING job as interrupted before starting a new one, and resumes nothing', async () => {
    // Written by a process that is gone: no loop here holds it.
    const stale = db.addJob({ rowCount: 3, status: 'RUNNING', createdById: 'u_sender' });
    db.rowsOf(stale.id)[0]!.status = 'DISPATCHED';

    const jobId = await started(upload(CSV));
    await settle();

    expect(db.job(stale.id)).toMatchObject({ status: 'FAILED', succeededRows: 1, failedRows: 2 });
    expect(db.rowsOf(stale.id).map((r) => r.error)).toEqual([null, NOT_SENT_INTERRUPTED, NOT_SENT_INTERRUPTED]);
    // Only the new job's one row was sent.
    expect(db.job(jobId).status).toBe('COMPLETED');
    expect(mocks.sendEnvelope).toHaveBeenCalledTimes(1);
  });
});

describe('cancelBulkSendAction', () => {
  const threeRows = 'name,email\nAda,ada@example.com\nGrace,grace@example.com\nAlan,alan@example.com';

  it('during a send: that row shows Sending until it is done and then Sent; the rest are marked not sent and never sent', async () => {
    const letRowFinish = holdNextSend();
    const jobId = await started(upload(threeRows));
    await settle();

    expect(await cancel(jobId)).toEqual({ ok: true });
    expect(db.job(jobId).status).toBe('CANCELLED');
    // The page right after the cancel says nothing it does not know.
    expect(db.rowsOf(jobId).map((r) => bulkRowView(r))).toEqual(['sending', 'not_sent', 'not_sent']);
    expect(db.rowsOf(jobId)[0]).toMatchObject({ status: 'PENDING', error: ROW_SENDING, envelopeId: 'env_1' });
    letRowFinish();
    await settle();

    expect(db.rowsOf(jobId).map((r) => r.status)).toEqual(['DISPATCHED', 'FAILED', 'FAILED']);
    expect(db.rowsOf(jobId).map((r) => r.error)).toEqual([null, NOT_SENT_CANCELLED, NOT_SENT_CANCELLED]);
    expect(db.job(jobId)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
    expect(mocks.sendEnvelope).toHaveBeenCalledTimes(1);
    // The user's place is free again.
    await started(upload(CSV));
    await settle();
  });

  it('while an envelope is being prepared: no send is started afterwards, and the row links the unsent draft', async () => {
    let releaseInstantiate!: () => void;
    mocks.instantiateTemplate.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseInstantiate = () => {
          db.setEnvelope('env_A');
          resolve({ envelopeId: 'env_A' });
        };
      }),
    );
    const jobId = await started(upload(threeRows));
    await settle();

    expect(await cancel(jobId)).toEqual({ ok: true });
    expect(db.rowsOf(jobId).map((r) => bulkRowView(r))).toEqual(['sending', 'not_sent', 'not_sent']);
    releaseInstantiate();
    await settle();

    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
    expect(db.rowsOf(jobId)[0]).toMatchObject({ status: 'FAILED', error: NOT_SENT_DRAFT_LEFT, envelopeId: 'env_A' });
    expect(db.job(jobId)).toMatchObject({ status: 'CANCELLED', succeededRows: 0, failedRows: 3 });
  });

  it('takes a waiting job off the queue: it is never sent', async () => {
    const finish: Array<() => void> = [];
    for (let i = 0; i < BULK_SEND_MAX_RUNNING; i++) {
      actAs(`u_busy_${i}`, `org_busy_${i}`);
      finish.push(holdNextSend());
      await started(upload(CSV));
      await settle();
    }
    actAs('u_late', 'org_late');
    const late = await started(upload(threeRows));
    expect(await cancel(late)).toEqual({ ok: true });
    for (const f of finish) f();
    await settle();

    expect(db.job(late)).toMatchObject({ status: 'CANCELLED', succeededRows: 0, failedRows: 3 });
    expect(mocks.sendEnvelope).toHaveBeenCalledTimes(BULK_SEND_MAX_RUNNING);
  });

  it('lets an ADMIN cancel a colleague\'s job, and refuses another SENDER, a VIEWER and another organisation', async () => {
    const letRowFinish = holdNextSend();
    const jobId = await started(upload(threeRows));
    await settle();

    actAs('u_other_sender');
    expect(await cancel(jobId)).toEqual({ ok: false, error: 'You do not have permission to cancel this bulk send.' });
    actAs('u_viewer', 'org_1', 'VIEWER');
    expect(await cancel(jobId)).toEqual({ ok: false, error: 'You do not have permission to cancel this bulk send.' });
    actAs('u_outsider', 'org_2', 'ADMIN');
    expect(await cancel(jobId)).toEqual({ ok: false, error: 'Bulk send not found.' });
    expect(db.job(jobId).status).toBe('RUNNING');

    actAs('u_admin', 'org_1', 'ADMIN');
    expect(await cancel(jobId)).toEqual({ ok: true });
    expect(db.job(jobId).status).toBe('CANCELLED');
    letRowFinish();
    await settle();
  });

  it('leaves a job that has already ended as it ended', async () => {
    const jobId = await started(upload(CSV));
    await settle();
    expect(db.job(jobId).status).toBe('COMPLETED');
    expect(await cancel(jobId)).toEqual({ ok: true });
    expect(db.job(jobId)).toMatchObject({ status: 'COMPLETED', succeededRows: 1, failedRows: 0 });
  });

  it('ends a job a restart left RUNNING, which no loop holds, as cancelled, its row in flight settled from the envelope', async () => {
    const stale = db.addJob({ rowCount: 3, status: 'RUNNING', createdById: 'u_sender' });
    // The process died after this row's invitation went out and before the row was updated.
    Object.assign(db.rowsOf(stale.id)[0]!, { error: ROW_SENDING, envelopeId: 'env_old' });
    db.setEnvelope('env_old', 'IN_PROGRESS', 'SENT');
    expect(await cancel(stale.id)).toEqual({ ok: true });
    expect(db.rowsOf(stale.id).map((r) => bulkRowView(r))).toEqual(['sent', 'not_sent', 'not_sent']);
    expect(db.job(stale.id)).toMatchObject({ status: 'CANCELLED', succeededRows: 1, failedRows: 2 });
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('requires a session', async () => {
    mocks.session = null;
    expect(await cancel('job_1')).toEqual({ ok: false, error: 'Sign in required.' });
  });
});
