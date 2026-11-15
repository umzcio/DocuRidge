/**
 * The copy checks as one list (copy-checks.ts): what each kind of refusal
 * is reported as, the order they run in, and that the content of a copy is
 * decoded and lexed once for all the checks that read it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName, PDFRawStream, type PDFRef } from 'pdf-lib';

vi.mock('./content-lexer', async (orig) => {
  const actual = await orig<typeof import('./content-lexer')>();
  return {
    ...actual,
    readContent: vi.fn(actual.readContent),
    contentFacts: vi.fn(actual.contentFacts),
    graphicsStateBalance: vi.fn(actual.graphicsStateBalance),
  };
});

const { contentFacts, graphicsStateBalance, readContent } = await import('./content-lexer');
const { CopyCheckError, CopyCheckResourceError, assertCopyContentDrawsAlike, assertCopyResourcesDrawAlike, checkStoredCopy, isCopyFault } = await import('./copy-checks');
const { PdfDecodeLimitError, withPdfDecodeBudgetUsage } = await import('./decode-limits');
const {
  CopyContent, GraphicsStateError, assertColourOperandsAgree, assertGraphicsStateBalanced, contentStreamsOf,
} = await import('./page-content');
const { PdfjsContentError } = await import('./pdfjs-content-check');
const { ImageDecodeBudgetError, ResourceDrawError } = await import('./resource-check');
const { SourcePolicyError } = await import('./source-policy');
const { assertInlineImagesReadAlike } = await import('./stream-data-check');
const { olderCopy } = await import('./__fixtures__/stored-copy');
const { EVALUATOR_STOP, evaluatorStopPdf } = await import('./__fixtures__/divergence-pdf');
const { boxTextFont, fontPagePdf, helveticaFont } = await import('./__fixtures__/font-programs');
const { scenePdf, tilingOf } = await import('./__fixtures__/graphics-pdf');
const { filled, flate, flateWithEarlyMatch, formPdf, imagePdf } = await import('./__fixtures__/stream-data-pdf');

const SQUARE = '0 g 100 100 200 200 re f';
const latin1 = (text: string) => Buffer.from(text, 'latin1');

/** An older copy of `original` (none of the checks run on it), as stored bytes and as pdf-lib loads them. */
async function copyOf(original: Uint8Array): Promise<{ bytes: Uint8Array; doc: PDFDocument }> {
  const bytes = await olderCopy(original);
  return { bytes, doc: await PDFDocument.load(bytes, { updateMetadata: false }) };
}

/** What the content checks say of an older copy of `original`: undefined, or what they threw. */
async function contentVerdict(original: Uint8Array, options: Parameters<typeof assertCopyContentDrawsAlike>[2] = {}): Promise<unknown> {
  const { bytes, doc } = await copyOf(original);
  return assertCopyContentDrawsAlike(bytes, doc, options).then(() => undefined, (err: unknown) => err);
}

const page = (content: string, resources: (doc: PDFDocument) => Record<string, unknown> = () => ({})) =>
  scenePdf((doc) => ({ content, resources: resources(doc) }));

afterEach(() => {
  delete process.env.PDF_MAX_DECODED_TOTAL_BYTES;
});

describe('what a refused copy is reported as', () => {
  it.each<[string, () => Promise<Uint8Array>, string, unknown]>([
    ['content that restores a state it did not save', () => page(`Q ${SQUARE}`), 'graphics_state', GraphicsStateError],
    ['operands pdf.js pairs with another operator', () => page(`0 g 1 zz g ${SQUARE}`), 'graphics_state', GraphicsStateError],
    ['a colour given fewer operands than its space takes', () => page(`0 0 0 rg /DeviceRGB cs 1 sc ${SQUARE}`), 'draws_differently', ResourceDrawError],
    ['an inline image with less data than it sizes', () => page(`q 200 0 0 200 100 100 cm BI /W 4 /H 4 /CS /G /BPC 8 ID abcd\nEI Q`), 'graphics_state', GraphicsStateError],
    ['a form whose Flate data PDFium cannot decode', () => formPdf(flateWithEarlyMatch(latin1(`${SQUARE} `)), { Filter: 'FlateDecode' }), 'draws_differently', ResourceDrawError],
    ['an image with less data than it sizes', () => imagePdf(flate(filled(32, 0)), {
      Width: 8, Height: 8, BitsPerComponent: 8, ColorSpace: 'DeviceGray', Filter: 'FlateDecode',
    }), 'draws_differently', ResourceDrawError],
    ['content pdf.js stops drawing partway', () => evaluatorStopPdf(`${EVALUATOR_STOP.attacks['a pattern colour naming no pattern']} ${SQUARE}`), 'stops_drawing', PdfjsContentError],
    ['text that clips in a font pdf.js has no outlines for', () => fontPagePdf(
      'q BT 7 Tr /F1 600 Tf 1 0 0 1 20 200 Tm (W) Tj ET 0 g 0 0 600 800 re f Q', (doc) => ({ Font: { F1: helveticaFont(doc) } }),
    ), 'draws_differently', PdfjsContentError],
  ])('%s', async (_name, build, fault, reason) => {
    const err = await contentVerdict(await build());
    expect(err).toBeInstanceOf(CopyCheckError);
    expect((err as InstanceType<typeof CopyCheckError>).fault).toBe(fault);
    expect((err as InstanceType<typeof CopyCheckError>).reason).toBeInstanceOf(reason);
  });

  it('a sound copy passes every check', async () => {
    const sound = await fontPagePdf(`${SQUARE} BT /F1 40 Tf 100 400 Td (Terms) Tj ET`, (doc) => ({ Font: { F1: boxTextFont(doc) } }));
    expect(await contentVerdict(sound)).toBeUndefined();
    await assertCopyResourcesDrawAlike((await copyOf(sound)).doc);
  });

  it('a dictionary pdf.js draws otherwise is a difference in what is drawn', async () => {
    const { doc } = await copyOf(await page('/P0 Do', (d) => ({ Pattern: { P0: tilingOf(d, '', { Matrix: ['x', 0, 0, 1, 0, 0] }) } })));
    const err = await assertCopyResourcesDrawAlike(doc).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CopyCheckError);
    expect((err as InstanceType<typeof CopyCheckError>).fault).toBe('draws_differently');
  });

  it('the image data of one seal past its budget is its own fault, and a limit is no fault of the copy', async () => {
    const image = () => imagePdf(flate(filled(64, 0)), { Width: 8, Height: 8, BitsPerComponent: 8, ColorSpace: 'DeviceGray', Filter: 'FlateDecode' });
    const spent = await contentVerdict(await image(), { imageBudget: { remaining: 16 } });
    expect(spent).toBeInstanceOf(CopyCheckError);
    expect((spent as InstanceType<typeof CopyCheckError>).fault).toBe('image_budget');
    expect((spent as InstanceType<typeof CopyCheckError>).reason).toBeInstanceOf(ImageDecodeBudgetError);

    // Past the decode limit: the limit's own error, which callers report as too complex.
    process.env.PDF_MAX_DECODED_TOTAL_BYTES = '1024';
    const big = await formPdf(flate(latin1(`${SQUARE} `.repeat(200))), { Filter: 'FlateDecode' });
    expect(await contentVerdict(big)).toBeInstanceOf(PdfDecodeLimitError);
  });

  it('optional content that would hide something passes through as the source policy\'s finding', async () => {
    const { doc } = await copyOf(await page(`/OC /m BDC ${SQUARE} EMC`, () => ({
      Properties: { m: { Type: 'OCG', Name: 'Layer', Usage: { View: { ViewState: 'OFF' } } } },
    })));
    await expect(assertCopyResourcesDrawAlike(doc)).rejects.toBeInstanceOf(SourcePolicyError);
  });
});

describe('the order of the checks', () => {
  it('content comes before data, and data before pdf.js', async () => {
    // A surplus `Q`, a form whose data PDFium cannot decode, and text pdf.js stops at.
    const all = await scenePdf((doc) => ({
      content: `Q /X0 Do ${EVALUATOR_STOP.attacks['a pattern colour naming no pattern']} ${SQUARE}`,
      resources: { XObject: { X0: doc.context.register(doc.context.stream(flateWithEarlyMatch(latin1(`${SQUARE} `)), {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Filter: 'FlateDecode',
      } as never)) } },
    }));
    expect((await contentVerdict(all) as InstanceType<typeof CopyCheckError>).fault).toBe('graphics_state');

    const dataAndPdfjs = await scenePdf((doc) => ({
      content: `/X0 Do ${EVALUATOR_STOP.attacks['a pattern colour naming no pattern']} ${SQUARE}`,
      resources: { XObject: { X0: doc.context.register(doc.context.stream(flateWithEarlyMatch(latin1(`${SQUARE} `)), {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Filter: 'FlateDecode',
      } as never)) } },
    }));
    const err = await contentVerdict(dataAndPdfjs) as InstanceType<typeof CopyCheckError>;
    expect(err.fault).toBe('draws_differently');
    expect(err.reason).toBeInstanceOf(ResourceDrawError);
  });
});

describe('one reading of the content for every check that reads it', () => {
  /** A copy whose page runs two forms of `repeats` lines each, the second holding an inline image. */
  async function twoForms(repeats: number): Promise<{ bytes: Uint8Array; doc: PDFDocument; plain: PDFRef; withImage: PDFRef }> {
    const line = '0.5 g 10 10 m 20 20 l 30 10 l h f 1 0 0 rg 0 0 5 5 re f\n';
    const source = await PDFDocument.create();
    const form = (content: string) => source.context.register(source.context.flateStream(content, {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800],
    } as never));
    const first = source.addPage([600, 800]);
    first.node.set(PDFName.of('Contents'), source.context.register(source.context.stream('/F0 Do /F1 Do')));
    first.node.set(PDFName.of('Resources'), source.context.obj({
      XObject: { F0: form(line.repeat(repeats)), F1: form(`${line.repeat(repeats)}q 20 0 0 20 100 100 cm BI /W 2 /H 2 /CS /G /BPC 8 ID abcd\nEI Q\n`) },
    } as never));
    const { bytes, doc } = await copyOf(await source.save({ useObjectStreams: false }));
    const forms = doc.context.enumerateIndirectObjects()
      .filter(([, object]) => object instanceof PDFRawStream && object.dict.lookup(PDFName.of('BBox')) !== undefined)
      .map(([ref, object]) => ({ ref, length: (object as PDFRawStream).contents.length }));
    // The two forms of the upload, apart from the page's own content form: the longest two streams.
    const [withImage, plain] = forms.sort((a, b) => b.length - a.length);
    return { bytes, doc, plain: plain!.ref, withImage: withImage!.ref };
  }

  it('lexes each stream once, for its balance, its colours and its inline images together', async () => {
    const { bytes, doc } = await twoForms(50);
    for (const spy of [readContent, contentFacts, graphicsStateBalance]) vi.mocked(spy).mockClear();

    await assertCopyContentDrawsAlike(bytes, doc);

    // The page, the forms canonicalization wraps its content in and the two forms it runs: each read once.
    expect(readContent).toHaveBeenCalledTimes([...contentStreamsOf(doc)].length);
    expect([...contentStreamsOf(doc)].length).toBeGreaterThanOrEqual(4);
    expect(contentFacts).not.toHaveBeenCalled();
    expect(graphicsStateBalance).not.toHaveBeenCalled();
  });

  it('decodes each stream once, under one budget', async () => {
    const { doc } = await twoForms(2000);
    const alone = await withPdfDecodeBudgetUsage(async () => assertGraphicsStateBalanced(doc));
    const apart = await withPdfDecodeBudgetUsage(async () => {
      assertGraphicsStateBalanced(doc);
      assertColourOperandsAgree(doc);
    });
    const shared = await withPdfDecodeBudgetUsage(async () => {
      const content = new CopyContent(doc);
      assertGraphicsStateBalanced(doc, content);
      assertColourOperandsAgree(doc, content);
      await assertInlineImagesReadAlike(doc, content);
    });
    expect(alone.used).toBeGreaterThan(100_000);
    expect(apart.used).toBe(2 * alone.used);
    expect(shared.used).toBe(alone.used);
  });

  it('keeps the bytes only of content whose inline images are read from it again', async () => {
    const { doc, plain, withImage } = await twoForms(2000);
    const content = new CopyContent(doc);
    await withPdfDecodeBudgetUsage(async () => assertGraphicsStateBalanced(doc, content));
    const stream = (ref: PDFRef) => doc.context.lookup(ref) as Parameters<typeof content.bytesOf>[0];

    const again = await withPdfDecodeBudgetUsage(async () => content.bytesOf(stream(withImage)));
    expect(again.result).toBeInstanceOf(Uint8Array);
    expect(again.used).toBe(0);
    const decoded = await withPdfDecodeBudgetUsage(async () => content.bytesOf(stream(plain)));
    expect(decoded.used).toBeGreaterThan(50_000);
    expect(content.factsOf(stream(plain))?.inlineImages).toEqual([]);
    expect(content.factsOf(stream(withImage))?.inlineImages).toHaveLength(1);
  });

  it('reads content no earlier check read, and says what it found', async () => {
    const doc = await PDFDocument.create();
    const form = (content: string, dict: Record<string, unknown> = {}) => doc.context.stream(content, { Type: 'XObject', Subtype: 'Form', ...dict } as never);
    const content = new CopyContent(doc);
    expect(content.reading(form('0 g')).kind).toBe('read');
    expect(content.reading(form('1 zz g')).kind).toBe('unreadable');
    expect(content.reading(form('0 g', { F: 'AHx' })).kind).toBe('undecodable');
    expect(content.reading(doc.addPage().node).kind).toBe('none');
  });
});

describe('one stored copy, checked in a job of its own (checkStoredCopy)', () => {
  it('passes a sound copy an earlier canonicalizer wrote', async () => {
    const { bytes } = await copyOf(await fontPagePdf(`${SQUARE} BT /F1 40 Tf 100 400 Td (Terms) Tj ET`, (doc) => ({ Font: { F1: boxTextFont(doc) } })));
    expect(await checkStoredCopy(bytes)).toEqual({ ok: true });
  });

  it.each<[string, () => Promise<Uint8Array>, string]>([
    ['content that leaves a clip over the stamps', () => scenePdf(() => ({ content: `0 g 1 zz g ${SQUARE}`, resources: {} })), 'graphics_state'],
    ['stream data the viewers decode differently', () => formPdf(flateWithEarlyMatch(latin1(`${SQUARE} `)), { Filter: 'FlateDecode' }), 'draws_differently'],
    ['a dictionary rule', () => imagePdf(flate(filled(64, 0)), { Width: 8, Height: 8, BitsPerComponent: 3, ColorSpace: 'DeviceGray', Filter: 'FlateDecode' }), 'draws_differently'],
    ['content pdf.js stops drawing', () => evaluatorStopPdf(`${EVALUATOR_STOP.attacks['a pattern colour naming no pattern']} ${SQUARE}`), 'stops_drawing'],
  ])('answers with the kind of fault for %s', async (_name, build, fault) => {
    const { bytes } = await copyOf(await build());
    expect(await checkStoredCopy(bytes)).toEqual({ ok: false, fault });
  });

  it('throws on what is no fault of the copy: a file that does not load, a limit', async () => {
    await expect(checkStoredCopy(latin1('not a pdf'))).rejects.toThrow();
  });

  // A fault is recorded as the copy's and never checked again
  // (canonical-source.ts), so what the host did to the job must not be one.
  describe('a check that the process could not give memory to', () => {
    const sound = async () => (await copyOf(await fontPagePdf(`${SQUARE} BT /F1 40 Tf 100 400 Td (Terms) Tj ET`, (doc) => ({ Font: { F1: boxTextFont(doc) } })))).bytes;
    const failWith = (err: Error) => vi.mocked(readContent).mockImplementationOnce(() => { throw err; });
    const wasm = Object.assign(new Error('memory access out of bounds: out of memory'), { name: 'RuntimeError' });

    it.each<[string, () => Error]>([
      ['an allocation V8 refused', () => new RangeError('Array buffer allocation failed')],
      ['one wrapped by the check that met it', () => new Error('could not decode', { cause: new RangeError('Array buffer allocation failed') })],
      ['a WebAssembly decoder out of memory', () => wasm],
    ])('is thrown, not answered as a fault: %s', async (_name, err) => {
      const bytes = await sound();
      failWith(err());
      const thrown = await checkStoredCopy(bytes).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(CopyCheckResourceError);
      // And as itself where the check runs inside an upload or a seal.
      const doc = await PDFDocument.load(bytes);
      failWith(err());
      await expect(assertCopyContentDrawsAlike(bytes, doc)).rejects.toBeInstanceOf(CopyCheckResourceError);
    });

    // What the file decides, on every run: a length no array can have, a
    // nesting no stack holds. Those stay the copy's fault.
    it.each<[string, () => Error]>([
      ['a length no typed array can have', () => new RangeError('Invalid typed array length: -1')],
      ['a length no array can have', () => new RangeError('Invalid array length')],
      ['a string past the longest there is', () => new RangeError('Invalid string length')],
      ['nesting past the stack', () => new RangeError('Maximum call stack size exceeded')],
      ['an error that only talks about memory', () => new Error('font "out of memory" is not embedded')],
    ])('still answers a fault for %s', async (_name, err) => {
      const bytes = await sound();
      failWith(err());
      expect(await checkStoredCopy(bytes)).toEqual({ ok: false, fault: expect.any(String) });
    });
  });

  it('knows its own faults from any other word', () => {
    for (const fault of ['graphics_state', 'draws_differently', 'stops_drawing', 'image_budget']) expect(isCopyFault(fault)).toBe(true);
    for (const other of ['', 'toString', '__proto__', 3, null, undefined]) expect(isCopyFault(other)).toBe(false);
  });
});
