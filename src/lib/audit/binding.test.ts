import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

vi.mock('../prisma', () => ({ prisma: {} }));
vi.mock('../env', () => ({ getEnv: () => ({}) }));

import {
  ENVELOPE_BINDING_VERSION,
  chainBindings,
  envelopeLayout,
  layoutDifferences,
  readEnvelopeLayout,
  readSentBinding,
  titleDigest,
  readSigningBinding,
  routingCondition,
  shownFieldsDigest,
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
    const none = { title: null, shown: null, routingMode: null };
    expect(readSentBinding({ routingMode: 'PARALLEL', recipientCount: 1 })).toEqual({ documents: null, everySigningBound: false, unreadable: false, ...none });
    const documents = [{ itemId: 'item1', canonicalSha256: 'c'.repeat(64) }];
    expect(readSentBinding({ documents })).toEqual({ documents, everySigningBound: false, unreadable: false, ...none });
    // Since bindings: the marker, and with it always a layout and the title's digest.
    const layout = { v: 1, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64) };
    const sent = { documents, binding: ENVELOPE_BINDING_VERSION, layout, title: titleDigest('Contract'), sender: { name: 'Sam', email: 'sam@example.com' }, org: 'Org' };
    expect(readSentBinding(sent)).toEqual({
      documents, everySigningBound: true, unreadable: false, title: titleDigest('Contract'),
      shown: { sender: { name: 'Sam', email: 'sam@example.com' }, org: 'Org' }, routingMode: null,
    });
    // The routing mode every send has recorded, held only where the event has `binding`.
    expect(readSentBinding({ ...sent, routingMode: 'PARALLEL' }).routingMode).toBe('PARALLEL');
    expect(readSentBinding({ ...sent, routingMode: 'SEQUENTIAL' }).routingMode).toBe('SEQUENTIAL');
    expect(readSentBinding({ documents, routingMode: 'PARALLEL' }).routingMode).toBeNull();
    expect(readSentBinding({ ...sent, routingMode: 'PARALLEL', truncated: true }).routingMode).toBeNull();
    // Anything else is held to nothing, and fails nothing that read before.
    for (const odd of ['parallel', 'PARA', 5, null]) {
      expect(readSentBinding({ ...sent, routingMode: odd }), String(odd)).toMatchObject({ unreadable: false, routingMode: null });
    }
    expect(readSentBinding({ ...sent, binding: 2 }).unreadable).toBe(true);
    expect(readSentBinding({ ...sent, documents: undefined }).unreadable).toBe(true);
    expect(readSentBinding({ ...sent, documents: [{ itemId: 'item1' }] }).unreadable).toBe(true);
    expect(readSentBinding({ documents: 'x' }).unreadable).toBe(true);
    // The marker without what it promises is a failure, not an older event.
    expect(readSentBinding({ ...sent, layout: undefined }).unreadable).toBe(true);
    expect(readSentBinding({ ...sent, title: undefined }).unreadable).toBe(true);
    expect(readSentBinding({ ...sent, title: 'Contract' }).unreadable).toBe(true);
    // An event cut to its size does not list its documents whole: nothing is held to the list.
    expect(readSentBinding({ ...sent, documents: [{ itemId: 'item1', canonicalSha256: 'cccc' }], truncated: true }))
      .toMatchObject({ documents: null, everySigningBound: true, unreadable: false });
  });

  it('the layout changes with who the recipients are, where any field sits, and what a non-signer\'s field holds; not with what a signer enters', () => {
    const recipients = [
      { id: 'r1', recipientRole: 'SIGNER', name: 'Alice', email: 'alice@example.com', signingOrder: 1, signatures: [mark] },
      { id: 'r9', recipientRole: 'CC', name: 'Copy', email: 'cc@example.com', signingOrder: 9, signatures: [] },
    ];
    const fields = [
      { ...field(), recipientId: 'r1', defaultValue: null },
      { ...field({ id: 'c1', value: null }), recipientId: 'r9', defaultValue: 'For your records' },
    ];
    const routingMode = 'SEQUENTIAL';
    const base = envelopeLayout({ routingMode, recipients, fields });
    expect(readEnvelopeLayout({ layout: base })).toEqual(base);
    // A signing: the signer's value, attachment and signature rows are their own binding's.
    expect(envelopeLayout({
      routingMode,
      recipients: [{ ...recipients[0]!, signatures: [] }, recipients[1]!],
      fields: [{ ...fields[0]!, value: 'something else', attachment: { filename: 'a', sha256: 'ab'.repeat(32), sizeBytes: 1 } }, fields[1]!],
    })).toEqual(base);
    const differs = (
      next: Omit<Parameters<typeof envelopeLayout>[0], 'routingMode'> & { routingMode?: string },
      part: 'roster' | 'fields' | 'standing' | 'rules',
    ) => {
      const layout = envelopeLayout({ routingMode, ...next });
      expect(layout[part], part).not.toBe(base[part]);
    };
    differs({ recipients: [recipients[0]!, { ...recipients[1]!, name: 'Mallory' }], fields }, 'roster');
    differs({ recipients: [recipients[0]!, { ...recipients[1]!, email: 'm@example.com' }], fields }, 'roster');
    differs({ recipients: [{ ...recipients[0]!, recipientRole: 'CC' }, recipients[1]!], fields }, 'roster');
    differs({ recipients: [recipients[0]!], fields }, 'roster');
    differs({ recipients: [...recipients, { id: 'r8', recipientRole: 'CC', name: 'X', email: 'x@example.com', signingOrder: 8 }], fields }, 'roster');
    differs({ recipients, fields: [fields[0]!, { ...fields[1]!, y: 0.9 }] }, 'fields');
    differs({ recipients, fields: [{ ...fields[0]!, recipientId: 'r9' }, fields[1]!] }, 'fields');
    differs({ recipients, fields: [...fields, { ...field({ id: 'c2', value: null }), recipientId: 'r9', defaultValue: null }] }, 'fields');
    differs({ recipients, fields: [fields[0]!] }, 'fields');
    differs({ recipients, fields: [fields[0]!, { ...fields[1]!, meta: { noteText: 'and my house' } }] }, 'fields');
    differs({ recipients, fields: [fields[0]!, { ...fields[1]!, value: 'Buyer also owes USD 9,000,000' }] }, 'standing');
    differs({ recipients: [recipients[0]!, { ...recipients[1]!, signatures: [mark] }], fields }, 'standing');
    // A field of a recipient who is not on the envelope at all is nobody's to bind: it stands.
    differs({ recipients, fields: [fields[0]!, { ...field({ id: 'x1', value: 'orphan' }), recipientId: 'gone', defaultValue: null }] }, 'standing');
    // What decides which fields a condition shows (fields/visibility.ts).
    differs({ routingMode: 'PARALLEL', recipients, fields }, 'rules');
    differs({ recipients: [{ ...recipients[0]!, signingOrder: 9 }, { ...recipients[1]!, signingOrder: 1 }], fields }, 'rules');
    differs({ recipients, fields: [{ ...fields[0]!, defaultValue: 'preset' }, fields[1]!] }, 'rules');
    differs({ recipients, fields: [fields[0]!, { ...fields[1]!, defaultValue: null }] }, 'rules');
    for (const broken of [
      { ...base, v: 2 }, { ...base, roster: 'x' }, { ...base, standing: undefined }, { ...base, rules: 'x' }, { ...base, rules: null }, 'x', null,
    ]) {
      expect(readEnvelopeLayout({ layout: broken })).toBe('unreadable');
    }
    // A layout recorded before `rules` existed reads as it always did, with none.
    const { rules, ...before } = base;
    expect(rules).toMatch(/^[0-9a-f]{64}$/);
    expect(readEnvelopeLayout({ layout: before })).toEqual(before);
    expect(readEnvelopeLayout({ operation: 'updateMessage' })).toBeNull();
  });

  it('holds rows to `rules` only where the recorded layout has it', () => {
    const recorded = { v: 1 as const, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64), rules: 'd'.repeat(64) };
    expect(layoutDifferences(recorded, recorded)).toEqual([]);
    expect(layoutDifferences({ ...recorded, rules: 'e'.repeat(64) }, recorded)).toEqual(['routing, turns or field defaults']);
    // Recorded before it existed: the rows' own `rules` is not compared with anything.
    const before = { v: 1 as const, roster: recorded.roster, fields: recorded.fields, standing: recorded.standing };
    expect(layoutDifferences({ ...recorded, rules: 'e'.repeat(64) }, before)).toEqual([]);
    expect(layoutDifferences({ ...recorded, roster: 'e'.repeat(64) }, before)).toEqual(['recipients']);
  });

  it('the chain\'s layout is the latest one recorded; one that cannot be read is not papered over by a later one', () => {
    const a = { v: 1, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64) };
    const b = { ...a, roster: 'd'.repeat(64) };
    const events = [
      { type: 'envelope.sent', actorRecipientId: null, data: { layout: a } },
      { type: 'envelope.corrected', actorRecipientId: null, data: { operation: 'updateMessage' } },
      { type: 'envelope.corrected', actorRecipientId: null, data: { operation: 'addRecipient', layout: b } },
      // Not an event that changes recipients: whatever it carries is not a layout.
      { type: 'comment.added', actorRecipientId: 'r1', data: { layout: a } },
    ];
    expect(chainBindings(events).layout).toEqual(b);
    expect(chainBindings([...events, { type: 'recipient.reassigned', actorRecipientId: 'r1', data: { layout: a } }]).layout).toEqual(a);
    expect(chainBindings([{ type: 'envelope.sent', actorRecipientId: null, data: { layout: { v: 2 } } }, ...events.slice(2)]).layout).toBe('unreadable');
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

describe('what a signing records it showed (`shown`, since 2026-12-02)', () => {
  const bound = (shown?: string[]) => signingBinding({
    name: 'Alice', email: 'alice@example.com', signedAt: new Date('2026-12-02T10:00:00.000Z'), fields: [field()], signatures: [mark],
    ...(shown ? { shown } : {}),
  });

  it('is one digest over the ids shown, whatever order they come in; no other part of the binding changes', () => {
    expect(shownFieldsDigest(['b', 'a'])).toBe(shownFieldsDigest(['a', 'b', 'a']));
    expect(shownFieldsDigest(['a'])).not.toBe(shownFieldsDigest(['a', 'b']));
    expect(shownFieldsDigest([])).toMatch(HEX);
    const { shown, ...rest } = bound(['f1']);
    expect(shown).toBe(shownFieldsDigest(['f1']));
    expect(rest).toEqual(bound());
  });

  it('reads as before where a signing recorded none, and a malformed one as unreadable', () => {
    expect(readSigningBinding({ bound: bound() })).toEqual(bound());
    expect(readSigningBinding({ bound: bound() })).not.toHaveProperty('shown');
    expect(readSigningBinding({ bound: bound(['f1']) })).toEqual(bound(['f1']));
    for (const shown of ['x', null, 7, 'A'.repeat(64)]) {
      expect(readSigningBinding({ bound: { ...bound(), shown } })).toBe('unreadable');
    }
  });
});

describe('the layout records every recipient\'s routing condition (`routing`, since 2026-12-02)', () => {
  const recipients = [
    { id: 'r1', recipientRole: 'SIGNER', name: 'Alice', email: 'alice@example.com', signingOrder: 1, meta: null },
    { id: 'r2', recipientRole: 'SIGNER', name: 'Bob', email: 'bob@example.com', signingOrder: 2, meta: { condition: { whenFieldId: 'f1', equals: 'yes' } } },
  ];
  const fields = [{ ...field(), recipientId: 'r1', defaultValue: null }];
  const layout = (rs: typeof recipients) => envelopeLayout({ routingMode: 'SEQUENTIAL', recipients: rs, fields });
  const withMeta = (meta: unknown) => [recipients[0]!, { ...recipients[1]!, meta }] as typeof recipients;

  it('changes with a condition set, removed, or pointed at another field or value, and with nothing else of the meta', () => {
    const base = layout(recipients);
    expect(base.routing).toMatch(HEX);
    for (const meta of [null, { condition: { whenFieldId: 'f2', equals: 'yes' } }, { condition: { whenFieldId: 'f1', equals: 'no' } }]) {
      const other = layout(withMeta(meta));
      expect(other.routing).not.toBe(base.routing);
      expect({ ...other, routing: base.routing }).toEqual(base);
      expect(layoutDifferences(other, base)).toEqual(['routing conditions']);
    }
    // Read as routing reads it: what it does not read does not change it.
    expect(layout(withMeta({ condition: { whenFieldId: 'f1', equals: 'yes' }, note: 'x' }))).toEqual(base);
    expect(layout(withMeta({}))).toEqual(layout(withMeta(null)));
    // An absent meta is no condition, as a null one is.
    expect(layout([{ ...recipients[0]!, meta: undefined as never }, recipients[1]!])).toEqual(base);
  });

  it('a layout recorded before it holds the rows to the rest alone; one with it must carry it whole', () => {
    const base = layout(recipients);
    const { routing, ...before } = base;
    expect(readEnvelopeLayout({ layout: before })).toEqual(before);
    expect(layoutDifferences(layout(withMeta(null)), before)).toEqual([]);
    expect(routing).toMatch(HEX);
    for (const broken of ['x', null, 1]) expect(readEnvelopeLayout({ layout: { ...base, routing: broken } })).toBe('unreadable');
  });

  it('reads a condition exactly as the field rules read one (fields/visibility.ts fieldCondition)', async () => {
    const { fieldCondition } = await import('../fields/visibility');
    for (const meta of [
      null, undefined, 'x', {}, { condition: null }, { condition: 'x' }, { condition: {} }, { condition: { whenFieldId: 7 } },
      { condition: { whenFieldId: 'f1' } }, { condition: { whenFieldId: 'f1', equals: 5 } }, { condition: { whenFieldId: 'f1', equals: 'yes', extra: 1 } },
    ]) {
      expect(routingCondition(meta) ?? undefined).toEqual(fieldCondition(meta));
    }
  });
});

describe('SECURITY: the bytes a binding adds fit the size the chain\'s arithmetic gives each event', () => {
  const UA = 'U'.repeat(AUDIT_USER_AGENT_MAX_BYTES);
  const IP = '2001:0db8:85a3:0000:0000:8a2e:0370:7334'.padEnd(AUDIT_IP_MAX_BYTES, 'f');
  const bound = signingBinding({
    name: 'N'.repeat(400), email: `${'e'.repeat(300)}@example.com`, signedAt: new Date('2026-11-21T15:20:00.000Z'),
    fields: [field({ value: 'x'.repeat(100_000), meta: { stampImageBase64: 'A'.repeat(500_000) } })],
    signatures: [{ ...mark, imagePngBase64: 'B'.repeat(500_000) }],
    // A signing records which of its fields were shown (since 2026-12-02): one more fixed-length digest.
    shown: Array.from({ length: 2_000 }, (_, i) => `c${String(i).padStart(24, '0')}`),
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

  it('envelope.sent with everything `binding` brings (layout, title, sender, organisation) stays far inside its 16 KiB at the document cap', () => {
    const documents = Array.from({ length: 25 }, (_, i) => ({ itemId: `${'c'.repeat(23)}${String(i).padStart(2, '0')}`, canonicalSha256: 'd'.repeat(64) }));
    const without: RecordEnvelopeEventArgs = { envelopeId: 'env1', type: 'envelope.sent', actorUserId: 'u1', data: { routingMode: 'SEQUENTIAL', recipientCount: 100, documents } };
    const bound = {
      ...without,
      data: {
        ...without.data, binding: ENVELOPE_BINDING_VERSION,
        layout: { v: 1, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64) },
        title: titleDigest('t'.repeat(5_000)),
        // The longest the send records: each is cut to the actor-text length first.
        sender: { name: 'n'.repeat(320), email: 'e'.repeat(320) }, org: 'o'.repeat(320),
      },
    };
    expect(eventMaxBytes('envelope.sent')).toBe(ONCE_EVENT_MAX_BYTES);
    expect(measured(bound) - measured(without)).toBeLessThanOrEqual(1_400);
    expect(measured(bound)).toBeLessThanOrEqual(6_144);
    expect(boundEventData(bound)).toBe(bound);
  });

  it('a change of recipients carries its layout in about 250 bytes', () => {
    const event: RecordEnvelopeEventArgs = {
      envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1',
      data: { operation: 'removeRecipient', layout: { v: 1, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64) } },
    };
    const { layout: _l, ...rest } = event.data as Record<string, unknown>;
    expect(measured(event) - measured({ ...event, data: rest })).toBeLessThanOrEqual(256);
  });
});
