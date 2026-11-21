import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The bulk-send server action, with everything below it (prisma, template
 * instantiation, sending, mail) mocked, so the tests can assert what a
 * refused upload cost and that it wrote and sent nothing.
 */
const mocks = vi.hoisted(() => ({
  session: {
    user: { id: 'u_sender', name: 'Sender', email: 'sender@example.com' },
    orgId: 'org_1',
    role: 'SENDER' as 'ADMIN' | 'SENDER' | 'VIEWER',
  } as { user: { id: string; name: string; email: string }; orgId: string; role: 'ADMIN' | 'SENDER' | 'VIEWER' } | null,
  envelopeFindFirst: vi.fn(),
  jobCreate: vi.fn(),
  jobFindUnique: vi.fn(),
  jobUpdate: vi.fn(),
  rowCreateMany: vi.fn(),
  rowFindMany: vi.fn(),
  rowUpdate: vi.fn(),
  rowGroupBy: vi.fn(),
  instantiateTemplate: vi.fn(),
  sendEnvelope: vi.fn(),
  mayMailRecipient: vi.fn(),
  checkRateLimit: vi.fn(),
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
vi.mock('@/lib/prisma', () => {
  const client = {
    envelope: { findFirst: mocks.envelopeFindFirst },
    bulkSendJob: { create: mocks.jobCreate, findUnique: mocks.jobFindUnique, update: mocks.jobUpdate },
    bulkSendRow: {
      createMany: mocks.rowCreateMany,
      findMany: mocks.rowFindMany,
      update: mocks.rowUpdate,
      groupBy: mocks.rowGroupBy,
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
  };
  return { prisma: client };
});

import { startBulkSendAction } from './actions';

function upload(csv: string, name = 'recipients.csv'): FormData {
  const data = new FormData();
  data.set('templateId', 'tpl_1');
  data.set('csv', new File([csv], name, { type: 'text/csv' }));
  return data;
}

/** Runs the action; a started job ends in a redirect, reported here as `{ redirect }`. */
async function start(form: FormData): Promise<{ ok?: boolean; error?: string; redirect?: string }> {
  try {
    return await startBulkSendAction({ ok: false }, form);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('REDIRECT:')) return { redirect: message.slice('REDIRECT:'.length) };
    throw err;
  }
}

/** Lets the detached send loop of a started job run to its end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

function expectNothingWrittenOrSent() {
  expect(mocks.jobCreate).not.toHaveBeenCalled();
  expect(mocks.rowCreateMany).not.toHaveBeenCalled();
  expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
  expect(mocks.sendEnvelope).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = {
    user: { id: 'u_sender', name: 'Sender', email: 'sender@example.com' },
    orgId: 'org_1',
    role: 'SENDER',
  };
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 5, retryAfterSeconds: 30 });
  mocks.envelopeFindFirst.mockResolvedValue({
    id: 'tpl_1',
    recipients: [{ id: 'role_1', recipientRole: 'SIGNER', signingOrder: 1 }],
  });
  mocks.jobCreate.mockResolvedValue({ id: 'job_1' });
  mocks.jobFindUnique.mockResolvedValue({ templateEnvelopeId: 'tpl_1' });
  mocks.rowCreateMany.mockResolvedValue({ count: 0 });
  mocks.rowFindMany.mockResolvedValue([]);
  mocks.rowGroupBy.mockResolvedValue([]);
  mocks.mayMailRecipient.mockReturnValue(true);
  mocks.instantiateTemplate.mockResolvedValue({ envelopeId: 'env_new' });
});

describe('startBulkSendAction — ordinary use', () => {
  it('starts a job for a small CSV and stores each row trimmed, the address in lower case', async () => {
    const result = await start(upload('Name, Email\r\nAda Lovelace, Ada@Example.com\r\n\r\nGrace Hopper,grace@example.com\r\n'));
    expect(result.redirect).toBe('/dashboard/bulk-send/job_1');
    expect(mocks.jobCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ orgId: 'org_1', createdById: 'u_sender', totalRows: 2, csvFilename: 'recipients.csv' }),
    });
    expect(mocks.rowCreateMany).toHaveBeenCalledWith({
      data: [
        { jobId: 'job_1', rowNumber: 2, recipientMap: { name: 'Ada Lovelace', email: 'ada@example.com' } },
        { jobId: 'job_1', rowNumber: 3, recipientMap: { name: 'Grace Hopper', email: 'grace@example.com' } },
      ],
    });
    await settle();
  });

  it('sends one envelope per stored row', async () => {
    mocks.rowFindMany.mockResolvedValue([
      { id: 'row_1', recipientMap: { name: 'Ada', email: 'ada@example.com' } },
      { id: 'row_2', recipientMap: { name: 'Grace', email: 'grace@example.com' } },
    ]);
    await start(upload('name,email\nAda,ada@example.com\nGrace,grace@example.com'));
    await settle();
    expect(mocks.instantiateTemplate).toHaveBeenCalledTimes(2);
    expect(mocks.instantiateTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: 'tpl_1', roleMappings: { role_1: { name: 'Ada', email: 'ada@example.com' } } }),
    );
    expect(mocks.sendEnvelope).toHaveBeenCalledTimes(2);
    expect(mocks.jobUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'job_1' }, data: expect.objectContaining({ status: 'COMPLETED' }) }),
    );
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
    const started = performance.now();
    const result = await start(upload(`name,email\nAda,${evil}`));
    expect(result).toEqual({ ok: false, error: 'Row 2: email is longer than 320 characters.' });
    expect(performance.now() - started).toBeLessThan(200);
    expectNothingWrittenOrSent();
  });
});

describe('startBulkSendAction — who may start one, and how often', () => {
  it('refuses a VIEWER before the upload is read, counted or parsed', async () => {
    mocks.session!.role = 'VIEWER';
    const readText = vi.spyOn(File.prototype, 'text');
    try {
      const result = await start(upload('name,email\nAda,ada@example.com'));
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
    mocks.session!.role = role;
    const result = await start(upload('name,email\nAda,ada@example.com'));
    expect(result.redirect).toBe('/dashboard/bulk-send/job_1');
    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('bulk:org_1:u_sender', 'bulk_send_create');
    await settle();
  });

  it('refuses a throttled caller before the upload is read or parsed, with nothing written', async () => {
    mocks.checkRateLimit.mockResolvedValue({ allowed: false, count: 6, limit: 5, retryAfterSeconds: 30 });
    const readText = vi.spyOn(File.prototype, 'text');
    try {
      const result = await start(upload('name,email\nAda,ada@example.com'));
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

  it('refuses a huge header at once, whatever the number of rows under it', async () => {
    // 8,000 distinct columns over 8,000 one-character rows is 53 KB. The old
    // parser gave every row a property per column: 5 s and 3 GB of heap.
    const header = Array.from({ length: 8_000 }, (_, i) => `c${i.toString(36)}`).join(',');
    const started = performance.now();
    const result = await start(upload(`${header}\n${'x\n'.repeat(8_000)}`));
    expect(performance.now() - started).toBeLessThan(500);
    expect(result).toEqual({ ok: false, error: 'CSV has too many columns: the limit is 50.' });
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingWrittenOrSent();
  });

  it('refuses more rows than the cap, saying how many it found', async () => {
    const started = performance.now();
    const result = await start(upload(`name,email\n${'Ada,ada@example.com\n'.repeat(50_000)}`));
    expect(performance.now() - started).toBeLessThan(500);
    expect(result).toEqual({ ok: false, error: 'Bulk send is capped at 200 rows; got 50000.' });
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingWrittenOrSent();
  });

  it('accepts a full file: 200 rows under a header of 50 columns', async () => {
    const extra = Array.from({ length: 48 }, (_, i) => `extra${i}`);
    const header = ['email', ...extra, 'name'].join(',');
    const row = (i: number) => [`signer${i}@example.com`, ...extra.map(() => 'x'), `Signer ${i}`].join(',');
    const result = await start(upload(`${header}\n${Array.from({ length: 200 }, (_, i) => row(i)).join('\n')}`));
    expect(result.redirect).toBe('/dashboard/bulk-send/job_1');
    const stored = mocks.rowCreateMany.mock.calls[0]![0].data;
    expect(stored).toHaveLength(200);
    expect(stored[199]).toEqual({ jobId: 'job_1', rowNumber: 201, recipientMap: { name: 'Signer 199', email: 'signer199@example.com' } });
    await settle();
  });
});
