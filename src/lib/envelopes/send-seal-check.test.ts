import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  sources: new Map<string, Buffer>(),
  rows: new Map<string, Record<string, unknown>>(),
  uploadsDir: '',
  envelope: null as unknown as Record<string, unknown>,
  updateMany: vi.fn(),
  transaction: vi.fn(),
  commit: vi.fn(),
  chain: { events: 0, bytes: 0 },
}));

vi.mock('../prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async () => mocks.envelope,
      updateMany: mocks.updateMany,
      // Saving as a template counts the organisation's templates first.
      count: async () => 0,
    },
    documentFile: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = mocks.rows.get(where.id);
        return row ? structuredClone(row) : null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = mocks.rows.get(where.id as string);
        if (!row || !Object.entries(where).every(([k, v]) => row[k] === v)) return { count: 0 };
        Object.assign(row, structuredClone(data));
        return { count: 1 };
      },
    },
    // The sender and organisation as they are at send, which the event records.
    user: { findUnique: async () => ({ name: 'Sender', email: 'sender@example.com' }) },
    organisation: { findUnique: async () => ({ name: 'Org' }) },
    $transaction: mocks.transaction,
    // The audit chain's footprint, which send checks against its ceiling (chain-budget.ts).
    $queryRaw: async () => [mocks.chain],
  },
}));
vi.mock('../storage', async (importActual) => ({
  ...(await importActual<typeof import('../storage')>()),
  readPdfFromStorage: async (path: string) => mocks.sources.get(path)!,
}));
// The envelope's layout is read with the chain lock held, by queries these
// stand-ins do not model; what it holds is under test in audited-transitions.test.ts.
vi.mock('./signing-binding', async (actual) => ({
  ...(await actual<typeof import('./signing-binding')>()),
  envelopeLayoutInTx: async () => ({ v: 1, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64) }),
}));
vi.mock('../audit/envelope', () => ({
  commitWithEnvelopeEvents: mocks.commit,
  recordEnvelopeEvent: vi.fn(),
  publishEnvelopeEvents: vi.fn(),
}));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));
// The storage budget's queries are not modelled by these stand-ins; it is
// under test in storage-quota.integration.test.ts.
vi.mock('../storage-quota', async (actual) => ({
  ...(await actual<typeof import('../storage-quota')>()),
  admitEnvelopeSend: async () => () => undefined,
}));
vi.mock('../mail', () => ({ sendMail: vi.fn() }));
vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'https://docs.example.edu', UPLOADS_DIR: mocks.uploadsDir }) }));

import { sendEnvelope } from './lifecycle';
import { titleDigest } from '../audit/binding';
import { instantiateTemplate, saveEnvelopeAsTemplate } from '../templates/service';
import { FieldCapError } from './field-caps';
import { FieldRuleError, MAX_RULE_CHAIN_LINKS } from '../fields/rules';
import { EnvelopeNotSealableError } from '../pdf/envelope-seal-check';
import { CHAIN_SEND_MAX } from '../audit/chain-budget';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';

const ctx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };

async function pagesPdf(count: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < count; i++) doc.addPage([612, 792]);
  return Buffer.from(await doc.save());
}

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  mocks.chain = { events: 40, bytes: 20_000 };
  mocks.uploadsDir ||= mkdtempSync(join(tmpdir(), 'docuridge-send-seal-test-'));
  mocks.rows.clear();
  mocks.sources.set('org1/ok.pdf', await pagesPdf(1));
  // A template document stored before the seal caps existed: it never
  // passed the upload check, and now exceeds the page cap.
  mocks.sources.set('org1/legacy.pdf', await pagesPdf(3));
  mocks.sources.set('org1/eleven.pdf', await pagesPdf(11));
  vi.stubEnv('PDF_MAX_PAGES', '2');
  // All are stored documents with no canonical copy yet.
  for (const storagePath of ['org1/ok.pdf', 'org1/legacy.pdf', 'org1/eleven.pdf']) {
    mocks.rows.set(`df:${storagePath}`, {
      id: `df:${storagePath}`, orgId: 'org1', storagePath,
      canonicalStoragePath: null, canonicalSha256: null, canonicalVersion: null,
      canonicalPageCount: null, canonicalSealCost: null, canonicalRefusal: null,
    });
  }
});

afterAll(() => {
  rmSync(mocks.uploadsDir, { recursive: true, force: true });
});

function envelopeWith(paths: string[], extra: Record<string, unknown> = {}) {
  return {
    id: 'env1', orgId: 'org1', createdById: 'u1', status: 'DRAFT', type: 'DOCUMENT', title: 'Contract',
    expiresAt: null, routingMode: 'PARALLEL', message: null, meta: null,
    items: paths.map((p, i) => ({ id: `item${i}`, order: i + 1, title: `Doc ${i + 1}`, pageCount: 1, documentFileId: `df:${p}` })),
    recipients: [{ id: 'r1', email: 'alice@example.com', name: 'Alice', recipientRole: 'SIGNER', signingOrder: 1, tokenJti: null, signatures: [] }],
    fields: [{ id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0' }],
    ...extra,
  };
}

describe('send refuses documents sealing could not process', () => {
  it('refuses to send an envelope with a document over a seal cap, before anything changes', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf', 'org1/legacy.pdf']);

    await expect(sendEnvelope({ ctx, envelopeId: 'env1' }))
      .rejects.toThrow(/"Doc 2" can't be sent: This PDF is too large or complex/);

    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('refuses to instantiate a template with such a document, before creating the envelope', async () => {
    mocks.envelope = envelopeWith(['org1/legacy.pdf'], { type: 'TEMPLATE', recipients: [] });

    await expect(instantiateTemplate({ ctx, templateId: 'env1', roleMappings: {} }))
      .rejects.toThrow(/"Doc 1" can't be sent: This PDF is too large or complex/);

    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe('send and template use refuse envelopes over the field cap', () => {
  /** 2001 fields over 11 pages of the first document, as a template or API instance could hold them. */
  const manyFields = Array.from({ length: 2001 }, (_, i) => ({
    id: `f${i}`, recipientId: 'r1', required: true, envelopeItemId: 'item0', page: (i % 11) + 1,
  }));

  it('refuses to send an envelope holding 2001 fields, and sends nothing', async () => {
    vi.stubEnv('PDF_MAX_PAGES', '2000');
    mocks.envelope = envelopeWith(['org1/eleven.pdf'], { fields: manyFields });

    const err = await sendEnvelope({ ctx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FieldCapError);
    expect((err as Error).message).not.toMatch(/which has/);

    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('refuses to instantiate a 2001-field template, before creating the envelope', async () => {
    vi.stubEnv('PDF_MAX_PAGES', '2000');
    mocks.envelope = envelopeWith(['org1/ok.pdf'], { type: 'TEMPLATE', recipients: [], fields: manyFields });

    await expect(instantiateTemplate({ ctx, templateId: 'env1', roleMappings: {} }))
      .rejects.toBeInstanceOf(FieldCapError);

    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe('send refuses envelopes whose images would exceed the seal image budget', () => {
  const stamp = (id: string, png: Buffer) => ({
    id, recipientId: 'r1', required: false, envelopeItemId: 'item0', page: 1, type: 'STAMP', value: null,
    meta: { stampImageBase64: png.toString('base64') },
  });
  const signature = { id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', page: 1, type: 'SIGNATURE', value: null, meta: null };

  it('refuses STAMP images that together exceed SEAL_MAX_IMAGE_PIXELS, and sends nothing', async () => {
    vi.stubEnv('SEAL_MAX_IMAGE_PIXELS', '700');
    // Two distinct 20x20 stamps: 800 pixels.
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [signature, stamp('s1', solidPng(255, 0, 0, 20)), stamp('s2', solidPng(0, 255, 0, 20))],
    });

    const err = await sendEnvelope({ ctx, envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toMatch(/images on this envelope are too large to seal together/);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('counts stored signature images with the stamps, and an image used twice once', async () => {
    vi.stubEnv('SEAL_MAX_IMAGE_PIXELS', '700');
    const red = solidPng(255, 0, 0, 20);
    const withStored = (signatures: Array<{ imagePngBase64: string | null }>) => envelopeWith(['org1/ok.pdf'], {
      fields: [signature, stamp('s1', red), stamp('s2', red)],
      recipients: [{ id: 'r1', email: 'alice@example.com', name: 'Alice', recipientRole: 'SIGNER', signingOrder: 1, tokenJti: null, signatures }],
    });

    // The same stamp twice is one 400-pixel image; a stored 20x20 signature makes 800.
    mocks.envelope = withStored([{ imagePngBase64: solidPng(0, 0, 255, 20).toString('base64') }]);
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toBeInstanceOf(EnvelopeNotSealableError);

    mocks.envelope = withStored([{ imagePngBase64: null }]);
    mocks.commit.mockRejectedValueOnce(new Error('reached the commit'));
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow('reached the commit');
  });

  it('refuses STAMP images stored in more than SEAL_MAX_IMAGE_BYTES, counting a repeated stamp each time', async () => {
    const red = solidPng(255, 0, 0, 20);
    vi.stubEnv('SEAL_MAX_IMAGE_BYTES', String(red.toString('base64').length * 2));
    // Within the pixel budget (one distinct image), over the byte budget.
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [signature, stamp('s1', red), stamp('s2', red), stamp('s3', red)],
    });

    const err = await sendEnvelope({ ctx, envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toMatch(/images on this envelope are too large to seal together/);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});

describe('send and template use refuse a recipient with too many patterned fields', () => {
  /** As a clone, a template or an older version could hold them: no save-time check ran. */
  const patterned = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `f${i}`, recipientId: 'r1', required: true, envelopeItemId: 'item0', page: (i % 2) + 1,
    meta: { pattern: '^\\d{5}$' },
  }));

  it('refuses to send 201 patterned fields for one recipient, and sends nothing', async () => {
    vi.stubEnv('PDF_MAX_PAGES', '2000');
    mocks.envelope = envelopeWith(['org1/eleven.pdf'], { fields: patterned(201) });

    const err = await sendEnvelope({ ctx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FieldCapError);
    expect((err as Error).message).toBe('A recipient can have at most 200 fields with a validation pattern.');
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('does not refuse 200 of them for that reason', async () => {
    vi.stubEnv('PDF_MAX_PAGES', '2000');
    mocks.envelope = envelopeWith(['org1/eleven.pdf'], { fields: patterned(200) });

    const err = await sendEnvelope({ ctx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(FieldCapError);
  });

  it('refuses to instantiate such a template, before creating the envelope', async () => {
    vi.stubEnv('PDF_MAX_PAGES', '2000');
    mocks.envelope = envelopeWith(['org1/ok.pdf'], { type: 'TEMPLATE', recipients: [], fields: patterned(201) });

    await expect(instantiateTemplate({ ctx, templateId: 'env1', roleMappings: {} }))
      .rejects.toThrow('A recipient can have at most 200 fields with a validation pattern.');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe('send checks fields against the canonical page count, and records what was sent', () => {
  it('refuses a field on a page the document does not have, though the item row claims it', async () => {
    // A clone or template instance whose item row says 5 pages; the document has 1.
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [{ id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', page: 3 }],
    });
    (mocks.envelope.items as Array<Record<string, unknown>>)[0]!.pageCount = 5;

    const err = await sendEnvelope({ ctx, envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FieldCapError);
    expect((err as Error).message).toBe('A field is on page 3 of "Doc 1", which has 1 page(s).');
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('records each document\'s canonical sha256 in the envelope.sent event', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf', 'org1/eleven.pdf'], {
      fields: [{ id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item1', page: 11 }],
    });
    vi.stubEnv('PDF_MAX_PAGES', '2000');
    const recorded: Array<{ type: string; data: unknown }> = [];
    mocks.commit.mockImplementationOnce(async (_id: string, fn: (tx: unknown, record: unknown) => Promise<void>) => {
      const tx = { envelope: { updateMany: async () => ({ count: 1 }) } };
      await fn(tx, async (event: { type: string; data: unknown }) => { recorded.push(event); });
      throw new Error('stop after the commit');
    });

    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow('stop after the commit');

    const sent = recorded.find((e) => e.type === 'envelope.sent');
    expect(sent?.data).toEqual({
      routingMode: 'PARALLEL',
      recipientCount: 1,
      documents: [
        { itemId: 'item0', canonicalSha256: mocks.rows.get('df:org1/ok.pdf')!.canonicalSha256 },
        { itemId: 'item1', canonicalSha256: mocks.rows.get('df:org1/eleven.pdf')!.canonicalSha256 },
      ],
      // Every signing of this envelope commits to what the seal will stamp.
      binding: 1,
      // And what no signing covers: recipients, field placement, the fields
      // of recipients who never sign, the title, and who sent it.
      layout: { v: 1, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64) },
      title: titleDigest(mocks.envelope!.title as string),
      sender: { name: 'Sender', email: 'sender@example.com' },
      org: 'Org',
    });
    expect(mocks.rows.get('df:org1/ok.pdf')!.canonicalSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('SECURITY: send refuses a draft whose audit chain could not be sealed', () => {
  it('refuses a draft whose chain is over the send ceiling, before anything changes', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [{ id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', page: 1 }],
    });
    mocks.chain = { events: CHAIN_SEND_MAX.events + 1, bytes: 0 };

    const err = await sendEnvelope({ ctx, envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toMatch(/audit trail would be too large to seal\. Clone it and send the copy/);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('refuses by bytes as well', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [{ id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', page: 1 }],
    });
    mocks.chain = { events: 10, bytes: CHAIN_SEND_MAX.bytes };

    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toBeInstanceOf(EnvelopeNotSealableError);
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('sends a draft with the chain of an envelope at the field cap', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [{ id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', page: 1 }],
    });
    // 2000 fields added, and several hundred removed and added again.
    mocks.chain = { events: 2900, bytes: 2900 * 700 };
    mocks.commit.mockRejectedValueOnce(new Error('stop at the commit'));

    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow('stop at the commit');
  });

  it('refuses more recipients than the chain keeps room to record the signing of', async () => {
    const recipients = Array.from({ length: 101 }, (_, i) => ({
      id: `r${i}`, email: `signer${i}@example.com`, name: `Signer ${i}`, recipientRole: 'SIGNER', signingOrder: i + 1, tokenJti: null, signatures: [],
    }));
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      recipients,
      fields: recipients.map((r, i) => ({ id: `f${i}`, recipientId: r.id, required: true, envelopeItemId: 'item0', page: 1 })),
    });

    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow(/at most 100 recipients/);
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('refuses to use a template with more recipients than an envelope may have, with the same text', async () => {
    const recipients = Array.from({ length: 101 }, (_, i) => ({
      id: `r${i}`, email: `role-${i}@template.invalid`, name: `Role ${i}`, roleLabel: `Role ${i}`, recipientRole: 'SIGNER', signingOrder: i + 1,
    }));
    mocks.envelope = envelopeWith(['org1/ok.pdf'], { type: 'TEMPLATE', recipients, fields: [] });

    await expect(instantiateTemplate({ ctx, templateId: 'env1', roleMappings: {} }))
      .rejects.toThrow('An envelope can have at most 100 recipients.');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe('SECURITY: send refuses conditions and formulas the server could not enforce', () => {
  const at = (id: string, type: string, recipientId: string, meta: unknown = null) =>
    ({ id, type, recipientId, required: false, envelopeItemId: 'item0', page: 1, meta });
  const bob = { id: 'r2', email: 'bob@example.com', name: 'Bob', recipientRole: 'SIGNER', signingOrder: 2, tokenJti: null, signatures: [] };

  it('refuses a cloned draft whose field is conditioned on a NOTE, and sends nothing', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [
        { id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', type: 'SIGNATURE', page: 1 },
        at('note', 'NOTE', 'r1', { noteText: 'Read this' }),
        at('dep', 'TEXT', 'r1', { condition: { whenFieldId: 'note', equals: '' } }),
      ],
    });
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow(FieldRuleError);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a text default on an ATTACHMENT', { type: 'ATTACHMENT', defaultValue: 'Clause 5 is void', meta: null }],
    ['a read-only DATE whose default is not a date', { type: 'DATE', defaultValue: 'Clause 5 is void', meta: { readOnly: true } }],
    ['a read-only flag on a SIGNATURE', { type: 'SIGNATURE', defaultValue: null, meta: { readOnly: true } }],
  ])('SECURITY: refuses a draft (a clone, a template instance, an API envelope) with %s, and sends nothing', async (_what, over) => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [
        { id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', type: 'SIGNATURE', page: 1, defaultValue: null },
        { ...at('x', 'TEXT', 'r1'), ...over },
      ],
    });
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow(FieldRuleError);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a draft (a clone, a template instance, an API envelope) with a chain of references past the limit', async () => {
    const chain = (links: number) => Array.from({ length: links + 1 }, (_, i) =>
      at(`c${i}`, 'CHECKBOX', 'r1', i > 0 ? { condition: { whenFieldId: `c${i - 1}`, equals: 'true' } } : null));
    const signature = { id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', type: 'SIGNATURE', page: 1 };
    mocks.envelope = envelopeWith(['org1/ok.pdf'], { fields: [signature, ...chain(MAX_RULE_CHAIN_LINKS + 1)] });
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow(/chain of more than 100 references/);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a formula reading another signer's field in a parallel envelope", async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      recipients: [envelopeWith([]).recipients[0], bob],
      fields: [
        { id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', type: 'SIGNATURE', page: 1 },
        { id: 'f2', recipientId: 'r2', required: true, envelopeItemId: 'item0', type: 'SIGNATURE', page: 1 },
        at('n', 'NUMBER', 'r2'),
        at('t', 'FORMULA', 'r1', { formula: '{n} * 2' }),
      ],
    });
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow(/does not sign before/);
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  const signature = { id: 'f1', recipientId: 'r1', required: true, envelopeItemId: 'item0', type: 'SIGNATURE', page: 1 };

  it.each(['{'.repeat(2000), '{n} $ 2', '{} + 1'])(
    'refuses a draft (a clone, a template instance) holding a formula the evaluator cannot read (%j), and sends nothing',
    async (formula) => {
      mocks.envelope = envelopeWith(['org1/ok.pdf'], { fields: [signature, at('n', 'NUMBER', 'r1'), at('t', 'FORMULA', 'r1', { formula })] });
      await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow(/^A formula cannot be read as written \(/);
      expect(mocks.commit).not.toHaveBeenCalled();
      expect(mocks.updateMany).not.toHaveBeenCalled();
    },
  );

  it('sends a total over 80 fields as the builder stored it, past the 2,000 characters it was typed in', async () => {
    const ids = Array.from({ length: 80 }, (_, i) => `c${String(i).padStart(24, '0')}`);
    const formula = ids.map((id) => `{${id}}`).join('+');
    expect(formula.length).toBeGreaterThan(2000);
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      fields: [signature, ...ids.map((id) => at(id, 'NUMBER', 'r1')), at('total', 'FORMULA', 'r1', { formula })],
    });
    mocks.commit.mockRejectedValueOnce(new Error('stop at the commit'));
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow('stop at the commit');
  });

  it('refuses a draft whose formulas hold more text in all than an envelope may, and sends nothing', async () => {
    const formulas = Array.from({ length: 51 }, (_, i) => at(`t${i}`, 'FORMULA', 'r1', { formula: '1+'.repeat(999) + '1 ' }));
    mocks.envelope = envelopeWith(['org1/ok.pdf'], { fields: [signature, ...formulas] });
    await expect(sendEnvelope({ ctx, envelopeId: 'env1' })).rejects.toThrow(/at most 100,000 characters in all/);
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('refuses to use a template holding a formula the evaluator cannot read, before creating anything', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], {
      type: 'TEMPLATE',
      recipients: [{ id: 'r1', email: 'role-1@template.invalid', name: 'Signer', roleLabel: 'Signer', recipientRole: 'SIGNER', signingOrder: 1 }],
      fields: [signature, at('t', 'FORMULA', 'r1', { formula: '{a} + {' })],
    });
    await expect(instantiateTemplate({ ctx, templateId: 'env1', roleMappings: { r1: { name: 'Ada', email: 'ada@example.com' } } }))
      .rejects.toThrow(/^A formula cannot be read as written \(Unclosed \{/);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuses to save as a template an envelope holding a formula the evaluator cannot read', async () => {
    mocks.envelope = envelopeWith(['org1/ok.pdf'], { fields: [signature, at('t', 'FORMULA', 'r1', { formula: '{a} % 2' })] });
    await expect(saveEnvelopeAsTemplate({ ctx, sourceEnvelopeId: 'env1', title: 'T' }))
      .rejects.toThrow(/^A formula cannot be read as written \(Unexpected character "%"\)/);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
