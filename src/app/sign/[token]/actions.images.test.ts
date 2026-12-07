import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeJpeg, makePng, maximalPng } from '@/lib/signing/__fixtures__/images';

/**
 * The images of a signing submission (signature, initials, DRAWING values):
 * bounded together from cheap facts, then decompressed only inside the PDF
 * worker job. Under unit tests the job runs in this process
 * (PDF_WORKER_MODE=inline), so every inflate is recorded with whether a job
 * was running.
 */
const track = vi.hoisted(() => ({ inJob: false, jobs: 0, inflates: [] as boolean[] }));
const mocks = vi.hoisted(() => ({ completeRecipientSigning: vi.fn(), loadSigningSession: vi.fn() }));
vi.mock('node:zlib', async (orig) => {
  const actual = await orig<typeof import('node:zlib')>();
  return {
    ...actual,
    inflateSync: (...args: Parameters<typeof actual.inflateSync>) => {
      track.inflates.push(track.inJob);
      return actual.inflateSync(...args);
    },
  };
});
vi.mock('@/lib/pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('@/lib/pdf-worker/runner')>();
  return {
    ...actual,
    runPdfJob: vi.fn(async (...args: Parameters<typeof actual.runPdfJob>) => {
      // Counted, not flagged: several submissions' jobs can be under way at once.
      track.jobs++;
      track.inJob = true;
      try {
        return await actual.runPdfJob(...args);
      } finally {
        track.jobs--;
        track.inJob = track.jobs > 0;
      }
    }),
  };
});
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'user-agent': 'vitest' }),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('@/lib/envelopes/lifecycle', () => ({
  loadSigningSession: mocks.loadSigningSession,
  recordConsent: vi.fn(),
  recordAccessCodeUnlock: vi.fn(),
  completeRecipientSigning: mocks.completeRecipientSigning,
  attachRecipientFile: vi.fn(),
  declineEnvelope: vi.fn(),
  reassignRecipient: vi.fn(),
  RecipientChangedError: class extends Error {},
}));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: () => ({ ipAddress: '203.0.113.9', userAgent: 'vitest' }),
  getSession: async () => null,
}));
const limiter = vi.hoisted(() => ({ calls: [] as string[], refuse: '' }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    limiter.calls.push(`${action} ${key}`);
    return { allowed: !limiter.refuse || !key.startsWith(limiter.refuse), count: 1 };
  },
}));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/storage', () => ({
  stageRecipientAttachment: vi.fn(),
  AttachmentValidationError: class extends Error {},
}));
vi.mock('@/lib/documents/serve', () => ({ documentsUnavailableMessage: async () => null }));
vi.mock('@/lib/mail', () => ({ mayMailRecipient: () => true }));
vi.mock('@/lib/comments/service', () => ({ addComment: vi.fn() }));

const { submitSigningAction } = await import('./actions');
const { runPdfJob, PdfWorkerError } = await import('@/lib/pdf-worker/runner');
const { forgetImageVerdicts } = await import('@/lib/signing/image-set');

const TOO_LARGE =
  'Your signature and drawings are too large to submit together. Clear the largest drawings and draw them again, smaller, then submit again.';
const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString('base64')}`;

/** A session whose recipient has `count` DRAWING fields (d0, d1, …) and one TEXT field. */
function sessionWithDrawings(count: number) {
  mocks.loadSigningSession.mockResolvedValue({
    ok: true,
    envelope: {
      id: 'env1',
      fields: [
        { id: 'text', type: 'TEXT', recipientId: 'r1' },
        ...Array.from({ length: count }, (_, i) => ({ id: `d${i}`, type: 'DRAWING', recipientId: 'r1' })),
      ],
      items: [{ id: 'i1', documentFileId: 'df1' }],
    },
    recipient: { id: 'r1', email: 'alice@example.com', name: 'Alice', consentGivenAt: new Date() },
    jti: 'j1',
  });
}

function submit(fieldValues: Record<string, string>, more: Record<string, string> = {}) {
  const fd = new FormData();
  fd.set('token', 't');
  fd.set('fieldValues', JSON.stringify(fieldValues));
  for (const [k, v] of Object.entries(more)) fd.set(k, v);
  return submitSigningAction({ ok: false }, fd);
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetImageVerdicts();
  limiter.calls.length = 0;
  limiter.refuse = '';
  track.inflates.length = 0;
  mocks.completeRecipientSigning.mockResolvedValue({ envelopeStatus: 'IN_PROGRESS' });
});
afterEach(() => {
  // Whatever the case did, nothing was decompressed outside a worker job.
  expect(track.inflates.filter((inJob) => !inJob)).toEqual([]);
});

describe('submitSigningAction and the images of a submission', () => {
  it('refuses a submission of hundreds of maximal drawings in bounded time, decoding none', async () => {
    // What one 50 MB action body carries: about 570 copies of a 65 KB PNG that inflates to 64 MiB.
    // Checked one by one on this thread, that was half a minute of the event loop.
    const drawing = dataUrl(maximalPng());
    const count = 570;
    sessionWithDrawings(count);
    const started = performance.now();
    const result = await submit(Object.fromEntries(Array.from({ length: count }, (_, i) => [`d${i}`, drawing])));
    expect(performance.now() - started).toBeLessThan(3000);
    expect(result).toEqual({ ok: false, error: TOO_LARGE });
    expect(runPdfJob).not.toHaveBeenCalled();
    expect(track.inflates).toEqual([]);
    expect(mocks.completeRecipientSigning).not.toHaveBeenCalled();
  });

  it('refuses distinct maximal drawings past the pixel budget from their headers, decompressing none', async () => {
    sessionWithDrawings(40);
    const started = performance.now();
    const result = await submit(
      Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`d${i}`, dataUrl(maximalPng(`n${i}`))])),
    );
    expect(performance.now() - started).toBeLessThan(1500);
    expect(result).toEqual({ ok: false, error: TOO_LARGE });
    expect(runPdfJob).not.toHaveBeenCalled();
    expect(track.inflates).toEqual([]);
  });

  it('checks the same drawing on many fields once, in the worker', async () => {
    const drawing = dataUrl(maximalPng());
    sessionWithDrawings(200);
    const started = performance.now();
    const result = await submit(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`d${i}`, drawing])));
    expect(result).toMatchObject({ ok: true });
    expect(performance.now() - started).toBeLessThan(3000);
    // One inflate, inside the job: run per field on this thread it was 200.
    expect(track.inflates).toEqual([true]);
    expect(mocks.completeRecipientSigning).toHaveBeenCalledOnce();
  });

  it('signs with an ordinary signature, initials and drawing, passing on each as a plain RGBA PNG of the same pixels', async () => {
    sessionWithDrawings(1);
    // A plain 8-bit RGBA file is kept as it is; one with other chunks is made again from its pixels.
    const signature = makePng({ width: 600, height: 200 });
    const initials = makePng({ width: 200, height: 200, tag: 'initials' });
    const drawing = makePng({ width: 400, height: 300, tag: 'drawing' });
    const result = await submit(
      { text: 'hello', d0: dataUrl(drawing) },
      { signatureImagePngBase64: dataUrl(signature), initialsImagePngBase64: initials.toString('base64') },
    );
    expect(result).toMatchObject({ ok: true });
    expect(runPdfJob).toHaveBeenCalledTimes(1);
    expect(track.inflates.every((inJob) => inJob)).toBe(true);
    const stored = mocks.completeRecipientSigning.mock.calls[0]![0];
    expect(stored.signatureImagePngBase64).toBe(signature.toString('base64'));
    expect(stored.fieldValues.text).toBe('hello');

    const { readPngScanlines } = await import('@/lib/signing/png-scanlines');
    const { pngToRgba } = await import('@/lib/signing/png-pixels');
    const { readImageValue } = await import('@/lib/signing/stored-image');
    track.inJob = true;
    try {
      const pixels = (file: Buffer) => {
        const read = readPngScanlines(file);
        if (!read.ok) throw new Error(read.detail);
        return { plain: read.plain, rgba: Buffer.from(pngToRgba(read)) };
      };
      for (const [value, original] of [
        [stored.initialsImagePngBase64 as string, initials],
        [stored.fieldValues.d0 as string, drawing],
      ] as const) {
        const read = readImageValue(value);
        if (!read.ok) throw new Error('not an image value');
        expect(read.bytes.equals(original)).toBe(false);
        expect(pixels(read.bytes)).toEqual({ plain: true, rgba: pixels(original).rgba });
      }
      expect(stored.fieldValues.d0).toMatch(/^data:image\/png;base64,/);
    } finally {
      track.inJob = false;
    }
  });

  it("stores a signature, initials and drawing from a high-density screen within their kinds' boxes", async () => {
    sessionWithDrawings(1);
    // What the pads made on a phone at pixel ratio 3 (and what a client that does not scale posts).
    const result = await submit(
      { d0: dataUrl(makePng({ width: 1536, height: 840, tag: 'drawing' })) },
      {
        signatureImagePngBase64: makePng({ width: 1536, height: 540 }).toString('base64'),
        initialsImagePngBase64: makePng({ width: 1536, height: 540, tag: 'initials' }).toString('base64'),
      },
    );
    expect(result).toMatchObject({ ok: true });
    const stored = mocks.completeRecipientSigning.mock.calls[0]![0];
    const { inspectEmbeddableImageHeader } = await import('@/lib/signing/signature-image');
    const { readImageValue } = await import('@/lib/signing/stored-image');
    const size = (value: string) => {
      const read = readImageValue(value);
      if (!read.ok) throw new Error('not an image value');
      const header = inspectEmbeddableImageHeader(read.bytes);
      if (!header.ok) throw new Error(header.detail);
      return [header.width, header.height];
    };
    expect(size(stored.signatureImagePngBase64)).toEqual([728, 256]);
    expect(size(stored.initialsImagePngBase64)).toEqual([512, 180]);
    expect(size(stored.fieldValues.d0)).toEqual([768, 420]);
    // 0.83 + 0.83 + 1.29 megapixels arrived; 0.19 + 0.09 + 0.32 are kept.
  });

  it('a submission without images runs no job', async () => {
    sessionWithDrawings(1);
    expect(await submit({ text: 'hello', d0: '' }, { typedSignature: 'Alice' })).toMatchObject({ ok: true });
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it('words a refused signature, initials or drawing as before, recording nothing', async () => {
    sessionWithDrawings(2);
    const good = dataUrl(makePng({ width: 20, height: 20 }));
    const corrupt = makePng({ width: 20, height: 20, idat: Buffer.from('corrupt') }).toString('base64');
    const unreadableSignature = 'That signature image could not be read. Try drawing or typing your signature again.';
    const unreadable = 'That image could not be read. Try drawing or uploading it again.';
    const cases: Array<[string, Promise<unknown>, string]> = [
      ['a signature that is not an image', submit({}, { signatureImagePngBase64: 'bm90IGFuIGltYWdl' }), unreadableSignature],
      ['a signature that is not base64', submit({}, { signatureImagePngBase64: 'not base64!' }), unreadableSignature],
      ['a JPEG as initials', submit({}, { initialsImagePngBase64: makeJpeg().toString('base64') }), unreadableSignature],
      ['a signature with corrupt image data', submit({}, { signatureImagePngBase64: corrupt }), unreadable],
      [
        'a signature declaring too many pixels',
        submit({}, { signatureImagePngBase64: makePng({ width: 5000, height: 10, idat: Buffer.alloc(1) }).toString('base64') }),
        'That image is too large (limit 4096 pixels per side, 8.4 megapixels). Try drawing or uploading it again.',
      ],
      ['a drawing in another data: format', submit({ d0: 'data:image/gif;base64,AAAA' }), 'Drawing on one field could not be read: unsupported image format.'],
      [
        'a JPEG drawing',
        submit({ d0: good, d1: `data:image/jpeg;base64,${makeJpeg().toString('base64')}` }),
        'Drawing on one field could not be read: That image could not be read, or is not in a supported format.',
      ],
      ['a drawing with corrupt image data', submit({ d0: good, d1: corrupt }), `Drawing on one field could not be read: ${unreadable}`],
    ];
    for (const [what, pending, error] of cases) expect(await pending, what).toEqual({ ok: false, error });
    expect(mocks.completeRecipientSigning).not.toHaveBeenCalled();
  });

  it('answers a worker with no free slot with the busy text, recording nothing', async () => {
    sessionWithDrawings(1);
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('busy'));
    expect(await submit({ d0: dataUrl(makePng({ width: 20, height: 20 })) })).toEqual({
      ok: false,
      error: 'DocuRidge is busy preparing this document. Try again shortly.',
    });
    expect(mocks.completeRecipientSigning).not.toHaveBeenCalled();
  });

  it('a value that only looks like a drawing, on a field that is not one, is not treated as an image', async () => {
    sessionWithDrawings(0);
    expect(await submit({ text: dataUrl(makePng({ width: 20, height: 20 })) })).toMatchObject({ ok: true });
    // One longer than a text field takes is refused unread, as more than the fields can hold.
    expect(await submit({ text: dataUrl(maximalPng()) })).toMatchObject({ ok: false });
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it('stores every image in normal form, whatever form it was posted in: a PNG drawing under a JPEG prefix seals', async () => {
    // Posted this way, a drawing was checked without its prefix, stored with it, and read by
    // the seal (which knew only the PNG prefix) as no image: the envelope could never be sealed.
    sessionWithDrawings(2);
    const png = makePng({ width: 40, height: 30 });
    const b64 = png.toString('base64');
    const result = await submit(
      { d0: `data:image/jpeg;base64,${b64}`, d1: b64.replace(/(.{76})/g, '$1\n') },
      { signatureImagePngBase64: `data:image/jpeg;base64,${b64}`, initialsImagePngBase64: ` ${b64} ` },
    );
    expect(result).toMatchObject({ ok: true });
    const stored = mocks.completeRecipientSigning.mock.calls[0]![0];
    expect(stored.fieldValues).toEqual({ d0: `data:image/png;base64,${b64}`, d1: `data:image/png;base64,${b64}` });
    expect(stored.signatureImagePngBase64).toBe(b64);
    expect(stored.initialsImagePngBase64).toBe(b64);

    // What a seal reads from exactly those stored values is the file that was checked.
    const { sealImageUses, decodeStoredImageForEmbedding } = await import('@/lib/signing/signature-image');
    const { assertSealImagesEmbeddable } = await import('@/lib/signing/png-decode-check');
    const uses = [
      ...sealImageUses(
        [{ signatures: [{ imagePngBase64: stored.signatureImagePngBase64 }, { imagePngBase64: stored.initialsImagePngBase64 }] }],
        Object.values(stored.fieldValues as Record<string, string>).map((value) => ({ type: 'DRAWING', value })),
      ),
    ];
    expect(uses).toHaveLength(4);
    track.inJob = true;
    try {
      await expect(assertSealImagesEmbeddable(uses)).resolves.toBeUndefined();
      for (const use of uses) expect(decodeStoredImageForEmbedding(use.base64, ['png']).bytes.equals(png)).toBe(true);
    } finally {
      track.inJob = false;
    }
  });

  it('a submission repeated with the same images costs one job, however often it is sent', async () => {
    // A submission whose images pass can be refused further on (a missing required field)
    // without using the link up. Each repeat used to cost an image job.
    sessionWithDrawings(1);
    mocks.completeRecipientSigning.mockRejectedValue(new Error('A required field is missing.'));
    const drawing = dataUrl(makePng({ width: 200, height: 80 }));
    for (let i = 0; i < 10; i++) {
      expect(await submit({ d0: drawing }, { signatureImagePngBase64: drawing })).toEqual({ ok: false, error: 'A required field is missing.' });
    }
    expect(runPdfJob).toHaveBeenCalledTimes(1);
  });

  it('counts submissions with images per recipient as well as per address, before any job', async () => {
    sessionWithDrawings(1);
    const drawing = dataUrl(makePng({ width: 200, height: 80 }));
    await submit({ d0: drawing });
    expect(limiter.calls).toEqual(['signing_token ip:203.0.113.9', 'signing_token rcpt:r1']);
    // Past the recipient's limit (from however many addresses): refused with no job.
    forgetImageVerdicts();
    vi.mocked(runPdfJob).mockClear();
    limiter.refuse = 'rcpt:';
    expect(await submit({ d0: drawing })).toEqual({ ok: false, error: 'Too many requests. Try again shortly.' });
    expect(runPdfJob).not.toHaveBeenCalled();
    // A submission without images is not counted twice.
    limiter.refuse = '';
    limiter.calls.length = 0;
    await submit({ text: 'hello' }, { typedSignature: 'Alice' });
    expect(limiter.calls).toEqual(['signing_token ip:203.0.113.9']);
  });

  it("holds one submission's images to fewer pixels than an envelope's", async () => {
    sessionWithDrawings(3);
    // Three images at the 8 MP cap: 24 MP, under the envelope's budget and over a submission's 16.
    const result = await submit(Object.fromEntries([0, 1, 2].map((i) => [`d${i}`, dataUrl(maximalPng(`s${i}`))])));
    expect(result).toEqual({ ok: false, error: TOO_LARGE });
    expect(runPdfJob).not.toHaveBeenCalled();
  });
});
