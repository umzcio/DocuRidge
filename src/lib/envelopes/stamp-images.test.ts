import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deflateSync } from 'node:zlib';
import { makeJpeg, makePng, maximalPng, realJpeg } from '../signing/__fixtures__/images';

/**
 * The stamp images of one Save/Send: bounded from cheap facts first, then
 * decompressed only inside the PDF worker job. Under unit tests the job runs
 * in this process (PDF_WORKER_MODE=inline), so "inside the job" is tracked
 * here: every inflate is recorded with whether a job was running.
 */
const track = vi.hoisted(() => ({ inJob: false, inflates: [] as boolean[] }));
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
vi.mock('../pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('../pdf-worker/runner')>();
  return {
    ...actual,
    runPdfJob: vi.fn(async (...args: Parameters<typeof actual.runPdfJob>) => {
      track.inJob = true;
      try {
        return await actual.runPdfJob(...args);
      } finally {
        track.inJob = false;
      }
    }),
  };
});

const { STAMPS_TOO_LARGE_MESSAGE, STAMP_TOO_LARGE_MESSAGE, STAMP_UNREADABLE_MESSAGE, checkStampImages: checkStampImagesFor } = await import('./stamp-images');
const checkStampImages = (fields: Parameters<typeof checkStampImagesFor>[0]) => checkStampImagesFor(fields, { key: 'user:u1', org: 'org:1' });
const { runPdfJob, PdfWorkerError } = await import('../pdf-worker/runner');
const { IMAGE_VERDICT_TTL_MS, checkImageSet, forgetImageVerdicts } = await import('../signing/image-set');
const { reserveResidentBytes, residentBytesHeld } = await import('../resident-bytes');
const { assertSealImagePixels, checkEmbeddableImage, inspectEmbeddableImageHeader } = await import(
  '../signing/signature-image'
);

const png = (bytes: Buffer) => ({ stampImageBase64: bytes.toString('base64'), stampMimeType: 'image/png' as const });
const jpeg = (bytes: Buffer) => ({ stampImageBase64: bytes.toString('base64'), stampMimeType: 'image/jpeg' as const });
const unreadableAt = (field: number | null) => ({ ok: false, reason: 'unreadable', field, message: STAMP_UNREADABLE_MESSAGE });
const tooLarge = { ok: false, reason: 'too_large', field: null, message: STAMPS_TOO_LARGE_MESSAGE };
const jobImages = () => vi.mocked(runPdfJob).mock.calls.map(([, input]) => (input as { images: Uint8Array[] }).images);

beforeEach(() => {
  forgetImageVerdicts();
  track.inflates.length = 0;
  vi.mocked(runPdfJob).mockClear();
});
afterEach(() => {
  delete process.env.SEAL_MAX_IMAGE_BYTES;
  delete process.env.SEAL_MAX_IMAGE_PIXELS;
  // Whatever the case did, nothing was decompressed outside a worker job.
  expect(track.inflates.filter((inJob) => !inJob)).toEqual([]);
});

describe('checkStampImages', () => {
  it('accepts fields without stamps without a job', async () => {
    expect(await checkStampImages([{}, { stampImageBase64: '' }, {}])).toMatchObject({ ok: true });
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it('accepts ordinary stamps, checking each distinct image once, in one worker job', async () => {
    const seal = makePng({ width: 300, height: 300 });
    const logo = makePng({ width: 120, height: 60, tag: 'logo' });
    const photo = realJpeg();
    // A company seal on every page: forty fields, two distinct PNGs, and a JPEG.
    const fields = [...Array.from({ length: 39 }, () => png(seal)), png(logo), jpeg(photo), {}];

    expect(await checkStampImages(fields)).toMatchObject({ ok: true });
    expect(jobImages()).toHaveLength(1);
    expect(jobImages()[0]!.map((b) => Buffer.from(b))).toEqual([seal, logo, photo]);
    // One strict reading (one inflate) per distinct PNG, inside the job.
    expect(track.inflates).toEqual([true, true]);
  });

  it('a JPEG stamp is decoded in the job and stored as a PNG of its pixels: no JPEG is kept or drawn', async () => {
    const result = await checkStampImages([jpeg(realJpeg()), { ...jpeg(realJpeg()), stampImageBase64: `data:image/jpeg;base64,${realJpeg().toString('base64')}` }]);
    expect(runPdfJob).toHaveBeenCalledTimes(1);
    if (!result.ok) throw new Error('refused');
    for (const stamp of result.stamps) {
      expect(stamp!.stampMimeType).toBe('image/png');
      const stored = Buffer.from(stamp!.stampImageBase64, 'base64');
      expect(stored.subarray(1, 4).toString('latin1')).toBe('PNG');
      expect([stored.readUInt32BE(16), stored.readUInt32BE(20), stored[24], stored[25]]).toEqual([16, 12, 8, 6]);
    }
    // A file with a JPEG's first bytes and a frame header but no picture is refused where it is uploaded.
    expect(await checkStampImages([jpeg(makeJpeg(8, 8))])).toEqual(unreadableAt(0));
    const headless = Buffer.concat([makeJpeg(8, 8).subarray(0, 20), Buffer.from([0xff, 0xd9])]);
    expect(await checkStampImages([jpeg(headless)])).toEqual(unreadableAt(0));
  });

  it('gives the job a time limit from the pixels the headers declare', async () => {
    await checkStampImages([png(makePng({ width: 300, height: 300 }))]);
    // An ordinary image: the lane for short jobs, in the caller's name.
    expect(vi.mocked(runPdfJob).mock.calls[0]![2]).toEqual({ lane: 'images', caller: 'user:u1', party: 'org:1', queueMs: 5000, timeoutMs: 3500 });
    vi.mocked(runPdfJob).mockClear();
    // Past two megapixels declared: the other lane, so seconds of work cannot hold up the short jobs.
    await checkStampImages([png(maximalPng()), png(maximalPng('second'))]);
    expect(vi.mocked(runPdfJob).mock.calls[0]![2]).toEqual({
      lane: 'images-large',
      caller: 'user:u1',
      party: 'org:1',
      queueMs: 20_000,
      timeoutMs: 3000 + 17 * 500,
    });
  }, 20_000);

  it('refuses an image only the seal could not draw: image data cut short, a bad filter, a colour the palette lacks', async () => {
    const { deflateSync: deflate } = await import('node:zlib');
    const whole = deflate(Buffer.alloc((20 * 4 + 1) * 20));
    const badFilter = Buffer.alloc((20 * 4 + 1) * 20);
    badFilter[0] = 9;
    const cases: Array<[string, Buffer]> = [
      // Three bytes of image data: pdf-lib's decoder never returned from this one.
      ['image data of three bytes', makePng({ width: 20, height: 20, idat: whole.subarray(0, 3) })],
      ['image data without its end', makePng({ width: 20, height: 20, idat: whole.subarray(0, whole.length - 5) })],
      ['half the rows', makePng({ width: 20, height: 20, idat: deflate(Buffer.alloc((20 * 4 + 1) * 10)) })],
      ['a filter byte no filter has', makePng({ width: 20, height: 20, idat: deflate(badFilter) })],
      ['colour type 3 with no palette', makePng({ width: 20, height: 20, colorType: 3 })],
    ];
    for (const [what, bytes] of cases) {
      const started = performance.now();
      expect(await checkStampImages([png(bytes)]), what).toEqual(unreadableAt(0));
      expect(performance.now() - started, what).toBeLessThan(2000);
    }
  });

  it('refuses hundreds of maximal stamps by their stored size, decoding none of them', async () => {
    // What one 50 MB request body can carry: about 600 copies of an 87 KB image.
    const one = png(maximalPng());
    const fields = Array.from({ length: 600 }, () => one);
    const started = performance.now();
    expect(await checkStampImages(fields)).toEqual(tooLarge);
    expect(performance.now() - started).toBeLessThan(500);
    expect(runPdfJob).not.toHaveBeenCalled();
    expect(track.inflates).toEqual([]);
  });

  it('refuses distinct maximal stamps past the pixel budget from their headers, decompressing none', async () => {
    // Under the byte budget (200 x 87 KB), far over the 112 MP the seal allows: stopped at the fourteenth header.
    const fields = Array.from({ length: 200 }, (_, i) => png(maximalPng(`n${i}`)));
    const started = performance.now();
    expect(await checkStampImages(fields)).toEqual(tooLarge);
    expect(performance.now() - started).toBeLessThan(500);
    expect(runPdfJob).not.toHaveBeenCalled();
    expect(track.inflates).toEqual([]);
  });

  it('tells images apart by digest: thousands of long same-length strings cost no more than short ones', async () => {
    // V8 does not hash the content of strings over 16,383 characters, so as Map
    // keys these 2,000 all collided and each lookup compared them in full: about
    // three seconds of the event loop for 33 MB that need not even be images.
    const base = 'A'.repeat(16_400 - 8);
    const fields = Array.from({ length: 2000 }, (_, i) => ({
      stampImageBase64: base + String(i).padStart(8, '0'),
      stampMimeType: 'image/png' as const,
    }));
    let longest = 0;
    let last = performance.now();
    const ticking = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 1);
    const started = performance.now();
    const result = await checkStampImages(fields);
    clearInterval(ticking);
    expect(result).toEqual(unreadableAt(0));
    expect(performance.now() - started).toBeLessThan(1000);
    // It gives way while it digests: no single stretch of the event loop comes near the whole.
    expect(longest).toBeLessThan(150);
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it.each([
    ['base64 interleaved with spaces', (b64: string, n: number) => b64.split('').join(' ').padEnd(n, ' ')],
    ['an image followed by white space', (b64: string, n: number) => b64 + ' '.repeat(n - b64.length)],
    ['one long run of base64', (_b64: string, n: number) => 'A'.repeat(n)],
  ])('refuses a 32 MB string (%s) by its length, walking none of it', async (_what, build) => {
    // One string just under SEAL_MAX_IMAGE_BYTES: stripped of white space first, then measured,
    // this held the event loop a quarter of a second and the padded image was accepted.
    const base64 = build(makePng({ width: 30, height: 30 }).toString('base64'), 32 * 1024 * 1024 - 16);
    let longest = 0;
    let last = performance.now();
    const ticking = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    longest = 0;
    const started = performance.now();
    const result = await checkStampImages([{ stampImageBase64: base64, stampMimeType: 'image/png' }]);
    const took = performance.now() - started;
    clearInterval(ticking);
    expect(result).toEqual(unreadableAt(0));
    expect(took).toBeLessThan(50);
    expect(longest).toBeLessThan(50);
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it('still takes an image whose base64 is wrapped in lines, as mail and some tools write it', async () => {
    const wrapped = makePng({ width: 30, height: 30 }).toString('base64').replace(/(.{76})/g, '$1\r\n');
    expect(await checkStampImages([{ stampImageBase64: wrapped, stampMimeType: 'image/png' }])).toMatchObject({ ok: true });
  });

  it('a string that is not an image never passes as a copy of one that is', async () => {
    const good = png(makePng({ width: 10, height: 10 }));
    // The same characters with one outside ASCII: another string, whatever a narrower digest would make of it.
    const lookalike = { ...good, stampImageBase64: `\u0141${good.stampImageBase64.slice(1)}` };
    expect(await checkStampImages([good, lookalike])).toEqual(unreadableAt(1));
  });

  it('holds the set to the budgets sending holds the envelope to', async () => {
    const a = png(makePng({ width: 100, height: 100 }));
    const b = png(makePng({ width: 100, height: 100, tag: 'b' }));
    process.env.SEAL_MAX_IMAGE_PIXELS = '20000';
    expect(await checkStampImages([a, b])).toMatchObject({ ok: true });
    // The same image again is no more pixels; a third distinct one is.
    expect(await checkStampImages([a, b, a, b])).toMatchObject({ ok: true });
    expect(await checkStampImages([a, b, png(makePng({ width: 1, height: 1, tag: 'c' }))])).toEqual(tooLarge);

    // Every copy's stored bytes count, the same image included.
    process.env.SEAL_MAX_IMAGE_BYTES = String(a.stampImageBase64.length * 3);
    expect(await checkStampImages([a, a, a])).toMatchObject({ ok: true });
    expect(await checkStampImages([a, a, a, a])).toEqual(tooLarge);
  });

  it('refuses, naming the first field that carries it, an image that', async () => {
    const good = png(makePng({ width: 10, height: 10 }));
    const cases: Array<[string, { stampImageBase64: string; stampMimeType: 'image/png' | 'image/jpeg' }]> = [
      ['is not base64', { stampImageBase64: 'not base64!', stampMimeType: 'image/png' }],
      ['is neither PNG nor JPEG', png(Buffer.from('GIF89a, in fact'))],
      ['declares more than the per-image limits', png(makePng({ width: 5000, height: 10, idat: Buffer.alloc(1) }))],
      // The chunk after IHDR (33 bytes in: 4 of length, then the type) renamed to an animation chunk.
      ['is animated', png(makePng({ tag: 'x' }).fill('acTL', 37, 41))],
      ['is a JPEG labelled image/png', { ...jpeg(realJpeg()), stampMimeType: 'image/png' }],
      ['is a PNG labelled image/jpeg', { ...good, stampMimeType: 'image/jpeg' }],
      ['has corrupt image data', png(makePng({ width: 10, height: 10, idat: Buffer.from('not deflate data') }))],
      [
        'decompresses past its declared size',
        png(makePng({ width: 10, height: 10, idat: deflateSync(Buffer.alloc(8 * 1024 * 1024)) })),
      ],
    ];
    for (const [what, bad] of cases) {
      expect(await checkStampImages([{}, good, bad, bad]), what).toEqual(unreadableAt(2));
    }
  });

  it('a mislabelled copy of an image another field labels rightly is refused at its own field', async () => {
    const good = png(makePng({ width: 10, height: 10 }));
    expect(await checkStampImages([good, { ...good, stampMimeType: 'image/jpeg' }])).toEqual(unreadableAt(1));
  });

  it('answers busy when the worker has no slot or cannot start, and refuses when the job fails', async () => {
    const fields = [png(makePng({ width: 10, height: 10 }))];
    for (const reason of ['busy', 'unavailable'] as const) {
      vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError(reason));
      expect(await checkStampImages(fields)).toEqual({ ok: false, reason: 'busy' });
    }
    for (const reason of ['timeout', 'out_of_memory', 'crashed'] as const) {
      forgetImageVerdicts();
      vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError(reason));
      // One image was sent, so it is the one at fault.
      expect(await checkStampImages(fields)).toEqual(unreadableAt(0));
    }
    vi.mocked(runPdfJob).mockRejectedValueOnce(new Error('the child said something'));
    expect(await checkStampImages(fields)).toEqual(unreadableAt(0));
    const two = [...fields, png(makePng({ width: 10, height: 10, tag: 'b' }))];
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('crashed'));
    expect(await checkStampImages(two)).toEqual(unreadableAt(null));
  });

  it('remembers a set that ran out of time or memory, so the same Save pressed again costs no job', async () => {
    const slow = png(makePng({ width: 10, height: 10 }));
    const other = png(makePng({ width: 10, height: 10, tag: 'b' }));
    for (const reason of ['timeout', 'out_of_memory'] as const) {
      forgetImageVerdicts();
      vi.mocked(runPdfJob).mockClear();
      vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError(reason));
      expect(await checkStampImages([slow, other])).toEqual(unreadableAt(null));
      // Again, and again: refused from memory. (It was one job at the full time limit each time.)
      for (let i = 0; i < 5; i++) expect(await checkStampImages([slow, other])).toEqual(unreadableAt(null));
      expect(runPdfJob).toHaveBeenCalledTimes(1);
      // It was a verdict on that set, for that caller: the other image alone is still looked at, and is sound,
      // and another caller's same set is looked at too.
      expect((await checkStampImages([other])).ok).toBe(true);
      expect((await checkStampImagesFor([slow, other], { key: 'user:u2', org: 'org:1' })).ok).toBe(true);
      expect(runPdfJob).toHaveBeenCalledTimes(3);
    }
    // A crash, or a worker with no slot, is not a verdict: the next attempt runs.
    for (const reason of ['crashed', 'busy'] as const) {
      forgetImageVerdicts();
      vi.mocked(runPdfJob).mockClear();
      vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError(reason));
      expect((await checkStampImages([slow, other])).ok).toBe(false);
      expect((await checkStampImages([slow, other])).ok).toBe(true);
    }
  });

  it('says which stamp is too large once stored, and that fewer pixels is the way out', async () => {
    const first = makePng({ width: 10, height: 10 });
    const fields = [png(first), png(makePng({ width: 10, height: 10, tag: 'b' }))];
    vi.mocked(runPdfJob).mockResolvedValueOnce({
      results: [{ ok: true, width: 10, height: 10, bytes: new Uint8Array(first) }, { ok: false, tooLarge: true }],
    } as never);
    const refused = await checkStampImages(fields);
    expect(refused).toEqual({ ok: false, reason: 'too_large', field: 1, message: STAMP_TOO_LARGE_MESSAGE });
    expect(STAMP_TOO_LARGE_MESSAGE).toMatch(/smaller pixel dimensions/);
    // Over the envelope's budget for all copies together, the message names both ways out.
    expect(STAMPS_TOO_LARGE_MESSAGE).toMatch(/smaller pixel dimensions, or put it on fewer fields/);
  });

  it('takes nothing the worker says on trust', async () => {
    const first = makePng({ width: 10, height: 10 });
    const second = makePng({ width: 10, height: 10, tag: 'b' });
    const fields = [png(first), png(second)];
    const good = (bytes: Buffer, over: object = {}) => ({ ok: true, width: 10, height: 10, format: 'png', bytes: new Uint8Array(bytes), ...over });
    const answers: unknown[] = [
      null,
      'ok',
      {},
      { results: 'ok' },
      { results: [good(first)] },
      { results: [good(first), good(first), good(first)] },
      { results: [good(first), null] },
      { results: [good(first), { ...good(first), ok: 'true' }] },
      // An image to store that is missing, not bytes, empty, not an image, another size, or over the size limit.
      { results: [good(first), { ok: true }] },
      { results: [good(first), good(first, { bytes: 'iVBOR' })] },
      { results: [good(first), good(Buffer.alloc(0))] },
      { results: [good(first), good(Buffer.from('not an image at all'))] },
      { results: [good(first), good(makePng({ width: 11, height: 10 }))] },
      { results: [good(first), good(Buffer.concat([first, Buffer.alloc(3 * 1024 * 1024)]))] },
    ];
    for (const answer of answers) {
      forgetImageVerdicts();
      vi.mocked(runPdfJob).mockResolvedValueOnce(answer as never);
      expect((await checkStampImages(fields)).ok, JSON.stringify(answer).slice(0, 80)).toBe(false);
    }
    forgetImageVerdicts();
    vi.mocked(runPdfJob).mockResolvedValueOnce({ results: [good(first), { ok: false }] } as never);
    expect(await checkStampImages(fields)).toEqual(unreadableAt(1));
    forgetImageVerdicts();
    vi.mocked(runPdfJob).mockResolvedValueOnce({ results: [good(first), { ok: false, tooLarge: true }] } as never);
    expect(await checkStampImages(fields)).toEqual({ ok: false, reason: 'too_large', field: 1, message: STAMP_TOO_LARGE_MESSAGE });
    // What is stored is what the worker handed back, not what arrived.
    forgetImageVerdicts();
    vi.mocked(runPdfJob).mockResolvedValueOnce({ results: [good(second), good(first)] } as never);
    expect(await checkStampImages(fields)).toEqual({
      ok: true,
      stamps: [
        { stampImageBase64: second.toString('base64'), stampMimeType: 'image/png' },
        { stampImageBase64: first.toString('base64'), stampMimeType: 'image/png' },
      ],
    });
  });

  it('stores a stamp as a plain RGBA PNG of the pixels that were checked', async () => {
    const { readPngScanlines } = await import('../signing/png-scanlines');
    const { pngToRgba } = await import('../signing/png-pixels');
    const { encodePng } = await import('../signing/__fixtures__/png-matrix');
    // A grey image whose transparent key is 0, interlaced: pdf-lib draws the file itself with
    // those pixels black, where a browser shows them clear.
    const original = encodePng({
      width: 13, height: 11, bitDepth: 8, colorType: 0, interlace: 1, trns: Buffer.from([0, 0]), force: [[0, [0]], [1, [255]]],
    });
    const result = await checkStampImages([png(original)]);
    if (!result.ok) throw new Error('refused');
    const stored = Buffer.from(result.stamps[0]!.stampImageBase64, 'base64');
    track.inJob = true;
    try {
      const a = readPngScanlines(original);
      const b = readPngScanlines(stored);
      if (!a.ok || !b.ok) throw new Error('unreadable');
      expect(b).toMatchObject({ plain: true, colorType: 6, bitDepth: 8, interlaced: false });
      expect(Buffer.from(pngToRgba(b)).equals(Buffer.from(pngToRgba(a)))).toBe(true);
      expect([...pngToRgba(b).subarray(0, 8)]).toEqual([0, 0, 0, 0, 255, 255, 255, 255]);
    } finally {
      track.inJob = false;
    }
  });
});

describe('the cost of a set of images', () => {
  const small = () => png(makePng({ width: 300, height: 300 }));

  describe('images kept within a box', () => {
    const header = (base64: string) => inspectEmbeddableImageHeader(Buffer.from(base64, 'base64'));
    // What a phone at pixel ratio 3 posted for a signature, and for a drawing.
    const phoneSignature = makePng({ width: 1536, height: 540 }).toString('base64');
    const phoneDrawing = makePng({ width: 1536, height: 840, tag: 'drawing' }).toString('base64');
    const signature = { width: 768, height: 256 };
    const drawing = { width: 768, height: 432 };

    it('stores each scaled down to fit its box, and tells the worker the box', async () => {
      const checked = await checkImageSet([phoneSignature, phoneDrawing], ['png'], { key: 'sign:r1', org: 'org:1' }, { fit: [signature, drawing] });
      if (!checked.ok) throw new Error(checked.reason);
      expect(header(checked.stored[0]!)).toMatchObject({ ok: true, width: 728, height: 256 });
      expect(header(checked.stored[1]!)).toMatchObject({ ok: true, width: 768, height: 420 });
      expect((vi.mocked(runPdfJob).mock.calls[0]![1] as { fit: unknown }).fit).toEqual([signature, drawing]);
      // One that fits is stored at its own size, and without a box nothing is scaled.
      const fits = await checkImageSet([makePng({ width: 600, height: 200 }).toString('base64')], ['png'], { key: 'sign:r1', org: 'org:1' }, { fit: [signature] });
      expect(fits.ok && header(fits.stored[0]!)).toMatchObject({ width: 600, height: 200 });
      const unboxed = await checkImageSet([phoneSignature], ['png'], { key: 'sign:r2', org: 'org:1' });
      expect(unboxed.ok && header(unboxed.stored[0]!)).toMatchObject({ width: 1536, height: 540 });
    });

    it('the same image under two boxes is two images to store, each remembered for its box', async () => {
      const checked = await checkImageSet([phoneSignature, phoneSignature, phoneSignature], ['png'], { key: 'sign:r1', org: 'org:1' }, {
        fit: [signature, drawing, signature],
      });
      if (!checked.ok) throw new Error(checked.reason);
      expect(jobImages()[0]).toHaveLength(2);
      expect(header(checked.stored[0]!)).toMatchObject({ width: 728, height: 256 });
      expect(header(checked.stored[1]!)).toMatchObject({ width: 768, height: 270 });
      expect(checked.stored[2]).toBe(checked.stored[0]);
      // Again: no job, and each use gets the form for its box.
      const again = await checkImageSet([phoneSignature, phoneSignature], ['png'], { key: 'sign:r1', org: 'org:1' }, { fit: [drawing, signature] });
      expect(runPdfJob).toHaveBeenCalledTimes(1);
      expect(again.ok && [again.stored[0], again.stored[1]]).toEqual([checked.stored[1], checked.stored[0]]);
    });

    it("counts the envelope's budget in the pixels that are kept, and a submission's in those that arrive", async () => {
      // 0.83 megapixels as posted, 0.19 as kept.
      process.env.SEAL_MAX_IMAGE_PIXELS = '250000';
      expect((await checkImageSet([phoneSignature], ['png'], { key: 'sign:r1', org: 'org:1' }, { fit: [signature] })).ok).toBe(true);
      forgetImageVerdicts();
      expect(await checkImageSet([phoneSignature], ['png'], { key: 'sign:r1', org: 'org:1' })).toEqual({ ok: false, reason: 'too_large', over: 'set', index: null });
      // What arrives is still what inspecting costs: the caller's own bound is on that.
      expect(await checkImageSet([phoneSignature], ['png'], { key: 'sign:r1', org: 'org:1' }, { fit: [signature], maxPixels: 800_000 })).toEqual({
        ok: false, reason: 'too_large', over: 'set', index: null,
      });
    });

    it('takes nothing on trust from a worker that did not scale as told', async () => {
      const full = makePng({ width: 1536, height: 540 });
      vi.mocked(runPdfJob).mockResolvedValueOnce({ results: [{ ok: true, width: 1536, height: 540, bytes: new Uint8Array(full) }] } as never);
      expect(await checkImageSet([phoneSignature], ['png'], { key: 'sign:r1', org: 'org:1' }, { fit: [signature] })).toMatchObject({ ok: false, reason: 'unreadable', index: 0 });
    });
  });

  it('the same images from the same caller again cost no job; another caller has its own', async () => {
    const fields = [small(), png(makePng({ width: 120, height: 60, tag: 'logo' }))];
    const first = await checkStampImagesFor(fields, { key: 'user:u1', org: 'org:1' });
    expect(first).toMatchObject({ ok: true });
    expect(runPdfJob).toHaveBeenCalledTimes(1);
    // Posted again (a Save refused for something else and sent again, or sent again on purpose).
    for (let i = 0; i < 5; i++) expect(await checkStampImagesFor(fields, { key: 'user:u1', org: 'org:1' })).toEqual(first);
    expect(runPdfJob).toHaveBeenCalledTimes(1);
    // One new image among them: only it goes to the worker.
    await checkStampImagesFor([...fields, png(makePng({ width: 50, height: 50, tag: 'new' }))], { key: 'user:u1', org: 'org:1' });
    expect(jobImages()[1]).toHaveLength(1);
    // Nothing one caller's images were found to be is taken on trust for another's.
    await checkStampImagesFor(fields, { key: 'user:u2', org: 'org:1' });
    expect(runPdfJob).toHaveBeenCalledTimes(3);
    expect(jobImages()[2]).toHaveLength(2);
  });

  it('a refusal is remembered too, and a verdict is forgotten after a while', async () => {
    const bad = png(makePng({ width: 20, height: 20, idat: Buffer.from('corrupt') }));
    expect(await checkStampImages([bad])).toEqual(unreadableAt(0));
    expect(await checkStampImages([bad])).toEqual(unreadableAt(0));
    expect(runPdfJob).toHaveBeenCalledTimes(1);
    // A worker that was busy, or failed, decided nothing: nothing is remembered.
    const other = png(makePng({ width: 21, height: 20 }));
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('busy'));
    expect(await checkStampImages([other])).toEqual({ ok: false, reason: 'busy' });
    expect(await checkStampImages([other])).toMatchObject({ ok: true });
    expect(runPdfJob).toHaveBeenCalledTimes(3);

    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      // (The faked clock starts from zero, the real one it replaces did not.)
      vi.advanceTimersByTime(performance.now() + 100 * IMAGE_VERDICT_TTL_MS);
      expect(await checkStampImages([other])).toMatchObject({ ok: true });
      expect(runPdfJob).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a set that is large in bytes, not only in pixels, goes to the lane for large sets', async () => {
    // Twenty small images padded to 300 KB each: few pixels, 6 MB of files.
    const padded = Array.from({ length: 20 }, (_, i) => {
      const file = makePng({ width: 10, height: 10 });
      const text = Buffer.concat([Buffer.from(`pad${i}\0`), Buffer.alloc(220_000, 0x41)]);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(text.length, 0);
      head.write('tEXt', 4, 'latin1');
      return png(Buffer.concat([file.subarray(0, 33), head, text, Buffer.alloc(4), file.subarray(33)]));
    });
    expect(await checkStampImages(padded)).toMatchObject({ ok: true });
    expect(vi.mocked(runPdfJob).mock.calls[0]![2]).toMatchObject({ lane: 'images-large' });
  });

  it('a large set holds its bytes against the resident-bytes budget while its job runs, and a small one holds nothing', async () => {
    const before = residentBytesHeld();
    let during = -1;
    const real = vi.mocked(runPdfJob).getMockImplementation()!;
    vi.mocked(runPdfJob).mockImplementationOnce(async (...args) => {
      during = residentBytesHeld() - before;
      return real(...args);
    });
    expect(await checkStampImages([png(maximalPng())])).toMatchObject({ ok: true });
    // The file sent, and room for the image to store that comes back.
    expect(during).toBeGreaterThanOrEqual(maximalPng().length + 2 * 1024 * 1024);
    expect(residentBytesHeld()).toBe(before);

    vi.mocked(runPdfJob).mockImplementationOnce(async (...args) => {
      during = residentBytesHeld() - before;
      return real(...args);
    });
    expect(await checkStampImages([small()])).toMatchObject({ ok: true });
    expect(during).toBe(0);
  }, 20_000);

  it('answers busy for a large set when the budget has no room for it, running no job', async () => {
    process.env.PDF_RESIDENT_BYTES = String(8 * 1024 * 1024);
    const hold = await reserveResidentBytes(8 * 1024 * 1024, 100);
    const { IMAGE_SET_LARGE_QUEUE_MS } = await import('../signing/image-set');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = checkStampImages([png(maximalPng('held'))]);
      await vi.advanceTimersByTimeAsync(IMAGE_SET_LARGE_QUEUE_MS + 1);
      expect(await pending).toEqual({ ok: false, reason: 'busy' });
      expect(runPdfJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      hold.release();
      delete process.env.PDF_RESIDENT_BYTES;
    }
  });

  it('SECURITY: refuses, from the headers, a stamp set whose job could hold the large-images lane past the wait of those behind it', async () => {
    // Three images at the per-image cap: 25 MP, a 16-second job before; the cap is 24 MP (a 15-second one).
    const three = [png(maximalPng('a')), png(maximalPng('b')), png(maximalPng('c'))];
    expect(await checkStampImages(three)).toEqual(tooLarge);
    expect(runPdfJob).not.toHaveBeenCalled();
    // Two are within it, in the lane for large sets, with a time limit under that lane's wait.
    expect(await checkStampImages(three.slice(0, 2))).toMatchObject({ ok: true });
    const { IMAGE_SET_LARGE_QUEUE_MS } = await import('../signing/image-set');
    expect(vi.mocked(runPdfJob).mock.calls[0]![2]).toMatchObject({ lane: 'images-large' });
    expect(vi.mocked(runPdfJob).mock.calls[0]![2]!.timeoutMs).toBeLessThan(IMAGE_SET_LARGE_QUEUE_MS);
  }, 30_000);

  it('a caller may hold a set to fewer pixels than the envelope budget (a signing submission does)', async () => {
    const two = [maximalPng('a'), maximalPng('b')].map((b) => b.toString('base64'));
    expect(await checkImageSet(two, ['png'], { key: 'sign:r1', org: 'org:1' }, { maxPixels: 16_000_000 })).toEqual({ ok: false, reason: 'too_large', over: 'set', index: null });
    expect(runPdfJob).not.toHaveBeenCalled();
    expect(await checkImageSet(two, ['png'], { key: 'sign:r1', org: 'org:1' })).toMatchObject({ ok: true });
  }, 20_000);
});

describe('reading an image without decompressing it', () => {
  it('inspectEmbeddableImageHeader reports what the full inspection reports for sound images', () => {
    expect(inspectEmbeddableImageHeader(makePng({ width: 30, height: 20 }))).toEqual({
      ok: true,
      format: 'png',
      width: 30,
      height: 20,
    });
    expect(inspectEmbeddableImageHeader(makeJpeg(640, 480))).toEqual({ ok: true, format: 'jpeg', width: 640, height: 480 });
    expect(inspectEmbeddableImageHeader(maximalPng())).toMatchObject({ ok: true, width: 4096, height: 2048 });
    expect(inspectEmbeddableImageHeader(makePng({ width: 4097, height: 1 }))).toMatchObject({
      ok: false,
      reason: 'dimensions_too_large',
    });
    expect(inspectEmbeddableImageHeader(Buffer.from('plain text'))).toMatchObject({ ok: false, reason: 'format_not_allowed' });
    expect(track.inflates).toEqual([]);
  });

  it('the seal pixel budget is counted from headers, so sending an envelope decompresses nothing', () => {
    // Thirteen images at the 8 MP cap are under the default budget of 112 MP; a fourteenth is over.
    const images = Array.from({ length: 13 }, (_, i) => maximalPng(`n${i}`).toString('base64'));
    expect(() => assertSealImagePixels(images)).not.toThrow();
    expect(() => assertSealImagePixels([...images, maximalPng('one more').toString('base64')])).toThrow(/pixels/);
    expect(track.inflates).toEqual([]);
  });

  it('the full check still decompresses (it is what the worker job and the signing page run)', () => {
    track.inJob = true;
    try {
      expect(checkEmbeddableImage(makePng({ width: 10, height: 10 }).toString('base64'), ['png'])).toEqual({
        ok: true,
        byteLength: expect.any(Number),
        format: 'png',
      });
    } finally {
      track.inJob = false;
    }
    expect(track.inflates).toEqual([true]);
  });
});
