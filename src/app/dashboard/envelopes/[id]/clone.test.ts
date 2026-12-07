import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Cloning copies the source's fields onto a fresh upload of each stored
 * original. Its canonical copy may differ from the source's (a newer
 * canonicalizer): the clone is a draft, reviewed on the server's canonical
 * copy before it is sent, so that is not refused. Refusals come back as state.
 */
const mocks = vi.hoisted(() => ({
  session: { user: { id: 'u_owner' }, orgId: 'org_1', role: 'SENDER' as 'ADMIN' | 'SENDER' | 'VIEWER' },
  findFirst: vi.fn(),
  readPdfFromStorage: vi.fn(),
  createDraft: vi.fn(),
  addEnvelopeFile: vi.fn(),
  addRecipient: vi.fn(),
  addField: vi.fn(),
  recordEnvelopeEvent: vi.fn(),
}));

vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/envelopes/service', () => ({
  createDraft: mocks.createDraft, addEnvelopeFile: mocks.addEnvelopeFile, addRecipient: mocks.addRecipient,
  addField: mocks.addField,
}));
vi.mock('@/lib/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/storage')>()),
  readPdfFromStorage: mocks.readPdfFromStorage,
}));
vi.mock('@/lib/envelopes/lifecycle', () => ({}));
vi.mock('@/lib/audit/envelope', () => ({ commitWithEnvelopeEvents: vi.fn(), recordEnvelopeEvent: mocks.recordEnvelopeEvent }));
// The organisation's stamp budget: the check before anything is written, and a
// refusal (stamp-budget.ts). The charge itself is addField's, with each row.
const budget = vi.hoisted(() => ({ charge: vi.fn(), room: vi.fn() }));
vi.mock('@/lib/envelopes/stamp-budget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/envelopes/stamp-budget')>()),
  chargeOrgStampBytes: budget.charge,
  assertOrgStampRoom: budget.room,
}));
vi.mock('@/lib/prisma', () => ({
  prisma: { envelope: { findFirst: mocks.findFirst }, field: { update: vi.fn() }, recipient: { update: vi.fn() } },
}));

import { cloneEnvelopeAction } from './actions';
import { UploadValidationError } from '@/lib/storage';
import { StampBudgetError } from '@/lib/envelopes/stamp-budget';

const source = {
  id: 'env_1', orgId: 'org_1', title: 'Contract', message: null, meta: null,
  items: [{
    id: 'item_1', title: 'contract.pdf', documentFileId: 'df_1',
    // Made by an older canonicalizer: the clone's copy will have other bytes.
    documentFile: { storagePath: 'org_1/a.pdf', canonicalSha256: 'c'.repeat(64) },
  }],
  recipients: [{ id: 'r1', email: 'ada@example.com', name: 'Ada', signingOrder: 1, recipientRole: 'SIGNER', meta: null }],
  fields: [{
    id: 'f1', envelopeItemId: 'item_1', recipientId: 'r1', type: 'SIGNATURE', page: 1,
    x: 0.1, y: 0.1, w: 0.3, h: 0.06, required: true, defaultValue: null, meta: null,
  }],
};
const clone = () => {
  const data = new FormData();
  data.set('envelopeId', 'env_1');
  return cloneEnvelopeAction({}, data);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.role = 'SENDER';
  mocks.findFirst.mockResolvedValue(source);
  mocks.createDraft.mockResolvedValue({ id: 'env_2' });
  mocks.addEnvelopeFile.mockResolvedValue({ item: { id: 'item_2' } });
  mocks.addRecipient.mockResolvedValue({ id: 'r2' });
  mocks.addField.mockResolvedValue({ id: 'f2' });
  mocks.readPdfFromStorage.mockResolvedValue(Buffer.from('%PDF-original'));
});

describe('cloneEnvelopeAction', () => {
  it('copies each document once, not bound to the source\'s canonical copy, so a newer canonical copy is accepted', async () => {
    await expect(clone()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env_2');

    expect(mocks.readPdfFromStorage).toHaveBeenCalledOnce();
    expect(mocks.readPdfFromStorage).toHaveBeenCalledWith('org_1/a.pdf');
    expect(mocks.addEnvelopeFile).toHaveBeenCalledOnce();
    const [args] = mocks.addEnvelopeFile.mock.calls[0]!;
    expect(args).toMatchObject({ envelopeId: 'env_2', buffer: Buffer.from('%PDF-original'), filename: 'contract.pdf' });
    expect(args).not.toHaveProperty('reviewedCanonicalSha256');
    expect(mocks.addField).toHaveBeenCalledWith(expect.objectContaining({ envelopeItemId: 'item_2', page: 1 }));
    expect(mocks.recordEnvelopeEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'envelope.cloned' }));
  });

  it('returns an upload refusal as state, naming the document', async () => {
    mocks.addEnvelopeFile.mockRejectedValue(new UploadValidationError('unsupported_content', 'This PDF has hidden layers.'));

    const result = await clone();

    expect(result.error).toMatch(/^"contract\.pdf" could not be copied: This PDF has hidden layers\. /);
    expect(mocks.addField).not.toHaveBeenCalled();
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('refuses a role that cannot create envelopes before reading any document', async () => {
    mocks.session.role = 'VIEWER';
    await expect(clone()).resolves.toEqual({ error: 'You do not have permission to create envelopes.' });
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.readPdfFromStorage).not.toHaveBeenCalled();
  });

  it('refuses a source holding a formula the evaluator cannot read, stored before such formulas were refused, before creating anything', async () => {
    mocks.findFirst.mockResolvedValue({
      ...source,
      fields: [...source.fields, { ...source.fields[0]!, id: 'f2', type: 'FORMULA', required: false, meta: { formula: '{'.repeat(2000) } }],
    });
    const result = await clone();
    expect(result.error).toMatch(/^This envelope cannot be copied\. A formula cannot be read as written \(Unclosed \{/);
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.readPdfFromStorage).not.toHaveBeenCalled();
  });

  it("renames a formula's references to the copy's fields, the rest of its text as written", async () => {
    mocks.findFirst.mockResolvedValue({
      ...source,
      fields: [
        ...source.fields,
        { ...source.fields[0]!, id: 'n1', type: 'NUMBER', required: false },
        { ...source.fields[0]!, id: 't1', type: 'FORMULA', required: false, meta: { formula: ' ( { n1 } + {elsewhere}) * 2' } },
      ],
    });
    mocks.addField.mockImplementation(async (args: { type: string }) => ({ id: `new-${args.type.toLowerCase()}` }));
    await expect(clone()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env_2');
    const { prisma } = await import('@/lib/prisma');
    expect(prisma.field.update).toHaveBeenCalledWith({
      where: { id: 'new-formula' }, data: { meta: { formula: ' ( {new-number} + {elsewhere}) * 2' } },
    });
  });

  it('copies a total over 80 fields as the builder stored it, past the 2,000 characters it was typed in', async () => {
    const ids = Array.from({ length: 80 }, (_, i) => `c${String(i).padStart(24, '0')}`);
    const formula = ids.map((id) => `{${id}}`).join('+');
    expect(formula.length).toBeGreaterThan(2000);
    mocks.findFirst.mockResolvedValue({
      ...source,
      fields: [
        ...source.fields,
        ...ids.map((id) => ({ ...source.fields[0]!, id, type: 'NUMBER', required: false })),
        { ...source.fields[0]!, id: 'total', type: 'FORMULA', required: false, meta: { formula } },
      ],
    });
    let n = 0;
    mocks.addField.mockImplementation(async () => ({ id: `d${String(++n).padStart(24, '0')}` }));
    await expect(clone()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env_2');
    const { prisma } = await import('@/lib/prisma');
    // The signature is copied first, so the 80 sources are 2..81 and the total 82.
    expect(prisma.field.update).toHaveBeenCalledWith({
      where: { id: `d${String(82).padStart(24, '0')}` },
      data: { meta: { formula: ids.map((_, i) => `{d${String(i + 2).padStart(24, '0')}}`).join('+') } },
    });
  });

  it('returns a missing envelope as state', async () => {
    mocks.findFirst.mockResolvedValue(null);
    await expect(clone()).resolves.toEqual({ error: 'Envelope not found.' });
  });

  it('runs one at a time per user, with the builder\'s document work, and frees the user however it ends', async () => {
    let finish!: () => void;
    mocks.addEnvelopeFile.mockImplementationOnce(async () => {
      await new Promise<void>((r) => { finish = r; });
      return { item: { id: 'item_2' } };
    });
    const first = clone();
    await new Promise((r) => setTimeout(r, 5));
    await expect(clone()).resolves.toEqual({
      error: 'Another of your documents is still being prepared. Wait for it to finish, then try again.',
    });
    expect(mocks.createDraft).toHaveBeenCalledOnce();
    finish();
    await expect(first).rejects.toThrow('REDIRECT:/dashboard/envelopes/env_2');

    // A thrown error frees the user too.
    mocks.addEnvelopeFile.mockRejectedValueOnce(new Error('Storage unavailable'));
    await expect(clone()).rejects.toThrow('Storage unavailable');
    await expect(clone()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env_2');
  });

  it('holds the copy\'s stamp images to the organisation\'s budget before anything is created, and is refused past it', async () => {
    const stamped = {
      ...source,
      fields: [...source.fields, {
        ...source.fields[0]!, id: 'f2', type: 'STAMP', meta: { stampImageBase64: 'QUJD'.repeat(10), stampMimeType: 'image/png' },
      }],
    };
    mocks.findFirst.mockResolvedValue(stamped);
    await expect(clone()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env_2');
    expect(budget.room).toHaveBeenCalledWith('org_1', 40);
    expect(budget.room.mock.invocationCallOrder[0]!).toBeLessThan(mocks.createDraft.mock.invocationCallOrder[0]!);
    // The action charges nothing itself: addField charges with each row.
    expect(budget.charge).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.findFirst.mockResolvedValue(stamped);
    budget.room.mockRejectedValueOnce(new StampBudgetError(1024 ** 3));
    const result = await clone();
    expect(result.error).toMatch(/^This envelope cannot be copied\. Your organisation has used its storage for stamp images/);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('returns a budget refusal while writing fields as state, naming the incomplete draft', async () => {
    mocks.addField.mockRejectedValueOnce(new StampBudgetError(1024 ** 3));
    const result = await clone();
    expect(result.error).toMatch(/^Your organisation has used its storage for stamp images.* The new draft "Copy of Contract" is incomplete/);
  });
});
