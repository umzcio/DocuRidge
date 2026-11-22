import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ed from '@noble/ed25519';
import { PDFDocument } from 'pdf-lib';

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
import { signingBinding, stampedField, storedValueDigest } from '../audit/binding';
import { SealBindingError } from '../audit/seal-binding';
import { verifySealedPdf } from '../verify/sealed-pdf';
import { makeTestKey, solidPng } from '../verify/__fixtures__/sealed-pdf';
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
      data: { routingMode: 'SEQUENTIAL', recipientCount: 2, ...(era === 'legacy' ? {} : { documents }), ...(era === 'bound' ? { binding: 1 } : {}) },
    },
    {
      type: 'recipient.field_filled', actorRecipientId: 'r1',
      data: { fieldId: 'amount', type: 'TEXT', ...(era === 'bound' ? { valueSha256: storedValueDigest('USD 10,000') } : {}) },
    },
    { type: 'recipient.signed', actorRecipientId: 'r1', data: { hasDrawnSignature: true, hasTypedSignature: true, ...bound('r1') } },
    { type: 'recipient.skipped_by_condition', actorRecipientId: 'r2', data: { sourceFieldId: 'amount', expected: 'x', actual: 'USD 10,000', ...bound('r2') } },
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
          data: i === sent ? { ...e.data, binding: 1 } : e.data ?? undefined,
        },
      }));
    }
    env.auditEvents = rebuilt;
    state.envelope = env;
    await expect(buildSealedEnvelope({ envelopeId: 'env1', completion })).rejects.toBeInstanceOf(SealBindingError);
  });
});
