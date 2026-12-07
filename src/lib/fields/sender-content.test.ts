import { describe, expect, it } from 'vitest';
import { SENDER_CONTENT_VERSION, isSenderContent, undrawnFieldIds } from './sender-content';

const signed = (id: string) => ({ type: 'recipient.signed', actorRecipientId: id, data: { senderContent: SENDER_CONTENT_VERSION } });
const signedBefore = (id: string) => ({ type: 'recipient.signed', actorRecipientId: id, data: { visibility: 1 } });
const recipients = [
  { id: 'alice', signingStatus: 'SIGNED' },
  { id: 'bob', signingStatus: 'SIGNED' },
  { id: 'cc', signingStatus: 'NOT_SIGNED' },
  { id: 'skipped', signingStatus: 'SKIPPED' },
];
const fields = [
  { id: 'aliceText', type: 'TEXT', recipientId: 'alice' },
  { id: 'bobNote', type: 'NOTE', recipientId: 'bob', meta: { noteText: 'x' } },
  { id: 'bobStamp', type: 'STAMP', recipientId: 'bob' },
  { id: 'bobLine', type: 'LINE', recipientId: 'bob' },
  { id: 'bobLocked', type: 'TEXT', recipientId: 'bob', meta: { readOnly: true }, defaultValue: 'Net 30' },
  { id: 'bobName', type: 'NAME', recipientId: 'bob' },
  { id: 'ccNote', type: 'NOTE', recipientId: 'cc' },
  { id: 'ccName', type: 'NAME', recipientId: 'cc' },
  { id: 'skippedName', type: 'NAME', recipientId: 'skipped' },
  { id: 'orphan', type: 'TEXT', recipientId: 'gone' },
];

describe('isSenderContent', () => {
  it('annotations, and a read-only field with a default it keeps; not what a recipient gives', () => {
    expect(fields.filter(isSenderContent).map((f) => f.id)).toEqual(['bobNote', 'bobStamp', 'bobLine', 'bobLocked', 'ccNote']);
    expect(isSenderContent({ type: 'TEXT', meta: { readOnly: true }, defaultValue: null })).toBe(false);
    expect(isSenderContent({ type: 'ATTACHMENT', meta: { readOnly: true }, defaultValue: 'x' })).toBe(false);
  });
});

describe('SECURITY: undrawnFieldIds', () => {
  it('nothing of a recipient who did not sign; everything else where every signer was shown the sender content', () => {
    expect([...undrawnFieldIds({ recipients, fields, events: [signed('alice'), signed('bob')] })])
      .toEqual(['ccNote', 'ccName', 'skippedName', 'orphan']);
  });

  it("where a signer signed before pages showed it, nobody else's sender content either", () => {
    expect([...undrawnFieldIds({ recipients, fields, events: [signedBefore('alice'), signed('bob')] })])
      .toEqual(['bobNote', 'bobStamp', 'bobLine', 'bobLocked', 'ccNote', 'ccName', 'skippedName', 'orphan']);
    // Bob's own entries (his name) still draw; and with Bob the one before, Alice's own text too.
    expect(undrawnFieldIds({ recipients, fields, events: [signed('alice'), signedBefore('bob')] }).has('bobNote')).toBe(false);
  });
});
