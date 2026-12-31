import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ed from '@noble/ed25519';
import { PDFDocument } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * The seal signs what the field, signature, recipient and item rows hold
 * when it runs, and those rows are ordinary writable data. Each signing
 * commits the chain to what it stored (audit/binding.ts); these tests change
 * a row between the signing and the seal, as someone with database access
 * but no org key could, and show that the org key signs nothing. Real
 * hashing, real Ed25519, the real seal and the real verifier.
 */
const state = vi.hoisted(() => ({
  envelope: null as unknown as Record<string, unknown>,
  rows: new Map<string, Record<string, unknown> & { id: string }>(),
  uploadsDir: '',
  key: null as unknown as {
    keyId: string; fingerprint: string; algorithm: 'ed25519';
    privateKey: Uint8Array; publicKey: Uint8Array; publicKeyPem: string;
  },
  manifestsSigned: 0,
}));

vi.mock('../prisma', async () => {
  const { fakeDocumentFileTable } = await import('../documents/__fixtures__/stored-documents');
  return { prisma: { envelope: { findUnique: async () => state.envelope }, documentFile: fakeDocumentFileTable(state.rows) } };
});
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: state.uploadsDir }) }));
vi.mock('../crypto/org-pq-key', () => import('../crypto/__fixtures__/org-pq-key'));
vi.mock('../crypto/org-key', async () => {
  const { hexToBytes } = await import('../audit/canonical');
  const sign = async (hex: string) => Buffer.from(await ed.signAsync(hexToBytes(hex), state.key.privateKey)).toString('hex');
  return {
    getOrCreateOrgKey: async () => state.key,
    getOrgVerifyKeys: async () => ({ trusted: new Map(), untrusted: new Set() }),
    // The manifest signature: the one thing the seal must not issue for changed rows.
    signHex: async (_orgId: string, hex: string) => {
      state.manifestsSigned += 1;
      return sign(hex);
    },
    signHexWithKey: async (_key: unknown, hex: string) => sign(hex),
  };
});

import { buildSealedEnvelope } from './seal';
import { prepareEnvelopeEvent, type PreparedEnvelopeEvent, type RecordEnvelopeEventArgs } from '../audit/envelope';
import { envelopeLayout, shownFieldsDigest, signingBinding, stampedField, storedValueDigest, titleDigest } from '../audit/binding';
import { SealBindingError, SealedUnderEarlierFormulaReadingError } from '../audit/seal-binding';
import { verifySealedPdf } from '../verify/sealed-pdf';
import { makeTestKey, solidPng } from '../verify/__fixtures__/sealed-pdf';
import { MAX_FORMULA_NESTING } from '../formula/eval';
import { seedCanonicalDocument } from '../documents/__fixtures__/stored-documents';

state.uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-seal-binding-'));
afterAll(() => rmSync(state.uploadsDir, { recursive: true, force: true }));

const COMPLETED_AT = new Date('2026-11-21T15:30:00.000Z');
const SIGNED_AT = new Date('2026-11-21T15:20:00.000Z');
const SIGNATURE_PNG = solidPng(10, 20, 30, 8).toString('base64');
const OTHER_PNG = solidPng(200, 20, 30, 8).toString('base64');
const DRAWING = `data:image/png;base64,${solidPng(1, 2, 3, 8).toString('base64')}`;
const OTHER_DRAWING = `data:image/png;base64,${solidPng(3, 2, 1, 8).toString('base64')}`;

beforeAll(async () => {
  const test = await makeTestKey();
  state.key = {
    keyId: 'key1', fingerprint: test.fingerprint, algorithm: 'ed25519', privateKey: test.privateKey,
    publicKey: await ed.getPublicKeyAsync(test.privateKey), publicKeyPem: test.publicKeyPem,
  };
  for (const [id, text] of [['df1', 'CONTRACT: USD 10,000'], ['df2', 'CONTRACT: USD 9,000,000']] as const) {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).drawText(text, { x: 50, y: 700 });
    await seedCanonicalDocument(state.rows, state.uploadsDir, id, await doc.save());
  }
});
beforeEach(() => {
  state.manifestsSigned = 0;
});

type Row = Record<string, unknown>;
interface Envelope extends Row {
  items: Array<Row & { id: string; documentFileId: string }>;
  recipients: Array<Row & { id: string; name: string; email: string; signingStatus: string; signedAt: Date | null; signatures: Row[] }>;
  fields: Array<Row & { id: string; recipientId: string }>;
  auditEvents: PreparedEnvelopeEvent[];
}

const field = (id: string, recipientId: string, type: string, y: number, over: Row = {}) => ({
  id, envelopeItemId: 'item1', recipientId, type, page: 1, x: 0.1, y, w: 0.3, h: 0.05,
  value: null as string | null, meta: null as unknown, required: true, attachment: null as unknown,
  recipient: { name: recipientId === 'r1' ? 'Alice' : 'Bob', email: `${recipientId}@example.com` }, ...over,
});

/** The rows as the signing and the skip left them. */
function rows(): Envelope {
  return {
    id: 'env1', orgId: 'org1', title: 'Contract', status: 'IN_PROGRESS', sentAt: new Date('2026-11-21T15:10:00.000Z'), completedAt: null,
    routingMode: 'SEQUENTIAL',
    org: { name: 'Org' }, createdBy: { name: 'Sender', email: 'sender@example.com' },
    items: [{ id: 'item1', order: 1, title: 'doc.pdf', pageCount: 1, documentFileId: 'df1', documentFile: state.rows.get('df1') }],
    recipients: [
      {
        id: 'r1', name: 'Alice', email: 'alice@example.com', recipientRole: 'SIGNER', signingOrder: 1,
        signingStatus: 'SIGNED', signedAt: SIGNED_AT,
        signatures: [{ imagePngBase64: SIGNATURE_PNG, typedSignature: 'Alice Signer', fieldId: 'sig' }],
      },
      {
        id: 'r2', name: 'Bob', email: 'bob@example.com', recipientRole: 'SIGNER', signingOrder: 2,
        signingStatus: 'SKIPPED', signedAt: null, signatures: [],
      },
    ],
    fields: [
      field('sig', 'r1', 'SIGNATURE', 0.8),
      field('amount', 'r1', 'TEXT', 0.7, { value: 'USD 10,000' }),
      field('sketch', 'r1', 'DRAWING', 0.6, { value: DRAWING }),
      field('seal', 'r1', 'STAMP', 0.5, { meta: { stampImageBase64: SIGNATURE_PNG } }),
      field('proof', 'r1', 'ATTACHMENT', 0.4, { attachment: { filename: 'proof.pdf', sha256: 'ab'.repeat(32), sizeBytes: 2048 } }),
      field('bobname', 'r2', 'NAME', 0.3),
    ],
    auditEvents: [],
  };
}

const boundOf = (env: Envelope, recipientId: string) => {
  const r = env.recipients.find((x) => x.id === recipientId)!;
  return signingBinding({
    name: r.name, email: r.email, signedAt: r.signingStatus === 'SIGNED' ? r.signedAt : null,
    fields: env.fields.filter((f) => f.recipientId === recipientId).map((f) => stampedField(f as never)),
    signatures: r.signatures as never,
  });
};

/** The envelope's layout as an event records it for these rows. */
const layoutOf = (env: Envelope) => envelopeLayout({
  routingMode: env.routingMode as string,
  recipients: env.recipients as never,
  fields: env.fields.map((f) => ({ ...stampedField(f as never), recipientId: f.recipientId, defaultValue: (f.defaultValue as string | undefined) ?? null })),
});
/** What envelope.sent carries since bindings, besides its documents. */
const sentBinding = (env: Envelope) => ({
  binding: 1, layout: layoutOf(env), title: titleDigest(env.title as string),
  sender: { name: 'Sender', email: 'sender@example.com' }, org: 'Org',
});
/** A copy recipient, who never signs, and a note placed for them. */
const copyRecipient = (over: Row = {}) => ({
  id: 'r9', name: 'Copy', email: 'copy@example.com', recipientRole: 'CC', signingOrder: 9,
  signingStatus: 'NOT_SIGNED', signedAt: null, signatures: [] as Row[], ...over,
});

/**
 * The chain as the application records it for those rows. `era`:
 *  - `bound`: sent and signed since bindings (every event commits);
 *  - `documents`: sent after 2026-10-24 (its documents are listed) and signed before bindings;
 *  - `legacy`: sent and signed before either.
 */
async function chain(env: Envelope, era: 'bound' | 'documents' | 'legacy' = 'bound', completed = false): Promise<PreparedEnvelopeEvent[]> {
  const documents = env.items.map((item) => ({ itemId: item.id, canonicalSha256: state.rows.get(item.documentFileId)!.canonicalSha256 }));
  const bound = (id: string) => (era === 'bound' ? { bound: boundOf(env, id) } : {});
  const specs: Array<Omit<RecordEnvelopeEventArgs, 'envelopeId'>> = [
    { type: 'envelope.created', actorUserId: 'u1' },
    {
      type: 'envelope.sent', actorUserId: 'u1',
      data: { routingMode: 'SEQUENTIAL', recipientCount: 2, ...(era === 'legacy' ? {} : { documents }), ...(era === 'bound' ? sentBinding(env) : {}) },
    },
    {
      type: 'recipient.field_filled', actorRecipientId: 'r1',
      data: { fieldId: 'amount', type: 'TEXT', ...(era === 'bound' ? { valueSha256: storedValueDigest('USD 10,000') } : {}) },
    },
    { type: 'recipient.signed', actorRecipientId: 'r1', data: { hasDrawnSignature: true, hasTypedSignature: true, ...bound('r1') } },
    recipient(env, 'r2').signingStatus === 'SIGNED'
      ? { type: 'recipient.signed', actorRecipientId: 'r2', data: { hasDrawnSignature: false, hasTypedSignature: true, ...bound('r2'), visibility: 1 } }
      : { type: 'recipient.skipped_by_condition', actorRecipientId: 'r2', data: { sourceFieldId: 'amount', expected: 'x', actual: 'USD 10,000', ...bound('r2') } },
    ...(completed ? [{ type: 'envelope.completed' as const }] : []),
  ];
  const events: PreparedEnvelopeEvent[] = [];
  for (const [i, event] of specs.entries()) {
    events.push(await prepareEnvelopeEvent({
      key: state.key, prior: events.at(-1) ?? null,
      createdAt: event.type === 'envelope.completed' ? COMPLETED_AT : new Date(SIGNED_AT.getTime() - (specs.length - i) * 1000),
      event: { envelopeId: 'env1', ...event },
    }));
  }
  return events;
}

const completion = { completedAt: COMPLETED_AT, actor: { ipAddress: '203.0.113.9', userAgent: 'vitest' } };
const trust = () => ({ trust: { publicKeys: [], fingerprints: [state.key.fingerprint], source: 'test' } });
const recipient = (env: Envelope, id: string) => env.recipients.find((r) => r.id === id)!;
const fieldOf = (env: Envelope, id: string) => env.fields.find((f) => f.id === id)!;

/** What someone who can write the rows, but not sign, changes between the signing and the seal. */
const ALTERATIONS: Array<[string, (env: Envelope) => void, string]> = [
  ['a Field.value (the amount typed)', (env) => { fieldOf(env, 'amount').value = 'USD 9,000,000'; }, 'recipient'],
  ['a Field.value cleared', (env) => { fieldOf(env, 'amount').value = null; }, 'recipient'],
  ['a DRAWING field\'s image', (env) => { fieldOf(env, 'sketch').value = OTHER_DRAWING; }, 'recipient'],
  ['the Signature image', (env) => { recipient(env, 'r1').signatures[0]!.imagePngBase64 = OTHER_PNG; }, 'recipient'],
  ['the typed signature', (env) => { recipient(env, 'r1').signatures[0]!.typedSignature = 'Mallory'; }, 'recipient'],
  ['a second Signature row', (env) => { recipient(env, 'r1').signatures.push({ imagePngBase64: OTHER_PNG, typedSignature: null, fieldId: null }); }, 'recipient'],
  ['the Signature row removed', (env) => { recipient(env, 'r1').signatures.length = 0; }, 'recipient'],
  ['the Recipient name', (env) => { recipient(env, 'r1').name = 'Mallory'; }, 'recipient'],
  ['the Recipient email', (env) => { recipient(env, 'r1').email = 'mallory@example.com'; }, 'recipient'],
  ['the Recipient signedAt', (env) => { recipient(env, 'r1').signedAt = new Date('2026-01-01T00:00:00.000Z'); }, 'recipient'],
  ['a stamp image in a field\'s meta', (env) => { fieldOf(env, 'seal').meta = { stampImageBase64: OTHER_PNG }; }, 'recipient'],
  ['where a field is drawn', (env) => { fieldOf(env, 'amount').y = 0.2; }, 'recipient'],
  ['a field added to the signer', (env) => { env.fields.push(field('extra', 'r1', 'TEXT', 0.1, { value: 'and my house' })); }, 'recipient'],
  ['a field of the signer removed', (env) => { env.fields = env.fields.filter((f) => f.id !== 'amount'); }, 'recipient'],
  ['the attachment a field lists', (env) => { fieldOf(env, 'proof').attachment = { filename: 'proof.pdf', sha256: 'cd'.repeat(32), sizeBytes: 2048 }; }, 'recipient'],
  ['a skipped recipient\'s name', (env) => { recipient(env, 'r2').name = 'Mallory'; }, 'recipient'],
  ['a skipped recipient marked as having signed', (env) => { Object.assign(recipient(env, 'r2'), { signingStatus: 'SIGNED', signedAt: SIGNED_AT }); }, 'recipient'],
  ['an item\'s document pointer', (env) => { Object.assign(env.items[0]!, { documentFileId: 'df2', documentFile: state.rows.get('df2') }); }, 'document'],
  ['an item added', (env) => { env.items.push({ id: 'item2', order: 2, title: 'more.pdf', pageCount: 1, documentFileId: 'df2', documentFile: state.rows.get('df2') }); }, 'document'],
  // Rows no signing covers: the layout the chain last recorded does.
  ['a copy recipient added, with a field of their own ("Buyer also owes ...")', (env) => {
    env.recipients.push(copyRecipient());
    env.fields.push(field('ccx', 'r9', 'TEXT', 0.15, { value: 'Buyer also owes USD 9,000,000' }));
  }, 'envelope'],
  ['a copy recipient added, with no field', (env) => { env.recipients.push(copyRecipient()); }, 'envelope'],
  ['a field added for a recipient who is not on the envelope', (env) => { env.fields.push(field('orphan', 'nobody', 'TEXT', 0.15, { value: 'Buyer also owes USD 9,000,000' })); }, 'envelope'],
  ['the envelope title', (env) => { env.title = 'Contract (buyer pays double)'; }, 'envelope'],
  ['a signer\'s role', (env) => { recipient(env, 'r1').recipientRole = 'APPROVER'; }, 'envelope'],
  // What decides which fields a condition shows (fields/visibility.ts).
  ['the routing mode', (env) => { env.routingMode = 'PARALLEL'; }, 'envelope'],
  ['two recipients\' turns swapped', (env) => { recipient(env, 'r1').signingOrder = 2; recipient(env, 'r2').signingOrder = 1; }, 'envelope'],
  ['a field\'s default', (env) => { fieldOf(env, 'amount').defaultValue = 'USD 9,000,000'; }, 'envelope'],
  // A row's status changed so that the row-by-row check passes it by: the chain's own signings find it.
  ['the signer marked NOT_SIGNED, and their amount', (env) => { recipient(env, 'r1').signingStatus = 'NOT_SIGNED'; fieldOf(env, 'amount').value = 'USD 9,000,000'; }, 'recipient'],
  ['the signer marked DECLINED, and their amount', (env) => { recipient(env, 'r1').signingStatus = 'DECLINED'; fieldOf(env, 'amount').value = 'USD 9,000,000'; }, 'recipient'],
  ['the signer made a copy recipient who has not signed, and their amount', (env) => {
    Object.assign(recipient(env, 'r1'), { recipientRole: 'CC', signingStatus: 'NOT_SIGNED', signedAt: null });
    fieldOf(env, 'amount').value = 'USD 9,000,000';
  }, 'recipient'],
  ['the signer marked SKIPPED', (env) => { recipient(env, 'r1').signingStatus = 'SKIPPED'; }, 'recipient'],
  ['the skipped recipient marked NOT_SIGNED, and renamed', (env) => { Object.assign(recipient(env, 'r2'), { signingStatus: 'NOT_SIGNED', name: 'Mallory' }); }, 'recipient'],
  ['the signer\'s row removed, their fields given to the other recipient', (env) => {
    env.recipients = env.recipients.filter((r) => r.id !== 'r1');
    for (const f of env.fields) if (f.recipientId === 'r1') f.recipientId = 'r2';
  }, 'recipient'],
];

describe('SECURITY: the seal is held to what the chain recorded at signing', () => {
  it('control: unchanged rows seal, and the sealed file verifies with its recipients and documents checked against the events', async () => {
    const env = rows();
    env.auditEvents = await chain(env);
    state.envelope = env;

    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });

    expect(state.manifestsSigned).toBe(1);
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.checks).toContain('2 recipient(s) match the signed events that recorded them');
    expect(result.checks).toContain('1 document(s) are the ones envelope.sent recorded');
  });

  it.each(ALTERATIONS)('signs nothing when %s was changed after the signing', async (_what, alter, subject) => {
    const env = rows();
    env.auditEvents = await chain(env);
    alter(env);
    state.envelope = env;

    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).subject).toBe(subject);
    // No manifest was signed, so there is no sealed file to verify.
    expect(state.manifestsSigned).toBe(0);
    // The error names ids and fixed words only, never what was stored.
    expect(JSON.stringify((err as SealBindingError).detail)).not.toMatch(/9,000,000|Mallory|mallory@/);
  });

  it.each(ALTERATIONS)('refuses a re-seal of a COMPLETED envelope when %s was changed (the sealed_document row removed)', async (_what, alter) => {
    const env = { ...rows(), status: 'COMPLETED', completedAt: COMPLETED_AT };
    env.auditEvents = await chain(env, 'bound', true);
    alter(env);
    state.envelope = env;

    await expect(buildSealedEnvelope({ envelopeId: 'env1' })).rejects.toBeInstanceOf(SealBindingError);
    expect(state.manifestsSigned).toBe(0);
  });

  it('control: an unchanged COMPLETED envelope re-seals, and verifies', async () => {
    const env = { ...rows(), status: 'COMPLETED', completedAt: COMPLETED_AT };
    env.auditEvents = await chain(env, 'bound', true);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1' });
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
  });

  it('refuses a recipient listed as SIGNED whose signing the chain never recorded, on any envelope', async () => {
    for (const era of ['bound', 'legacy'] as const) {
      const env = rows();
      env.auditEvents = (await chain(env, era)).filter((e) => e.type !== 'recipient.signed');
      state.envelope = env;
      await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).rejects.toBeInstanceOf(SealBindingError);
    }
    expect(state.manifestsSigned).toBe(0);
  });

  it('refuses a binding it cannot read, rather than treating it as nothing to check', async () => {
    const env = rows();
    const events = await chain(env);
    const signed = events.findIndex((e) => e.type === 'recipient.signed');
    // As a later version might write it; the rows cannot be held to it by this one.
    events[signed] = { ...events[signed]!, data: { ...events[signed]!.data, bound: { v: 2, digest: 'x' } } };
    env.auditEvents = events;
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).subject).toBe('chain');
  });
});

/** The text the sealed pages draw (pdf-lib writes it as hex strings). */
async function drawnText(bytes: Uint8Array): Promise<string> {
  const { PDFRawStream, decodePDFRawStream } = await import('pdf-lib');
  const doc = await PDFDocument.load(bytes);
  let text = '';
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    let content: string;
    try {
      content = Buffer.from(decodePDFRawStream(object).decode()).toString('latin1');
    } catch {
      continue;
    }
    for (const m of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) text += `${Buffer.from(m[1]!, 'hex').toString('latin1')}\n`;
  }
  return text;
}

describe('the audit page lists each attachment under the person who uploaded it, not whoever holds the row at seal time', () => {
  /** The rows' chain with `extra` recorded after the send, every event re-signed in order. */
  async function chainWith(env: Envelope, extra: Array<Omit<RecordEnvelopeEventArgs, 'envelopeId'>>): Promise<PreparedEnvelopeEvent[]> {
    const base = await chain(env);
    const sent = base.findIndex((e) => e.type === 'envelope.sent');
    const specs = [
      ...base.slice(0, sent + 1).map((e) => ({ type: e.type, actorUserId: e.actorUserId, actorRecipientId: e.actorRecipientId, data: e.data ?? undefined })),
      ...extra,
      ...base.slice(sent + 1).map((e) => ({ type: e.type, actorUserId: e.actorUserId, actorRecipientId: e.actorRecipientId, data: e.data ?? undefined })),
    ];
    const events: PreparedEnvelopeEvent[] = [];
    for (const [i, event] of specs.entries()) {
      events.push(await prepareEnvelopeEvent({
        key: state.key, prior: events.at(-1) ?? null, createdAt: new Date(SIGNED_AT.getTime() - (specs.length - i) * 1000),
        event: { envelopeId: 'env1', ...event } as RecordEnvelopeEventArgs,
      }));
    }
    return events;
  }
  const upload = { fieldId: 'proof', recipientId: 'r1', filename: 'proof.pdf', sha256: 'ab'.repeat(32), sizeBytes: 2048, mimeType: 'application/pdf' };
  const seal = async (extra: Array<Omit<RecordEnvelopeEventArgs, 'envelopeId'>>) => {
    const env = rows();
    env.auditEvents = await chainWith(env, extra);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
    return drawnText(build.bytes);
  };

  it('names the holder the upload event recorded', async () => {
    const text = await seal([{ type: 'recipient.attachment_uploaded', actorRecipientId: 'r1', actorEmail: 'ann@example.com', actorName: 'Ann', data: upload }]);
    expect(text).toMatch(/proof\.pdf.*by "Ann"/);
    expect(text).not.toMatch(/proof\.pdf.*by "Alice"/);
  });

  it('for an upload recorded before holders were, names the person the row was handed away from after it', async () => {
    const env = rows();
    const text = await seal([
      { type: 'recipient.attachment_uploaded', actorRecipientId: 'r1', data: upload },
      { type: 'recipient.reassigned', actorRecipientId: 'r1', data: { fromEmail: 'ann@example.com', fromName: 'Ann', toEmail: 'alice@example.com', toName: 'Alice', reason: null, layout: layoutOf(env) } },
    ]);
    expect(text).toMatch(/proof\.pdf.*by "Ann"/);
  });

  it('control: the current holder\'s own upload, recorded either way, is listed under them', async () => {
    expect(await seal([{ type: 'recipient.attachment_uploaded', actorRecipientId: 'r1', data: upload }])).toMatch(/proof\.pdf.*by "Alice"/);
    expect(await seal([])).toMatch(/proof\.pdf.*by "Alice"/);
  });
});

describe('SECURITY: a second commitment for one recipient, or a second send, is refused, never read as replacing the first', () => {
  /** `events` with one more event after them, signed with the org key as the application would append it. */
  const plus = async (events: PreparedEnvelopeEvent[], event: Omit<RecordEnvelopeEventArgs, 'envelopeId'>) => [
    ...events,
    await prepareEnvelopeEvent({ key: state.key, prior: events.at(-1)!, createdAt: SIGNED_AT, event: { envelopeId: 'env1', ...event } }),
  ];

  // What the attack records: the rows changed and set back to NOT_SIGNED,
  // then signed (or skipped) again through the application, whose second
  // event commits to the changed rows. Each row now matches that event.
  it.each([
    ['a second recipient.signed over a changed amount', async (env: Envelope, events: PreparedEnvelopeEvent[]) => {
      fieldOf(env, 'amount').value = 'USD 9,000,000';
      return plus(events, { type: 'recipient.signed', actorRecipientId: 'r1', data: { hasTypedSignature: true, bound: boundOf(env, 'r1') } });
    }],
    ['a second recipient.skipped_by_condition over a changed name', async (env: Envelope, events: PreparedEnvelopeEvent[]) => {
      recipient(env, 'r2').name = 'Mallory';
      return plus(events, { type: 'recipient.skipped_by_condition', actorRecipientId: 'r2', data: { sourceFieldId: 'amount', bound: boundOf(env, 'r2') } });
    }],
    ['a skip recorded after a signing of the same recipient', async (env: Envelope, events: PreparedEnvelopeEvent[]) => {
      Object.assign(recipient(env, 'r1'), { signingStatus: 'SKIPPED', signedAt: null });
      return plus(events, { type: 'recipient.skipped_by_condition', actorRecipientId: 'r1', data: { sourceFieldId: 'amount', bound: boundOf(env, 'r1') } });
    }],
    ['a second envelope.sent', async (env: Envelope, events: PreparedEnvelopeEvent[]) => {
      const documents = env.items.map((item) => ({ itemId: item.id, canonicalSha256: state.rows.get(item.documentFileId)!.canonicalSha256 }));
      return plus(events, { type: 'envelope.sent', actorUserId: 'u1', data: { routingMode: 'SEQUENTIAL', recipientCount: 2, documents, ...sentBinding(env) } });
    }],
  ])('signs nothing for %s, and the verifier refuses such a chain', async (_what, attack) => {
    const env = rows();
    env.auditEvents = await attack(env, await chain(env));
    state.envelope = env;

    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).subject).toBe('chain');
    expect(state.manifestsSigned).toBe(0);
    expect(JSON.stringify((err as SealBindingError).detail)).not.toMatch(/9,000,000|Mallory/);
  });

  it('control: one signing and one skip per recipient, and one send, seal', async () => {
    const env = rows();
    env.auditEvents = await chain(env);
    state.envelope = env;
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).resolves.toBeDefined();
    expect(state.manifestsSigned).toBe(1);
  });
});

describe('SECURITY: rows no signing covers are held to the layout the chain last recorded', () => {
  /** Rows of an envelope sent with a copy recipient and a note placed for them. */
  function rowsWithCopy(): Envelope {
    const env = rows();
    env.recipients.push(copyRecipient());
    env.fields.push(field('ccnote', 'r9', 'TEXT', 0.15, { value: 'For your records', required: false }));
    return env;
  }
  /** One more event after the chain's last, as a correction or reassignment records it. */
  const append = async (events: PreparedEnvelopeEvent[], event: Omit<RecordEnvelopeEventArgs, 'envelopeId'>) => [
    ...events,
    await prepareEnvelopeEvent({ key: state.key, prior: events.at(-1)!, createdAt: SIGNED_AT, event: { envelopeId: 'env1', ...event } }),
  ];

  it('control: an envelope sent with a copy recipient and their field seals and verifies; the field, which nobody signed for, draws nothing', async () => {
    const env = rowsWithCopy();
    env.auditEvents = await chain(env);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.checks).toContain('3 recipient(s) are the ones the audit chain recorded, in the roles it recorded');
    expect(await drawnText(build.bytes)).not.toContain('For your records');
  });

  it.each([
    ['their field\'s value', (env: Envelope) => { fieldOf(env, 'ccnote').value = 'Buyer also owes USD 9,000,000'; }],
    ['their field moved', (env: Envelope) => { fieldOf(env, 'ccnote').x = 0.6; }],
    ['their name', (env: Envelope) => { recipient(env, 'r9').name = 'Mallory'; }],
    ['their email', (env: Envelope) => { recipient(env, 'r9').email = 'mallory@example.com'; }],
    ['a signature row given to them', (env: Envelope) => { recipient(env, 'r9').signatures.push({ imagePngBase64: OTHER_PNG, typedSignature: 'Copy', fieldId: null }); }],
    ['their row and field removed', (env: Envelope) => { env.recipients = env.recipients.filter((r) => r.id !== 'r9'); env.fields = env.fields.filter((f) => f.recipientId !== 'r9'); }],
  ])('signs nothing when a copy recipient\'s rows were changed after the send: %s', async (_what, alter) => {
    const env = rowsWithCopy();
    env.auditEvents = await chain(env);
    alter(env);
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).subject).toBe('envelope');
    expect(state.manifestsSigned).toBe(0);
  });

  it('a recipient the sender replaced, added or removed after the send seals, because the event recorded the layout after the change', async () => {
    // Sent with a copy recipient; then the sender replaced them, added a
    // second, and removed the first (its field goes with it).
    const env = rowsWithCopy();
    let events = await chain(env);
    Object.assign(recipient(env, 'r9'), { name: 'Dana', email: 'dana@example.com' });
    events = await append(events, { type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r9', data: { operation: 'replaceRecipient', recipientId: 'r9', layout: layoutOf(env) } });
    env.recipients.push(copyRecipient({ id: 'r10', name: 'Eli', email: 'eli@example.com', signingOrder: 10 }));
    events = await append(events, { type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'addRecipient', layout: layoutOf(env) } });
    // A change that is not of recipients carries no layout and changes nothing here.
    events = await append(events, { type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'updateMessage', before: null, after: 'hello' } });
    const afterAdd = structuredCloneRows(env);
    env.recipients = env.recipients.filter((r) => r.id !== 'r9');
    env.fields = env.fields.filter((f) => f.recipientId !== 'r9');
    const removed = await append(events, { type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'removeRecipient', layout: layoutOf(env) } });

    state.envelope = { ...env, auditEvents: removed };
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.checks).toContain('3 recipient(s) are the ones the audit chain recorded, in the roles it recorded');

    // Before the removal was recorded the rows were the ones the add recorded...
    state.envelope = { ...afterAdd, auditEvents: events };
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).resolves.toBeDefined();
    // ...and rows changed without an event (here: the removal, unrecorded) are refused.
    state.manifestsSigned = 0;
    state.envelope = { ...env, auditEvents: events };
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).rejects.toBeInstanceOf(SealBindingError);
    expect(state.manifestsSigned).toBe(0);
  });

  it('a pending signer reassigned after the send, who then signs, seals: the reassignment recorded the layout, their signing the rest', async () => {
    const env = rows();
    // As sent: Alice had not signed yet and the row was still Alan's.
    const asSent = structuredCloneRows(env);
    Object.assign(recipient(asSent, 'r1'), { name: 'Alan', email: 'alan@example.com' });
    const documents = [{ itemId: 'item1', canonicalSha256: state.rows.get('df1')!.canonicalSha256 }];
    let events: PreparedEnvelopeEvent[] = [await prepareEnvelopeEvent({
      key: state.key, prior: null, createdAt: SIGNED_AT,
      event: { envelopeId: 'env1', type: 'envelope.sent', actorUserId: 'u1', data: { routingMode: 'SEQUENTIAL', recipientCount: 2, documents, ...sentBinding(asSent) } },
    })];
    events = await append(events, { type: 'recipient.reassigned', actorRecipientId: 'r1', data: { fromEmail: 'alan@example.com', toEmail: 'alice@example.com', layout: layoutOf(env) } });
    events = await append(events, { type: 'recipient.signed', actorRecipientId: 'r1', data: { hasTypedSignature: true, bound: boundOf(env, 'r1') } });
    events = await append(events, { type: 'recipient.skipped_by_condition', actorRecipientId: 'r2', data: { sourceFieldId: 'amount', bound: boundOf(env, 'r2') } });
    state.envelope = { ...env, auditEvents: events };
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    expect((await verifySealedPdf(build.bytes, { ...trust(), strict: true })).ok).toBe(true);
  });

  it('refuses a COMPLETED envelope with a recipient in a signing role who neither signed nor was skipped', async () => {
    const env = { ...rows(), status: 'COMPLETED', completedAt: COMPLETED_AT };
    env.recipients.push(copyRecipient({ recipientRole: 'SIGNER' }));
    env.auditEvents = await chain(env, 'bound', true);
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealBindingError);
    expect(state.manifestsSigned).toBe(0);
  });

  it('a signer the sender added while the last signature was completing is not a fault of the rows: the build goes on, for the claim to turn down', async () => {
    // The correction committed (row and event with its layout) before the
    // build read the envelope; completion's claim then finds a pending
    // signer and stores nothing. A refusal here would be recorded as tampering.
    const env = rows();
    let events = await chain(env);
    env.recipients.push(copyRecipient({ recipientRole: 'SIGNER' }));
    events = await append(events, { type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'addRecipient', layout: layoutOf(env) } });
    state.envelope = { ...env, auditEvents: events };
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).resolves.toBeDefined();
  });

  it('reads the envelope a second time before believing a mismatch, so a correction that commits between its reads is not taken for tampering', async () => {
    // First read: the recipients as they were, with the chain as it is after
    // a replacement (rows and events are separate reads). Second read: both after it.
    const before = rowsWithCopy();
    let events = await chain(before);
    const after = structuredCloneRows(before);
    Object.assign(recipient(after, 'r9'), { name: 'Dana', email: 'dana@example.com' });
    events = await append(events, { type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r9', data: { operation: 'replaceRecipient', layout: layoutOf(after) } });
    const reads = [{ ...before, auditEvents: events }, { ...after, auditEvents: events }];
    Object.defineProperty(state, 'envelope', { configurable: true, get: () => reads.shift() ?? { ...after, auditEvents: events } });
    try {
      const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
      expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
      expect(reads).toHaveLength(0);
    } finally {
      Object.defineProperty(state, 'envelope', { configurable: true, writable: true, value: null });
    }
  });

  it('the audit page prints the sender and organisation as they were sent, whatever their rows say now', async () => {
    const env = rows();
    env.auditEvents = await chain(env);
    // A profile renamed since (legitimately, or not): the seal is not refused, and does not print it.
    Object.assign(env, { createdBy: { name: 'Mallory Impostor', email: 'mallory@example.com' }, org: { name: 'Mallory Holdings' } });
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const text = await drawnText(build.bytes);
    expect(text).toContain('Sender');
    expect(text).toContain('sender@example.com');
    expect(text).not.toMatch(/Mallory|mallory@/);
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
  });

  it('REGRESSION: on an envelope sent before bindings, a signer whose status was changed is still refused; rows no event recorded are sealed as before', async () => {
    for (const era of ['documents', 'legacy'] as const) {
      const flipped = rows();
      flipped.auditEvents = await chain(flipped, era);
      recipient(flipped, 'r1').signingStatus = 'NOT_SIGNED';
      state.envelope = flipped;
      await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).rejects.toBeInstanceOf(SealBindingError);

      // No layout was ever recorded for such an envelope, so a copy recipient's rows cannot be held to one.
      const env = rowsWithCopy();
      env.auditEvents = await chain(rows(), era);
      state.envelope = env;
      const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
      expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
    }
  });
});

/** A deep copy of rows (their dates and canonical-document rows kept as they are). */
function structuredCloneRows(env: Envelope): Envelope {
  return {
    ...env,
    items: env.items.map((i) => ({ ...i })),
    recipients: env.recipients.map((r) => ({ ...r, signatures: r.signatures.map((s) => ({ ...s })) })),
    fields: env.fields.map((f) => ({ ...f })),
  };
}

describe('REGRESSION: envelopes sent or signed before the chain bound their content still seal', () => {
  it('seals and verifies an envelope sent and signed before bindings existed, as it did', async () => {
    const env = rows();
    env.auditEvents = await chain(env, 'legacy');
    state.envelope = env;

    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });

    const result = await verifySealedPdf(build.bytes, trust());
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    // Nothing was recorded to compare with, and nothing is claimed.
    expect(result.checks.some((c) => /match the signed events|envelope\.sent recorded/.test(c))).toBe(false);
  });

  it('holds such an envelope\'s documents to envelope.sent where that event lists them (sent since 2026-10-24)', async () => {
    const env = rows();
    env.auditEvents = await chain(env, 'documents');
    state.envelope = env;
    expect((await verifySealedPdf((await buildSealedEnvelope({ envelopeId: 'env1', completion })).bytes, trust())).ok).toBe(true);

    Object.assign(env.items[0]!, { documentFileId: 'df2', documentFile: state.rows.get('df2') });
    state.manifestsSigned = 0;
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).rejects.toBeInstanceOf(SealBindingError);
    expect(state.manifestsSigned).toBe(0);
  });

  it('a chain that mixes an old signing and a new one: the new one is held to its binding, the old one cannot be', async () => {
    // Sent, and r1 signed, before the change; r3 signed after it.
    const build = async (alter?: (env: Envelope) => void) => {
      const env = rows();
      env.recipients.push({
        id: 'r3', name: 'Carol', email: 'carol@example.com', recipientRole: 'SIGNER', signingOrder: 3,
        signingStatus: 'SIGNED', signedAt: SIGNED_AT, signatures: [{ imagePngBase64: null, typedSignature: 'Carol', fieldId: 'csig' }],
      });
      env.fields.push(field('csig', 'r3', 'SIGNATURE', 0.25), field('cnote', 'r3', 'TEXT', 0.2, { value: 'agreed' }));
      const events = await chain(env, 'documents');
      events.push(await prepareEnvelopeEvent({
        key: state.key, prior: events.at(-1)!, createdAt: SIGNED_AT,
        event: { envelopeId: 'env1', type: 'recipient.signed', actorRecipientId: 'r3', data: { hasTypedSignature: true, bound: boundOf(env, 'r3') } },
      }));
      env.auditEvents = events;
      alter?.(env);
      state.envelope = env;
      return buildSealedEnvelope({ envelopeId: 'env1', completion });
    };

    const sealed = await build();
    const result = await verifySealedPdf(sealed.bytes, trust());
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.checks).toContain('1 recipient(s) match the signed events that recorded them');

    await expect(build((env) => { fieldOf(env, 'cnote').value = 'not agreed'; })).rejects.toBeInstanceOf(SealBindingError);
    await expect(build((env) => { recipient(env, 'r3').email = 'mallory@example.com'; })).rejects.toBeInstanceOf(SealBindingError);
    // The limit of what can be done for a signing recorded before the change:
    // its event committed to nothing, so its rows are sealed as they are.
    await expect(build((env) => { fieldOf(env, 'amount').value = 'USD 9,000,000'; })).resolves.toBeDefined();
  });

  it('on an envelope sent since bindings, a signing without one is refused', async () => {
    const env = rows();
    const events = await chain(env, 'documents');
    const sent = events.findIndex((e) => e.type === 'envelope.sent');
    // The chain is rebuilt with `binding` on envelope.sent and none on the signing.
    const rebuilt: PreparedEnvelopeEvent[] = [];
    for (const [i, e] of events.entries()) {
      rebuilt.push(await prepareEnvelopeEvent({
        key: state.key, prior: rebuilt.at(-1) ?? null, createdAt: e.createdAt,
        event: {
          envelopeId: 'env1', type: e.type, actorUserId: e.actorUserId, actorRecipientId: e.actorRecipientId,
          data: i === sent ? { ...e.data, ...sentBinding(env) } : e.data ?? undefined,
        },
      }));
    }
    env.auditEvents = rebuilt;
    state.envelope = env;
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).rejects.toBeInstanceOf(SealBindingError);
  });
});

describe('SECURITY: which fields a condition shows is held to the routing and turns the chain recorded', () => {
  // Alice (turn 1) ticked a box; Bob (turn 2) was shown, and filled, a field
  // that a ticked box shows. Whether Alice's box counts for Bob's condition
  // rests on the routing mode and their turns (fields/visibility.ts): in a
  // parallel envelope, or with their turns swapped, it reads as unticked and
  // Bob's entry would be left out of the sealed file.
  const ACCEPTED = 'Bob accepts the late fee';
  function bothSigned(): Envelope {
    const env = rows();
    Object.assign(recipient(env, 'r2'), {
      signingStatus: 'SIGNED', signedAt: SIGNED_AT, signatures: [{ imagePngBase64: null, typedSignature: 'Bob', fieldId: 'bobsig' }],
    });
    env.fields.push(
      field('agree', 'r1', 'CHECKBOX', 0.25, { value: 'true', required: false }),
      field('bobsig', 'r2', 'SIGNATURE', 0.2),
      field('fee', 'r2', 'TEXT', 0.15, { value: ACCEPTED, meta: { condition: { whenFieldId: 'agree', equals: 'true' } } }),
    );
    return env;
  }
  const ROUTING: Array<[string, (env: Envelope) => void]> = [
    ['the routing mode changed to PARALLEL', (env) => { env.routingMode = 'PARALLEL'; }],
    ['the two signers\' turns swapped', (env) => { recipient(env, 'r1').signingOrder = 2; recipient(env, 'r2').signingOrder = 1; }],
  ];

  it('control: unchanged rows seal, draw the field the condition showed, and verify', async () => {
    const env = bothSigned();
    env.auditEvents = await chain(env);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(await drawnText(build.bytes)).toContain(ACCEPTED);
  });

  it.each(ROUTING)('signs nothing when %s after the signing', async (_what, alter) => {
    const env = bothSigned();
    env.auditEvents = await chain(env);
    alter(env);
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).subject).toBe('envelope');
    expect((err as SealBindingError).detail).toEqual({ differs: ['routing, turns or field defaults'] });
    expect(state.manifestsSigned).toBe(0);
  });

  it('a recipient added by a correction is held to the turn that correction recorded', async () => {
    const env = bothSigned();
    const events = await chain(env);
    env.recipients.push(copyRecipient({ id: 'r10', name: 'Eli', email: 'eli@example.com', signingOrder: 10 }));
    events.push(await prepareEnvelopeEvent({
      key: state.key, prior: events.at(-1)!, createdAt: SIGNED_AT,
      event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'addRecipient', signingOrder: 10, layout: layoutOf(env) } },
    }));
    env.auditEvents = events;
    state.envelope = env;
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).resolves.toBeDefined();
    recipient(env, 'r10').signingOrder = 0;
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).rejects.toBeInstanceOf(SealBindingError);
  });

  // As envelope.sent recorded the layout until 2026-11-29: no `rules`; and,
  // for `withoutMode`, as if it had not recorded the routing mode either.
  const sentBefore = async (env: Envelope, withoutMode = false) => {
    const rebuilt: PreparedEnvelopeEvent[] = [];
    for (const e of await chain(env)) {
      let data = e.data ?? undefined;
      if (e.type === 'envelope.sent') {
        const layout: Record<string, unknown> = { ...(e.data as { layout: Record<string, unknown> }).layout };
        delete layout.rules;
        const sent: Record<string, unknown> = { ...e.data, layout };
        if (withoutMode) delete sent.routingMode;
        data = sent;
      }
      rebuilt.push(await prepareEnvelopeEvent({
        key: state.key, prior: rebuilt.at(-1) ?? null, createdAt: e.createdAt,
        event: { envelopeId: 'env1', type: e.type, actorUserId: e.actorUserId, actorRecipientId: e.actorRecipientId, data },
      }));
    }
    return rebuilt;
  };

  it('REGRESSION: an envelope whose layout was recorded before it named the routing and turns seals unchanged rows, and verifies', async () => {
    const env = bothSigned();
    env.auditEvents = await sentBefore(env);
    state.envelope = env;
    const unchanged = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    expect((await verifySealedPdf(unchanged.bytes, { ...trust(), strict: true })).ok).toBe(true);
    expect(await drawnText(unchanged.bytes)).toContain(ACCEPTED);
  });

  it('SECURITY: such an envelope is still held to the routing mode its envelope.sent recorded', async () => {
    const env = bothSigned();
    env.auditEvents = await sentBefore(env);
    env.routingMode = 'PARALLEL';
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).subject).toBe('envelope');
    expect((err as SealBindingError).detail).toEqual({ differs: ['routing mode'] });
    expect(state.manifestsSigned).toBe(0);
  });

  it('REGRESSION (known gap): such an envelope\'s turns were never recorded, so rows changed since are sealed as they are', async () => {
    const env = bothSigned();
    env.auditEvents = await sentBefore(env);
    recipient(env, 'r1').signingOrder = 2;
    recipient(env, 'r2').signingOrder = 1;
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
    expect(await drawnText(build.bytes)).not.toContain(ACCEPTED);
  });

  // A signing since 2026-12-02 records which of its fields it showed; here
  // each signer was shown all of theirs (Bob's `fee`, Alice's box ticked).
  const withShown = async (events: PreparedEnvelopeEvent[], env: Envelope) => {
    const rebuilt: PreparedEnvelopeEvent[] = [];
    for (const e of events) {
      let data = e.data ?? undefined;
      if (e.type === 'recipient.signed' && e.actorRecipientId) {
        const ids = env.fields.filter((f) => f.recipientId === e.actorRecipientId).map((f) => f.id as string);
        const bound = (e.data as { bound: Record<string, unknown> }).bound;
        data = { ...e.data, bound: { ...bound, shown: shownFieldsDigest(ids) } };
      }
      rebuilt.push(await prepareEnvelopeEvent({
        key: state.key, prior: rebuilt.at(-1) ?? null, createdAt: e.createdAt,
        event: { envelopeId: 'env1', type: e.type, actorUserId: e.actorUserId, actorRecipientId: e.actorRecipientId, data },
      }));
    }
    return rebuilt;
  };

  it('control: signings that recorded the fields they showed seal unchanged rows, draw those fields, and verify', async () => {
    const env = bothSigned();
    env.auditEvents = await withShown(await chain(env), env);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(await drawnText(build.bytes)).toContain(ACCEPTED);
  });

  it('SECURITY: on a layout recorded before it named the turns, a signing that recorded what it showed closes the known gap: swapped turns sign nothing', async () => {
    const env = bothSigned();
    env.auditEvents = await withShown(await sentBefore(env), env);
    recipient(env, 'r1').signingOrder = 2;
    recipient(env, 'r2').signingOrder = 1;
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).subject).toBe('recipient');
    expect((err as SealBindingError).detail).toEqual({ recipientId: 'r2', event: 'recipient.signed', differs: ['fields shown'] });
    expect(state.manifestsSigned).toBe(0);
  });

  it('REGRESSION: a chain whose envelope.sent carries no routing mode is read as before', async () => {
    const env = bothSigned();
    env.auditEvents = await sentBefore(env, true);
    env.routingMode = 'PARALLEL';
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
    expect(await drawnText(build.bytes)).not.toContain(ACCEPTED);
  });

  // An envelope sent before formula text was limited, holding more than
  // MAX_ENVELOPE_FORMULA_CHARS: none of its formulas is read at any step
  // (fields/visibility.ts). Alice's `total` would work out to 4; read as
  // nothing, it showed Bob `fee`, whose condition is on it being blank.
  function overFormulaBudget(pads: number): Envelope {
    const env = rows();
    Object.assign(recipient(env, 'r2'), {
      signingStatus: 'SIGNED', signedAt: SIGNED_AT, signatures: [{ imagePngBase64: null, typedSignature: 'Bob', fieldId: 'bobsig' }],
    });
    env.fields.push(
      field('qty', 'r1', 'NUMBER', 0.3, { value: '2', required: false }),
      field('total', 'r1', 'FORMULA', 0.35, { required: false, meta: { formula: '{qty} * 2' } }),
      ...Array.from({ length: pads }, (_, i) => field(`pad${i}`, 'r1', 'FORMULA', 0.4, { required: false, meta: { formula: '{'.repeat(2000) } })),
      field('bobsig', 'r2', 'SIGNATURE', 0.2),
      field('fee', 'r2', 'TEXT', 0.15, { value: ACCEPTED, meta: { condition: { whenFieldId: 'total', equals: '' } } }),
    );
    return env;
  }

  it('SECURITY: an envelope over the formula limit, whose signing showed a field on a formula read as nothing, seals that field and verifies', async () => {
    const env = overFormulaBudget(50);
    env.auditEvents = await withShown(await chain(env), env);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(await drawnText(build.bytes)).toContain(ACCEPTED);
  });

  it('control: within the limit the formula is read (4), so a signing that recorded `fee` as shown is refused, as any such difference is', async () => {
    const env = overFormulaBudget(49);
    env.auditEvents = await withShown(await chain(env), env);
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).detail).toEqual({ recipientId: 'r2', event: 'recipient.signed', differs: ['fields shown'] });
    expect(state.manifestsSigned).toBe(0);
  });
});

describe('SECURITY: a signing from before 2026-12-02 is not drawn by a formula reading other than the one it was shown by', () => {
  // Bob (turn 2) signed before 2026-12-02: his signing records the field
  // rules (`visibility: 1`) but not which fields it showed (`shown`). A box
  // of his is conditioned on Alice's `total`, which the evaluator then
  // worked out (4) and which the 2026-12-02 release reads as nothing (nested
  // past MAX_FORMULA_NESTING, or in an envelope over the formula text limit).
  const nested = (depth: number) => `${'('.repeat(depth)}{qty} * 2${')'.repeat(depth)}`;
  function bobSignedEarlier(totalFormula: string, equals: string, pads = 0): Envelope {
    const env = rows();
    Object.assign(recipient(env, 'r2'), {
      signingStatus: 'SIGNED', signedAt: SIGNED_AT, signatures: [{ imagePngBase64: null, typedSignature: 'Bob Mark', fieldId: 'bobsig' }],
    });
    env.fields.push(
      field('qty', 'r1', 'NUMBER', 0.3, { value: '2', required: false }),
      field('total', 'r1', 'FORMULA', 0.35, { value: '4', required: false, meta: { formula: totalFormula } }),
      ...Array.from({ length: pads }, (_, i) => field(`pad${i}`, 'r1', 'FORMULA', 0.4, { required: false, meta: { formula: '{'.repeat(2000) } })),
      field('bobsig', 'r2', 'SIGNATURE', 0.2),
      field('bobmark', 'r2', 'SIGNATURE', 0.1, { meta: { condition: { whenFieldId: 'total', equals } } }),
    );
    return env;
  }
  const marks = async (bytes: Uint8Array) => (await drawnText(bytes)).split('\n').filter((line) => line === 'Bob Mark').length;
  /** The chain, with Bob's signing as one recorded before the field rules' marker (`legacy`) or as it is. */
  const rechain = async (env: Envelope, legacy: boolean) => {
    const rebuilt: PreparedEnvelopeEvent[] = [];
    for (const e of await chain(env)) {
      let data = e.data ?? undefined;
      if (legacy && e.type === 'recipient.signed' && e.actorRecipientId === 'r2') {
        const { visibility: _visibility, ...rest } = e.data as Record<string, unknown>;
        data = rest;
      }
      rebuilt.push(await prepareEnvelopeEvent({
        key: state.key, prior: rebuilt.at(-1) ?? null, createdAt: e.createdAt,
        event: { envelopeId: 'env1', type: e.type, actorUserId: e.actorUserId, actorRecipientId: e.actorRecipientId, data },
      }));
    }
    return rebuilt;
  };
  const refused = async (env: Envelope) => {
    state.envelope = env;
    const err = await buildSealedEnvelope({ envelopeId: 'env1', completion }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedUnderEarlierFormulaReadingError);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).detail).toEqual({ recipientId: 'r2', event: 'recipient.signed', why: 'signed under the formula reading before 2026-12-02' });
    expect(state.manifestsSigned).toBe(0);
  };

  it('control: within the limits both readings agree, so the box his signing showed is drawn with his mark, and the file verifies', async () => {
    const env = bobSignedEarlier(nested(MAX_FORMULA_NESTING), '4');
    env.auditEvents = await chain(env);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(await marks(build.bytes)).toBe(2);
  });

  it('refuses, signing nothing, rather than draw his mark in a box hidden from him (a formula nested past the limit)', async () => {
    const env = bobSignedEarlier(nested(MAX_FORMULA_NESTING + 1), '');
    env.auditEvents = await chain(env);
    await refused(env);
  });

  it('refuses, signing nothing, rather than leave out a box he was shown and signed in', async () => {
    const env = bobSignedEarlier(nested(MAX_FORMULA_NESTING + 1), '4');
    env.auditEvents = await chain(env);
    await refused(env);
  });

  it('refuses on an envelope over the formula text limit, whose formulas the earlier reading read', async () => {
    const env = bobSignedEarlier('{qty} * 2', '', 50);
    env.auditEvents = await chain(env);
    await refused(env);
  });

  it('refuses a re-seal of a COMPLETED envelope alike', async () => {
    const env = { ...bobSignedEarlier(nested(MAX_FORMULA_NESTING + 1), ''), status: 'COMPLETED', completedAt: COMPLETED_AT };
    env.auditEvents = await chain(env, 'bound', true);
    state.envelope = env;
    await expect(buildSealedEnvelope({ envelopeId: 'env1' })).rejects.toBeInstanceOf(SealedUnderEarlierFormulaReadingError);
    expect(state.manifestsSigned).toBe(0);
  });

  it('control: his fields that rest on no such formula are drawn as before, the file verifies', async () => {
    const env = bobSignedEarlier(nested(MAX_FORMULA_NESTING + 1), '2');
    fieldOf(env, 'bobmark').meta = { condition: { whenFieldId: 'qty', equals: '2' } };
    env.auditEvents = await chain(env);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    expect((await verifySealedPdf(build.bytes, { ...trust(), strict: true })).ok).toBe(true);
    expect(await marks(build.bytes)).toBe(2);
  });

  it('control: a signing from before the field rules\' marker keeps the earlier rule, which reads no formula, and seals as before', async () => {
    // The earlier rule reads another recipient's field as empty: `equals: ''` was shown.
    const env = bobSignedEarlier(nested(MAX_FORMULA_NESTING + 1), '');
    env.auditEvents = await rechain(env, true);
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    expect((await verifySealedPdf(build.bytes, { ...trust(), strict: true })).ok).toBe(true);
    expect(await marks(build.bytes)).toBe(2);
  });
});

describe("SECURITY: the seal draws only what a signer signed for or was shown, not other recipients' sender content they never saw", () => {
  const VOID = 'Clause 5 is void';
  /** Alice signed; Bob, a second signer, too; Cara is a copy recipient. */
  function threeRecipients(): Envelope {
    const env = rows();
    Object.assign(recipient(env, 'r2'), {
      signingStatus: 'SIGNED', signedAt: SIGNED_AT, signatures: [{ imagePngBase64: null, typedSignature: 'Bob', fieldId: 'bobsig' }],
    });
    env.recipients.push(copyRecipient({ name: 'Cara Copy' }));
    env.fields = env.fields.filter((f) => f.id !== 'bobname');
    env.fields.push(field('bobsig', 'r2', 'SIGNATURE', 0.2));
    return env;
  }
  /** The chain, each signing recorded with the sender-content marker (`marked`: the recipients whose signing page showed it). */
  const chainMarked = async (env: Envelope, marked: string[]) => {
    const rebuilt: PreparedEnvelopeEvent[] = [];
    for (const e of await chain(env)) {
      let data = e.data ?? undefined;
      if (e.type === 'recipient.signed' && e.actorRecipientId && marked.includes(e.actorRecipientId)) data = { ...e.data, senderContent: 1 };
      rebuilt.push(await prepareEnvelopeEvent({
        key: state.key, prior: rebuilt.at(-1) ?? null, createdAt: e.createdAt,
        event: { envelopeId: 'env1', type: e.type, actorUserId: e.actorUserId, actorRecipientId: e.actorRecipientId, data },
      }));
    }
    return rebuilt;
  };
  const seal = async (env: Envelope) => {
    state.envelope = env;
    const build = await buildSealedEnvelope({ envelopeId: 'env1', completion });
    const result = await verifySealedPdf(build.bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    // The document's page as pdf.js reads it (the audit page after it lists every recipient).
    const pdf = await getDocument({ data: new Uint8Array(build.bytes), verbosity: 0 }).promise;
    const items = await pdf.getPage(1).then((page) => page.getTextContent());
    await pdf.destroy();
    return items.items.map((item) => ('str' in item ? item.str : '')).filter(Boolean).join('\n');
  };

  it.each([
    ['a NOTE', (env: Envelope) => env.fields.push(field('ccnote', 'r9', 'NOTE', 0.15, { required: false, meta: { noteText: VOID } }))],
    ['a NAME', (env: Envelope) => env.fields.push(field('ccname', 'r9', 'NAME', 0.15, { required: false }))],
    ['a required DATE (once sealed with the seal\'s date)', (env: Envelope) => env.fields.push(field('ccdate', 'r9', 'DATE', 0.15))],
  ])("draws nothing for %s placed for a copy recipient, who never signs, and still verifies", async (_what, add) => {
    const env = threeRecipients();
    add(env);
    env.auditEvents = await chainMarked(env, ['r1', 'r2']);
    const text = await seal(env);
    expect(text).not.toContain(VOID);
    expect(text).not.toContain('Cara Copy');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("draws nothing for a skipped recipient's NAME, which no signer was shown", async () => {
    const env = rows();
    env.auditEvents = await chain(env);
    expect(await seal(env)).not.toContain('Bob');
  });

  it("draws another signer's note and stamp where every signer's page showed them (each signing recorded the marker)", async () => {
    const env = threeRecipients();
    env.fields.push(field('bobnote', 'r2', 'NOTE', 0.15, { required: false, meta: { noteText: VOID } }));
    env.auditEvents = await chainMarked(env, ['r1', 'r2']);
    expect(await seal(env)).toContain(VOID);
  });

  it("an envelope in flight, one of whose signers signed before signing pages showed it: another signer's note draws nothing", async () => {
    const env = threeRecipients();
    env.fields.push(field('bobnote', 'r2', 'NOTE', 0.15, { required: false, meta: { noteText: VOID } }));
    // Alice signed before this release; Bob, whose note it is, after.
    env.auditEvents = await chainMarked(env, ['r2']);
    const text = await seal(env);
    expect(text).not.toContain(VOID);
    // Alice's own fields, and Bob's own entries, are drawn as before.
    expect(text).toContain('USD 10,000');
    expect(text).toContain('Bob');
  });

  it("an envelope in flight: a locked default another signer's field holds draws nothing either, though stored as theirs", async () => {
    const env = threeRecipients();
    env.fields.push(field('boblocked', 'r2', 'TEXT', 0.15, { required: false, value: VOID, defaultValue: VOID, meta: { readOnly: true } }));
    env.auditEvents = await chainMarked(env, ['r2']);
    expect(await seal(env)).not.toContain(VOID);
    env.auditEvents = await chainMarked(env, ['r1', 'r2']);
    expect(await seal(env)).toContain(VOID);
  });

  it('control: on an envelope only one recipient signed, their own note draws, whenever they signed', async () => {
    const env = rows();
    env.fields.push(field('alicenote', 'r1', 'NOTE', 0.15, { required: false, meta: { noteText: VOID } }));
    env.auditEvents = await chain(env);
    expect(await seal(env)).toContain(VOID);
  });
});
