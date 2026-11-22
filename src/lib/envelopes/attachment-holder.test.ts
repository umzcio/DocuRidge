import { describe, expect, it } from 'vitest';
import { attachmentUploader, inheritedAttachmentFields } from './attachment-holder';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const upload = (sha256: string, who: { actorEmail?: string; actorName?: string } = {}) => ({
  type: 'recipient.attachment_uploaded', actorRecipientId: 'r1', ...who, data: { fieldId: 'fa', recipientId: 'r1', sha256 },
});
const reassigned = { type: 'recipient.reassigned', actorRecipientId: 'r1', data: { fromEmail: 'ann@example.com', fromName: 'Ann', toEmail: 'bea@example.com', toName: 'Bea' } };
const replaced = {
  type: 'envelope.corrected', actorRecipientId: 'r1',
  data: { operation: 'replaceRecipient', recipientId: 'r1', from: { name: 'Ann', email: 'ann@example.com' }, to: { name: 'Bea', email: 'bea@example.com' } },
};

describe('attachmentUploader', () => {
  it('names the holder an upload event records', () => {
    expect(attachmentUploader([upload(A, { actorEmail: 'ann@example.com', actorName: 'Ann' }), reassigned], 'fa', A))
      .toEqual({ name: 'Ann', email: 'ann@example.com' });
  });

  it.each([['a reassignment', reassigned], ['a sender\'s replacement', replaced]])(
    'for an upload that names no holder, names the person %s after it handed the row away from',
    (_what, handover) => {
      expect(attachmentUploader([upload(A), handover], 'fa', A)).toEqual({ name: 'Ann', email: 'ann@example.com' });
    },
  );

  it('takes the latest upload of that file to that field, and no other field\'s or file\'s', () => {
    const events = [upload(A), reassigned, upload(A, { actorEmail: 'bea@example.com', actorName: 'Bea' })];
    expect(attachmentUploader(events, 'fa', A)).toEqual({ name: 'Bea', email: 'bea@example.com' });
    expect(attachmentUploader(events, 'fa', B)).toBeNull();
    expect(attachmentUploader(events, 'fb', A)).toBeNull();
  });

  it('says nothing when the row did not change hands after an upload that names no holder (its holder is the uploader)', () => {
    expect(attachmentUploader([reassigned, upload(A)], 'fa', A)).toBeNull();
    // A change of another row, or another correction, does not count.
    expect(attachmentUploader([upload(A), { ...reassigned, actorRecipientId: 'r2' }, { ...replaced, data: { operation: 'updateMessage' } }], 'fa', A)).toBeNull();
  });
});

describe('inheritedAttachmentFields', () => {
  // The audit table as Prisma filters it: latest change of hands (findFirst, seq desc), uploads after it (findMany).
  const client = (events: Array<{ seq: number; type: string; data: Record<string, unknown> }>) => ({
    auditEvent: {
      findFirst: async () => {
        const rebinds = events.filter((e) => e.type === 'recipient.reassigned' || (e.type === 'envelope.corrected' && e.data.operation === 'replaceRecipient'));
        return rebinds.at(-1) ? { seq: rebinds.at(-1)!.seq } : null;
      },
      findMany: async ({ where }: { where: { seq: { gt: number } } }) =>
        events.filter((e) => e.type === 'recipient.attachment_uploaded' && e.seq > where.seq.gt).map((e) => ({ data: e.data })),
    },
  }) as never;
  const stored = [{ fieldId: 'fa', sha256: A }];

  it('a row that never changed hands inherits nothing, recorded upload or not', async () => {
    expect(await inheritedAttachmentFields(client([]), 'env', 'r1', stored)).toEqual(new Set());
  });

  it('a file uploaded before the row changed hands is inherited; one uploaded since is the holder\'s', async () => {
    const before = [{ seq: 1, type: 'recipient.attachment_uploaded', data: { fieldId: 'fa', sha256: A } }, { seq: 2, ...reassigned }];
    expect(await inheritedAttachmentFields(client(before), 'env', 'r1', stored)).toEqual(new Set(['fa']));
    const since = [...before, { seq: 3, type: 'recipient.attachment_uploaded', data: { fieldId: 'fa', sha256: A } }];
    expect(await inheritedAttachmentFields(client(since), 'env', 'r1', stored)).toEqual(new Set());
  });
});
