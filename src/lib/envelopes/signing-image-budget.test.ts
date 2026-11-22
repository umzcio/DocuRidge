import { crc32 } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';

/**
 * A signing submission is refused, with nothing committed, when its images
 * together with everything already stored would take the envelope past the
 * seal's image budget (sealing would otherwise fail after the last signer).
 */

const png = (r: number, g: number, b: number, size = 20) => solidPng(r, g, b, size).toString('base64');

/**
 * A distinct 1x1 PNG padded to `total` bytes with an ancillary chunk: it
 * passes the per-image checks at the 2 MiB cap and adds one pixel.
 */
function paddedPng(i: number, total = 2097152): string {
  const bare = solidPng(i % 256, 0, 0, 1);
  const pad = Buffer.alloc(total - bare.length - 12, 0x41);
  pad.writeUInt32BE(i, 0);
  const typeAndData = Buffer.concat([Buffer.from('prVt', 'latin1'), pad]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(pad.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData) >>> 0);
  // After the signature (8 bytes) and IHDR (25), before IDAT.
  return Buffer.concat([bare.subarray(0, 33), len, typeAndData, crc, bare.subarray(33)]).toString('base64');
}

const mocks = vi.hoisted(() => ({
  storedSignatures: [] as Array<{ imagePngBase64: string | null }>,
  storedFields: [] as Array<Record<string, unknown>>,
  fieldUpdate: vi.fn(),
  signatureCreate: vi.fn(),
  record: vi.fn(),
  committed: vi.fn(),
  reads: vi.fn(),
  ownFields: null as null | Array<Record<string, unknown>>,
}));

const envelopeFields = () => [
  { id: 'sig', envelopeId: 'env1', recipientId: 'r1', type: 'SIGNATURE', required: true, value: null, defaultValue: null, meta: null },
  { id: 'draw', envelopeId: 'env1', recipientId: 'r1', type: 'DRAWING', required: false, value: null, defaultValue: null, meta: null },
  { id: 'other-draw', envelopeId: 'env1', recipientId: 'r2', type: 'DRAWING', required: false, value: null, defaultValue: null, meta: null },
];

vi.mock('../prisma', () => ({
  prisma: {
    recipient: {
      findUnique: async () => ({
        id: 'r1', envelopeId: 'env1', email: 'signer@example.com', name: 'Signer', recipientRole: 'SIGNER',
        envelope: { recipients: [], fields: mocks.ownFields ?? envelopeFields(), items: [] },
      }),
    },
    fieldAttachment: { findMany: async () => [] },
  },
}));
vi.mock('../audit/envelope', () => {
  const tx = {
    // A read by `recipientId` is the signing commit reading back the one
    // recipient's own rows for the chain; the reads counted are those of
    // what the whole envelope stores.
    field: {
      update: mocks.fieldUpdate,
      findMany: async ({ where }: { where?: { recipientId?: string } } = {}) => {
        if (where?.recipientId) return [];
        mocks.reads('field');
        return mocks.storedFields;
      },
    },
    signature: {
      create: mocks.signatureCreate,
      findMany: async ({ where }: { where?: { recipientId?: string } } = {}) => {
        if (where?.recipientId) return [];
        mocks.reads('signature');
        return mocks.storedSignatures;
      },
    },
    recipient: { updateMany: vi.fn(async () => ({ count: 1 })), findUnique: async () => ({ name: 'Signer', email: 'signer@example.com', signingStatus: 'SIGNED', signedAt: new Date() }) },
    envelope: { updateMany: vi.fn(async () => ({ count: 1 })) },
    user: { findUnique: vi.fn(async () => null), update: vi.fn() },
    fieldAttachment: { findMany: async () => [] },
  };
  return {
    recordEnvelopeEvent: vi.fn(),
    // Like the real one: the transaction commits only if `fn` returns.
    commitWithEnvelopeEvents: async (_envelopeId: string, fn: (t: unknown, record: unknown) => unknown) => {
      await fn(tx, mocks.record);
      mocks.committed();
      throw new Error('stop after the signing transaction');
    },
  };
});
vi.mock('../mail', () => ({ sendMail: vi.fn() }));
vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'https://docs.example.edu' }) }));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));

import { SigningImagesTooLargeError, completeRecipientSigning } from './lifecycle';

const submit = (extra: Record<string, unknown> = {}) => ({
  envelopeId: 'env1',
  recipientId: 'r1',
  jti: 'jti1',
  ipAddress: '203.0.113.9',
  userAgent: 'vitest',
  fieldValues: {} as Record<string, string>,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  // 20x20 images are 400 pixels each; the budget allows two distinct ones.
  vi.stubEnv('SEAL_MAX_IMAGE_PIXELS', '1000');
  mocks.storedSignatures = [];
  mocks.storedFields = envelopeFields();
  mocks.ownFields = null;
});

function expectNothingWritten(): void {
  expect(mocks.fieldUpdate).not.toHaveBeenCalled();
  expect(mocks.signatureCreate).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.committed).not.toHaveBeenCalled();
}

describe('the seal image budget at signing', () => {
  it('refuses a submission whose drawing and signature, with the stored images, exceed the budget', async () => {
    // Another signer already stored a drawing: 400 + 400 + 400 > 1000.
    mocks.storedFields = envelopeFields().map((f) => (f.id === 'other-draw' ? { ...f, value: `data:image/png;base64,${png(0, 0, 255)}` } : f));

    const err = await completeRecipientSigning(submit({
      signatureImagePngBase64: png(255, 0, 0),
      fieldValues: { draw: `data:image/png;base64,${png(0, 255, 0)}` },
    })).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SigningImagesTooLargeError);
    // Nothing the signer does to their own images helps (a typed signature is an image too):
    // the text says what does.
    expect((err as Error).message).toMatch(/^This document already holds as many signature and drawing images as it can be sealed with/);
    expect((err as Error).message).toMatch(/If a drawing is optional, leave it empty/);
    expect((err as Error).message).toMatch(/ask the sender/);
    expect((err as Error).message).not.toMatch(/type your signature/);
    expectNothingWritten();
  });

  it('counts stored signature rows and the submitted initials', async () => {
    mocks.storedSignatures = [{ imagePngBase64: png(9, 9, 9) }];

    await expect(completeRecipientSigning(submit({
      signatureImagePngBase64: png(255, 0, 0),
      initialsImagePngBase64: png(0, 255, 0),
    }))).rejects.toBeInstanceOf(SigningImagesTooLargeError);
    expectNothingWritten();
  });

  it('accepts a submission within the budget (an image used twice counts once)', async () => {
    const same = png(255, 0, 0);

    await expect(completeRecipientSigning(submit({
      signatureImagePngBase64: same,
      initialsImagePngBase64: same,
      fieldValues: { draw: `data:image/png;base64,${png(0, 255, 0)}` },
    }))).rejects.toThrow('stop after the signing transaction');

    expect(mocks.signatureCreate).toHaveBeenCalledTimes(2);
    expect(mocks.committed).toHaveBeenCalledTimes(1);
  });

  it('skips the check for a submission without images, which cannot add to the total', async () => {
    vi.stubEnv('SEAL_MAX_IMAGE_PIXELS', '1');

    await expect(completeRecipientSigning(submit({ typedSignature: 'Signer' })))
      .rejects.toThrow('stop after the signing transaction');
    expect(mocks.reads).not.toHaveBeenCalled();
    expect(mocks.committed).toHaveBeenCalledTimes(1);
  });

  it('refuses a submission whose own images exceed the byte budget before reading the stored images', async () => {
    const drawing = png(0, 255, 0);
    vi.stubEnv('SEAL_MAX_IMAGE_BYTES', String(drawing.length * 2 - 1));

    await expect(completeRecipientSigning(submit({
      signatureImagePngBase64: png(255, 0, 0),
      fieldValues: { draw: `data:image/png;base64,${drawing}` },
    }))).rejects.toBeInstanceOf(SigningImagesTooLargeError);
    expect(mocks.reads).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});

describe('the seal image byte budget across submissions', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses another 2 MiB image once the envelope stores eleven (sixty would pass the pixel budget)', async () => {
    mocks.storedSignatures = Array.from({ length: 11 }, (_, i) => ({ imagePngBase64: paddedPng(i) }));

    await expect(completeRecipientSigning(submit({ signatureImagePngBase64: paddedPng(11) })))
      .rejects.toBeInstanceOf(SigningImagesTooLargeError);
    expectNothingWritten();
  });

  it('refuses one submission that carries more than the budget in drawings at once', async () => {
    const fields = Array.from({ length: 13 }, (_, i) => ({
      id: `draw${i}`, envelopeId: 'env1', recipientId: 'r1', type: 'DRAWING', required: false, value: null, defaultValue: null, meta: null,
    }));
    mocks.ownFields = fields;
    const fieldValues = Object.fromEntries(fields.map((f, i) => [f.id, `data:image/png;base64,${paddedPng(i)}`]));

    await expect(completeRecipientSigning(submit({ typedSignature: 'Signer', fieldValues })))
      .rejects.toBeInstanceOf(SigningImagesTooLargeError);
    expect(mocks.reads).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it('accepts an image that keeps the envelope within the budget', async () => {
    mocks.storedSignatures = Array.from({ length: 10 }, (_, i) => ({ imagePngBase64: paddedPng(i) }));

    await expect(completeRecipientSigning(submit({ signatureImagePngBase64: paddedPng(10) })))
      .rejects.toThrow('stop after the signing transaction');
    expect(mocks.committed).toHaveBeenCalledTimes(1);
  });
});
