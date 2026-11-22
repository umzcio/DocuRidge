import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

vi.mock('../prisma', () => ({ prisma: {} }));
vi.mock('../env', () => ({ getEnv: () => ({}) }));

import {
  ENVELOPE_BINDING_VERSION,
  chainBindings,
  readSentBinding,
  readSigningBinding,
  signerIdentityDigest,
  signingBinding,
  stampedContentDigest,
  stampedField,
  storedValueDigest,
  type StampedField,
} from './binding';
import {
  AUDIT_IP_MAX_BYTES,
  AUDIT_USER_AGENT_MAX_BYTES,
  EVENT_FIXED_BYTES,
  ONCE_EVENT_MAX_BYTES,
  OTHER_EVENT_MAX_BYTES,
  boundEventData,
  eventMaxBytes,
  eventTextBytes,
} from './chain-budget';
import type { RecordEnvelopeEventArgs } from './envelope';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const HEX = /^[0-9a-f]{64}$/;

const field = (over: Partial<StampedField> = {}): StampedField => ({
  id: 'f1', type: 'TEXT', envelopeItemId: 'item1', page: 1, x: 0.1, y: 0.2, w: 0.3, h: 0.05,
  value: 'USD 10,000', meta: null, required: true, attachment: null, ...over,
});
const mark = { fieldId: 'sig', imagePngBase64: 'aGVsbG8=', typedSignature: 'Alice' };

describe('what a signing commits to', () => {
  it('a stored value\'s digest is the SHA-256 of the text as stored; none for no value', () => {
    expect(storedValueDigest('USD 10,000')).toBe(sha256('USD 10,000'));
    expect(storedValueDigest('')).toBe(sha256(''));
    expect(storedValueDigest(null)).toBeNull();
  });

  it('the identity digest covers name and email, apart', () => {
    const d = signerIdentityDigest('Alice', 'alice@example.com');
    expect(d).toMatch(HEX);
    expect(signerIdentityDigest('Alice', 'mallory@example.com')).not.toBe(d);
    expect(signerIdentityDigest('Mallory', 'alice@example.com')).not.toBe(d);
    // Not a concatenation: moving text between the two changes it.
    expect(signerIdentityDigest('Alicea', 'lice@example.com')).not.toBe(d);
  });

  it('the content digest changes with anything the seal reads, and not with the order rows come back in', () => {
    const base = stampedContentDigest([field(), field({ id: 'f2', value: null })], [mark, { ...mark, fieldId: 'ini' }]);
    expect(base).toMatch(HEX);
    expect(stampedContentDigest([field({ id: 'f2', value: null }), field()], [{ ...mark, fieldId: 'ini' }, mark])).toBe(base);
    const changes: Array<Partial<StampedField>> = [
      { value: 'USD 10,001' }, { value: null }, { type: 'NUMBER' }, { page: 2 }, { x: 0.11 }, { y: 0.21 }, { w: 0.31 }, { h: 0.06 },
      { envelopeItemId: 'item2' }, { required: false }, { meta: { stampImageBase64: 'AAAA' } },
      { attachment: { filename: 'a.pdf', sha256: 'ab'.repeat(32), sizeBytes: 1 } },
    ];
    for (const change of changes) {
      expect(stampedContentDigest([field(change), field({ id: 'f2', value: null })], [mark, { ...mark, fieldId: 'ini' }]), JSON.stringify(change)).not.toBe(base);
    }
    for (const change of [{ imagePngBase64: 'd29ybGQ=' }, { imagePngBase64: null }, { typedSignature: 'Mallory' }, { fieldId: 'other' }]) {
      expect(stampedContentDigest([field(), field({ id: 'f2', value: null })], [{ ...mark, ...change }, { ...mark, fieldId: 'ini' }])).not.toBe(base);
    }
    expect(stampedContentDigest([field()], [mark, { ...mark, fieldId: 'ini' }])).not.toBe(base);
    expect(stampedContentDigest([field(), field({ id: 'f2', value: null })], [mark])).not.toBe(base);
  });

  it('reads a field row as the seal does: Decimal coordinates as numbers, a missing meta as null', () => {
    const decimal = (text: string) => ({ toString: () => text });
    expect(stampedField({
      id: 'f1', type: 'TEXT', envelopeItemId: 'item1', page: 1, x: decimal('0.10'), y: decimal('0.2'), w: 0.3, h: decimal('0.05'),
      value: 'USD 10,000',
    })).toEqual(field({ required: false }));
  });

  it('holds only digests: no value, image or name is in the binding', () => {
    const bound = signingBinding({
      name: 'Alice Example', email: 'alice@example.com', signedAt: new Date('2026-11-21T15:20:00.000Z'),
      fields: [field({ value: 'a very private answer' })], signatures: [{ ...mark, imagePngBase64: 'SECRETIMAGEBYTES' }],
    });
    expect(bound).toEqual({ v: 1, signer: expect.stringMatching(HEX), signedAt: '2026-11-21T15:20:00.000Z', content: expect.stringMatching(HEX) });
    expect(JSON.stringify(bound)).not.toMatch(/private|SECRET|Alice|example\.com/);
    // A skip has no signing time.
    expect(signingBinding({ name: 'Bob', email: 'bob@example.com', fields: [], signatures: [] })).not.toHaveProperty('signedAt');
  });
});

describe('reading bindings back from events', () => {
  const bound = { v: 1, signer: 'a'.repeat(64), signedAt: '2026-11-21T15:20:00.000Z', content: 'b'.repeat(64) };

  it('an event from before bindings has none; a binding that is not whole is unreadable, never "none"', () => {
    expect(readSigningBinding({ hasDrawnSignature: true })).toBeNull();
    expect(readSigningBinding(null)).toBeNull();
    expect(readSigningBinding({ bound })).toEqual(bound);
    for (const broken of [
      { ...bound, v: 2 }, { ...bound, signer: 'a'.repeat(63) }, { ...bound, content: 'B'.repeat(64) }, { ...bound, content: undefined },
      { ...bound, signedAt: 5 }, 'x', null, [],
    ]) {
      expect(readSigningBinding({ bound: broken }), JSON.stringify(broken)).toBe('unreadable');
    }
  });

  it('reads envelope.sent from each era', () => {
    expect(readSentBinding({ routingMode: 'PARALLEL', recipientCount: 1 })).toEqual({ documents: null, everySigningBound: false, unreadable: false });
    const documents = [{ itemId: 'item1', canonicalSha256: 'c'.repeat(64) }];
    expect(readSentBinding({ documents })).toEqual({ documents, everySigningBound: false, unreadable: false });
    expect(readSentBinding({ documents, binding: ENVELOPE_BINDING_VERSION })).toEqual({ documents, everySigningBound: true, unreadable: false });
    expect(readSentBinding({ documents, binding: 2 }).unreadable).toBe(true);
    expect(readSentBinding({ binding: 1 }).unreadable).toBe(true);
    expect(readSentBinding({ documents: [{ itemId: 'item1' }], binding: 1 }).unreadable).toBe(true);
    expect(readSentBinding({ documents: 'x' }).unreadable).toBe(true);
    // An event cut to its size does not list its documents whole: nothing is held to the list.
    expect(readSentBinding({ documents: [{ itemId: 'item1', canonicalSha256: 'cccc' }], binding: 1, truncated: true }))
      .toEqual({ documents: null, everySigningBound: true, unreadable: false });
  });

  it('takes each recipient\'s last signing or skip, and the envelope\'s sent event', () => {
    const chain = chainBindings([
      { type: 'envelope.sent', actorRecipientId: null, data: { documents: [], binding: 1 } },
      { type: 'recipient.signed', actorRecipientId: 'r1', data: { bound } },
      { type: 'recipient.signed', actorRecipientId: 'r9', data: { hasTypedSignature: true } },
      { type: 'recipient.skipped_by_condition', actorRecipientId: 'r2', data: { bound: { ...bound, signedAt: undefined } } },
      { type: 'recipient.opened', actorRecipientId: 'r3', data: { bound } },
    ]);
    expect(chain.sent?.everySigningBound).toBe(true);
    expect([...chain.signed.keys()]).toEqual(['r1', 'r9']);
    expect(chain.signed.get('r9')).toBeNull();
    expect([...chain.skipped.keys()]).toEqual(['r2']);
  });
});

describe('SECURITY: the bytes a binding adds fit the size the chain\'s arithmetic gives each event', () => {
  const UA = 'U'.repeat(AUDIT_USER_AGENT_MAX_BYTES);
  const IP = '2001:0db8:85a3:0000:0000:8a2e:0370:7334'.padEnd(AUDIT_IP_MAX_BYTES, 'f');
  const bound = signingBinding({
    name: 'N'.repeat(400), email: `${'e'.repeat(300)}@example.com`, signedAt: new Date('2026-11-21T15:20:00.000Z'),
    fields: [field({ value: 'x'.repeat(100_000), meta: { stampImageBase64: 'A'.repeat(500_000) } })],
    signatures: [{ ...mark, imagePngBase64: 'B'.repeat(500_000) }],
  });
  const measured = (e: RecordEnvelopeEventArgs) => eventTextBytes(e) + EVENT_FIXED_BYTES;

  it('recipient.signed, with the largest request text it can carry, is recorded whole under its limit', () => {
    const event: RecordEnvelopeEventArgs = {
      envelopeId: 'env1', type: 'recipient.signed', actorRecipientId: 'c'.repeat(25), ipAddress: IP, userAgent: UA,
      data: { hasDrawnSignature: false, hasTypedSignature: false, hasDrawnInitials: false, hasTypedInitials: false, bound },
    };
    expect(eventMaxBytes('recipient.signed')).toBe(OTHER_EVENT_MAX_BYTES);
    // However large what was signed: the binding is three fixed-length strings.
    expect(measured(event)).toBeLessThanOrEqual(1_536);
    // Not cut: a binding cut short would make the seal refuse.
    expect(boundEventData(event)).toBe(event);
  });

  it('recipient.field_filled with a value digest is recorded whole under its limit', () => {
    const event: RecordEnvelopeEventArgs = {
      envelopeId: 'env1', type: 'recipient.field_filled', actorRecipientId: 'c'.repeat(25), ipAddress: IP, userAgent: UA,
      data: { fieldId: 'c'.repeat(25), type: 'JOB_TITLE', valueSha256: storedValueDigest('x'.repeat(1_000_000)) },
    };
    expect(measured(event)).toBeLessThanOrEqual(1_280);
    expect(boundEventData(event)).toBe(event);
  });

  it('recipient.skipped_by_condition keeps its binding whole when the values beside it have to be cut', () => {
    const { signedAt: _none, ...skip } = bound;
    const event: RecordEnvelopeEventArgs = {
      envelopeId: 'env1', type: 'recipient.skipped_by_condition', actorRecipientId: 'c'.repeat(25),
      data: { sourceFieldId: 'c'.repeat(25), expected: 'y'.repeat(5_000), actual: 'z'.repeat(5_000), bound: skip },
    };
    const stored = boundEventData(event);
    expect(measured(stored)).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
    expect(stored.data).toMatchObject({ truncated: true, bound: skip });
    expect(readSigningBinding(stored.data)).toEqual(skip);
  });

  it('envelope.sent\'s marker adds a dozen bytes to an event held to 16 KiB', () => {
    const documents = Array.from({ length: 50 }, (_, i) => ({ itemId: `${'c'.repeat(23)}${String(i).padStart(2, '0')}`, canonicalSha256: 'd'.repeat(64) }));
    const without: RecordEnvelopeEventArgs = { envelopeId: 'env1', type: 'envelope.sent', actorUserId: 'u1', data: { routingMode: 'SEQUENTIAL', recipientCount: 100, documents } };
    const withMarker = { ...without, data: { ...without.data, binding: ENVELOPE_BINDING_VERSION } };
    expect(eventMaxBytes('envelope.sent')).toBe(ONCE_EVENT_MAX_BYTES);
    expect(measured(withMarker) - measured(without)).toBe(12);
    expect(boundEventData(withMarker)).toBe(withMarker);
  });
});
