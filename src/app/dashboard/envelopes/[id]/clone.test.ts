import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Cloning copies the source's fields onto a fresh upload of each stored
 * original; the copy's canonical file must be the one those fields were
 * placed on (prepareDocumentsToCopy), or nothing is created.
 */
const mocks = vi.hoisted(() => ({
  session: { user: { id: 'u_owner' }, orgId: 'org_1', role: 'SENDER' as 'ADMIN' | 'SENDER' | 'VIEWER' },
  findFirst: vi.fn(),
  prepareDocumentsToCopy: vi.fn(),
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
  addField: mocks.addField, prepareDocumentsToCopy: mocks.prepareDocumentsToCopy,
}));
vi.mock('@/lib/envelopes/lifecycle', () => ({}));
vi.mock('@/lib/audit/envelope', () => ({ commitWithEnvelopeEvents: vi.fn(), recordEnvelopeEvent: mocks.recordEnvelopeEvent }));
vi.mock('@/lib/prisma', () => ({
  prisma: { envelope: { findFirst: mocks.findFirst }, field: { update: vi.fn() }, recipient: { update: vi.fn() } },
}));

import { cloneEnvelopeAction } from './actions';
import { UploadValidationError } from '@/lib/storage';

const source = {
  id: 'env_1', orgId: 'org_1', title: 'Contract', message: null, meta: null,
  items: [{ id: 'item_1', title: 'contract.pdf', documentFileId: 'df_1', documentFile: { storagePath: 'org_1/a.pdf' } }],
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
});

describe('cloneEnvelopeAction and the canonical copy the fields were placed on', () => {
  it('copies a document whose canonical copy is unchanged, bound to the source\'s sha256', async () => {
    const buffer = Buffer.from('%PDF-original');
    mocks.prepareDocumentsToCopy.mockResolvedValue([{ title: 'contract.pdf', buffer, canonicalSha256: 'c'.repeat(64) }]);

    await expect(clone()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env_2');

    expect(mocks.prepareDocumentsToCopy).toHaveBeenCalledWith(
      { userId: 'u_owner', orgId: 'org_1', role: 'SENDER' },
      [{ title: 'contract.pdf', documentFileId: 'df_1', storagePath: 'org_1/a.pdf' }],
    );
    expect(mocks.addEnvelopeFile).toHaveBeenCalledWith(expect.objectContaining({
      envelopeId: 'env_2', buffer, filename: 'contract.pdf', reviewedCanonicalSha256: 'c'.repeat(64),
    }));
    expect(mocks.addField).toHaveBeenCalledWith(expect.objectContaining({ envelopeItemId: 'item_2', page: 1 }));
  });

  it('refuses a document DocuRidge now prepares differently, naming it, before creating anything', async () => {
    const message = '"contract.pdf" must be added again: DocuRidge now prepares it differently.';
    mocks.prepareDocumentsToCopy.mockRejectedValue(new UploadValidationError('changed_since_review', message));

    await expect(clone()).resolves.toEqual({ error: message });

    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.addEnvelopeFile).not.toHaveBeenCalled();
    expect(mocks.addField).not.toHaveBeenCalled();
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('refuses a role that cannot create envelopes before reading any document', async () => {
    mocks.session.role = 'VIEWER';
    await expect(clone()).resolves.toEqual({ error: 'You do not have permission to create envelopes.' });
    expect(mocks.prepareDocumentsToCopy).not.toHaveBeenCalled();
  });
});
