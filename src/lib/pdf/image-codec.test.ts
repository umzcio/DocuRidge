import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { canonicalizeUploadedPdf } from './canonicalize';
import {
  ccittFault, dctFault, faxDataReadsAsCoded, jbig2Fault, jpegFacts, jpxFacts, jpxFault, type CodecImage, type CodecParam, type JpxImage,
} from './image-codec';
import { SealedContentStructureError } from './page-tree';
import { olderCopy, sealOne } from './__fixtures__/stored-copy';
import {
  FAX_G3, FAX_G4, J2K_RGB, JP2_GRAY, JP2_GRAY_ALPHA, JP2_RGB, JP2_RGBA, JPEG_CMYK, JPEG_GRAY, JPEG_RGB, codecImagePdf, codecInlinePdf,
} from './__fixtures__/codec-data';

/** The segments of a JPEG up to its first scan, then the rest as one. */
function segments(jpeg: Uint8Array): Uint8Array[] {
  const out = [jpeg.subarray(0, 2)];
  let i = 2;
  while (jpeg[i + 1] !== 0xda) {
    const length = (jpeg[i + 2]! << 8) | jpeg[i + 3]!;
    out.push(jpeg.subarray(i, i + 2 + length));
    i += 2 + length;
  }
  out.push(jpeg.subarray(i));
  return out;
}
const join = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const marker = (segment: Uint8Array) => segment[1]!;
/** `jpeg` without its segments of `drop`, and with `edit` applied to each one left. */
const rewrite = (jpeg: Uint8Array, drop: number[], edit: (segment: Uint8Array) => Uint8Array = (s) => s) =>
  join(segments(jpeg).filter((s) => !drop.includes(marker(s))).map((s) => edit(Uint8Array.from(s))));
/** The frame's and the scan's component names set to R, G and B. */
const namedRgb = (segment: Uint8Array) => {
  if (marker(segment) === 0xc0) [0x52, 0x47, 0x42].forEach((id, k) => { segment[10 + 3 * k] = id; });
  if (marker(segment) === 0xda) [0x52, 0x47, 0x42].forEach((id, k) => { segment[5 + 2 * k] = id; });
  return segment;
};
const adobe = (transform: number) => Uint8Array.from([0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, transform]);
/** `jpeg` with `extra` put in before its first scan. */
const withSegment = (jpeg: Uint8Array, extra: Uint8Array) => {
  const parts = segments(jpeg);
  return join([...parts.slice(0, -1), extra, parts[parts.length - 1]!]);
};

const gray: CodecImage = { width: 16, height: 16, mask: false, bits: 8, components: 1 };
const rgb: CodecImage = { ...gray, components: 3 };
const cmyk: CodecImage = { ...gray, components: 4 };

describe('jpegFacts', () => {
  it('reads the frame, the Adobe marker and the JFIF marker', () => {
    expect(jpegFacts(JPEG_RGB)).toEqual({ precision: 8, width: 16, height: 16, ids: [1, 2, 3], jfif: true });
    expect(jpegFacts(JPEG_CMYK)).toMatchObject({ ids: [expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)], adobe: 0 });
    expect(jpegFacts(JPEG_GRAY)).toMatchObject({ ids: [1] });
  });

  it.each([
    ['bytes before the start-of-image marker', join([Uint8Array.from([0x78, 0x78]), JPEG_RGB])],
    ['an arithmetic-coded frame, which only libjpeg decodes', rewrite(JPEG_RGB, [], (s) => { if (marker(s) === 0xc0) s[1] = 0xc9; return s; })],
    ['two Adobe markers', withSegment(withSegment(JPEG_RGB, adobe(0)), adobe(1))],
    ['an Adobe marker after the first scan, which pdf.js alone goes by', join([JPEG_RGB.subarray(0, JPEG_RGB.length - 2), adobe(0), Uint8Array.from([0xff, 0xd9])])],
    ['a second frame header', withSegment(JPEG_RGB, segments(JPEG_RGB).find((s) => marker(s) === 0xc0)!)],
    ['a segment that runs past the end', JPEG_RGB.subarray(0, 30)],
    ['no frame at all', rewrite(JPEG_RGB, [0xc0])],
  ])('gives nothing for %s', (_name, data) => {
    expect(jpegFacts(data)).toBeUndefined();
  });
});

describe('dctFault', () => {
  it.each<[string, CodecImage, CodecParam | undefined, Uint8Array]>([
    ['a gray JPEG in a one-component space', gray, undefined, JPEG_GRAY],
    ['an RGB JPEG in a three-component space', rgb, undefined, JPEG_RGB],
    ['a CMYK JPEG with an Adobe marker in a four-component space', cmyk, undefined, JPEG_CMYK],
    ['/ColorTransform 0 on a JFIF file', rgb, 0, JPEG_RGB],
    ['/ColorTransform 1 beside an Adobe marker, which both go by', cmyk, 1, JPEG_CMYK],
    ['/ColorTransform 0 on four components with no Adobe marker', cmyk, 0, rewrite(JPEG_CMYK, [0xee])],
    ['components named R, G and B with no JFIF marker', rgb, undefined, rewrite(JPEG_RGB, [0xe0], namedRgb)],
    ['components named R, G and B under a JFIF marker with /ColorTransform 0', rgb, 0, rewrite(JPEG_RGB, [], namedRgb)],
  ])('takes %s', (_name, image, transform, data) => {
    expect(dctFault(image, transform, data)).toBeUndefined();
  });

  it.each<[string, CodecImage, CodecParam | undefined, Uint8Array]>([
    // pdf.js draws by the JPEG's components, PDFium by the colour space's, or nothing.
    ['an RGB JPEG under /DeviceCMYK', cmyk, undefined, JPEG_RGB],
    ['a gray JPEG under /DeviceCMYK', cmyk, undefined, JPEG_GRAY],
    ['a CMYK JPEG under /DeviceGray', gray, undefined, JPEG_CMYK],
    ['an RGB JPEG under /DeviceGray', gray, undefined, JPEG_RGB],
    ['a gray JPEG under /DeviceRGB', rgb, undefined, JPEG_GRAY],
    ['a colour space whose components cannot be told', { ...rgb, components: undefined }, undefined, JPEG_RGB],
    // pdf.js unpacks the decoded samples at the dictionary's size.
    ['/BitsPerComponent 1', { ...gray, bits: 1 }, undefined, JPEG_GRAY],
    ['/BitsPerComponent 4', { ...rgb, bits: 4 }, undefined, JPEG_RGB],
    ['/BitsPerComponent 16', { ...gray, bits: 16 }, undefined, JPEG_GRAY],
    ['an image mask', { ...gray, mask: true, bits: 1 }, undefined, JPEG_GRAY],
    // pdf.js scales the JPEG into the box, PDFium draws the rows the dictionary sizes.
    ['a /Height below the JPEG\'s', { ...rgb, height: 8 }, undefined, JPEG_RGB],
    ['a /Height above the JPEG\'s', { ...rgb, height: 32 }, undefined, JPEG_RGB],
    ['a /Width that is not the JPEG\'s', { ...rgb, width: 8 }, undefined, JPEG_RGB],
    // /ColorTransform as pdf.js reads it and as PDFium does.
    ['/ColorTransform 1 on four components with no Adobe marker', cmyk, 1, rewrite(JPEG_CMYK, [0xee])],
    ['/ColorTransform 0.5', rgb, 0.5, JPEG_RGB],
    ['/ColorTransform as a boolean', rgb, false, JPEG_RGB],
    ['/ColorTransform as a name', rgb, null, JPEG_RGB],
    ['/ColorTransform 2', rgb, 2, JPEG_RGB],
    // libjpeg takes a JFIF file for YCbCr whatever its components are called.
    ['components named R, G and B under a JFIF marker', rgb, undefined, rewrite(JPEG_RGB, [], namedRgb)],
    ['the same with /ColorTransform 1', rgb, 1, rewrite(JPEG_RGB, [], namedRgb)],
    ['a JPEG whose markers cannot be followed', rgb, undefined, JPEG_RGB.subarray(0, 40)],
  ])('refuses %s', (_name, image, transform, data) => {
    expect(dctFault(image, transform, data)).toEqual(expect.any(String));
  });
});

/** Bytes from a string of bits, padded with zeros to a whole byte. */
const bits = (text: string) => {
  const clean = text.replace(/\s/g, '');
  return Uint8Array.from({ length: Math.ceil(clean.length / 8) }, (_unused, i) => parseInt(clean.slice(8 * i, 8 * i + 8).padEnd(8, '0'), 2));
};
const EOL = '000000000001';
/** T.4 codes: a white run of 8, a white run of 0, black runs of 3 and 8, a white run of 5. */
const [W8, W0, B3, B8, W5] = ['10011', '00110101', '10', '000101', '1100'];

describe('faxDataReadsAsCoded', () => {
  it('reads Group 4 and Group 3 data as what each is, and as nothing else', () => {
    expect(faxDataReadsAsCoded(FAX_G4, -1, 16, 16, false)).toBe(true);
    expect(faxDataReadsAsCoded(FAX_G3, 0, 16, 16, false)).toBe(true);
    // Two-dimensional data read as one-dimensional, and the reverse: noise, and a different noise in each viewer.
    expect(faxDataReadsAsCoded(FAX_G4, 0, 16, 16, false)).toBe(false);
    expect(faxDataReadsAsCoded(FAX_G3, -1, 16, 16, false)).toBe(false);
  });

  it('holds every row to the width, and the data to every row', () => {
    expect(faxDataReadsAsCoded(FAX_G4, -1, 17, 16, false)).toBe(false);
    expect(faxDataReadsAsCoded(FAX_G4, -1, 8, 16, false)).toBe(false);
    expect(faxDataReadsAsCoded(FAX_G4, -1, 16, 17, false)).toBe(false);
    expect(faxDataReadsAsCoded(FAX_G3, 0, 16, 17, false)).toBe(false);
    expect(faxDataReadsAsCoded(FAX_G3, 0, 1728, 16, false)).toBe(false);
  });

  it('reads one-dimensional rows with and without end-of-line codes', () => {
    expect(faxDataReadsAsCoded(bits(W8 + W8), 0, 8, 2, false)).toBe(true);
    expect(faxDataReadsAsCoded(bits(EOL + W8 + EOL + W8), 0, 8, 2, false)).toBe(true);
    // A row that starts black opens with an empty white run.
    expect(faxDataReadsAsCoded(bits(W0 + B3 + W5), 0, 8, 1, false)).toBe(true);
    expect(faxDataReadsAsCoded(bits(W0 + B8), 0, 8, 1, false)).toBe(true);
    // A run past the row's end, an empty run inside a row, a row cut short.
    expect(faxDataReadsAsCoded(bits(W8 + B3), 0, 10, 1, false)).toBe(false);
    expect(faxDataReadsAsCoded(bits(W5 + '0000110111' + W5), 0, 10, 1, false)).toBe(false);
    expect(faxDataReadsAsCoded(bits(W8).subarray(0, 0), 0, 8, 1, false)).toBe(false);
  });

  it('reads byte-aligned rows only as byte-aligned', () => {
    const rows = join([bits(W8), bits(W8)]);
    expect(faxDataReadsAsCoded(rows, 0, 8, 2, true)).toBe(true);
    expect(faxDataReadsAsCoded(rows, 0, 8, 2, false)).toBe(false);
    expect(faxDataReadsAsCoded(bits(W8 + W8), 0, 8, 2, true)).toBe(false);
  });

  it('reads two-dimensional rows against the row above', () => {
    // Row 1 horizontal (white 0, black 3), then white to the end by a
    // vertical code at the end of the row above; row 2 the same picture:
    // three vertical codes of offset 0.
    const first = `001${W0}${B3}1`;
    expect(faxDataReadsAsCoded(bits(`${first}111`), -1, 8, 2, false)).toBe(true);
    // Mixed coding: every row after an end-of-line code and its tag bit.
    expect(faxDataReadsAsCoded(bits(`${EOL}1${W0}${B3}${W5}${EOL}0111`), 1, 8, 2, false)).toBe(true);
    expect(faxDataReadsAsCoded(bits(`${W0}${B3}${W5}111`), 1, 8, 2, false)).toBe(false);
    // A pass code with nothing on the row above to pass, an extension code, a change that does not move right.
    expect(faxDataReadsAsCoded(bits('0001 1'), -1, 8, 1, false)).toBe(false);
    expect(faxDataReadsAsCoded(bits('0000001111'), -1, 8, 1, false)).toBe(false);
    expect(faxDataReadsAsCoded(bits(`${first}010 010`), -1, 8, 2, false)).toBe(false);
  });
});

describe('ccittFault', () => {
  const image: CodecImage = { width: 16, height: 16, mask: false, bits: 1, components: 1 };
  const g4 = (extra: Record<string, CodecParam> = {}) => new Map<string, CodecParam>(Object.entries({ K: -1, Columns: 16, ...extra }));
  it.each<[string, Map<string, CodecParam>, Uint8Array, CodecImage]>([
    ['Group 4 data', g4(), FAX_G4, image],
    ['with /Rows, /BlackIs1 and /EndOfBlock', g4({ Rows: 16, BlackIs1: true, EndOfBlock: false, EncodedByteAlign: false }), FAX_G4, image],
    ['an image mask', g4(), FAX_G4, { ...image, mask: true }],
    ['Group 3 data with no /K', new Map([['Columns', 16]]), FAX_G3, image],
  ])('takes %s', (_name, params, data, described) => {
    expect(ccittFault(described, params, data)).toBeUndefined();
  });

  it.each<[string, Map<string, CodecParam>, Uint8Array, CodecImage]>([
    // pdf.js takes anything truthy, PDFium an integer.
    ['/BlackIs1 0.5', g4({ BlackIs1: 0.5 }), FAX_G4, image],
    ['/BlackIs1 1', g4({ BlackIs1: 1 }), FAX_G4, image],
    ['/BlackIs1 as a name, an array or a string', g4({ BlackIs1: null }), FAX_G4, image],
    ['/EncodedByteAlign 0.5', g4({ EncodedByteAlign: 0.5 }), FAX_G4, image],
    ['/EndOfLine as a number', g4({ EndOfLine: 1 }), FAX_G4, image],
    ['/K -0.5', g4({ K: -0.5 }), FAX_G4, image],
    ['/K 0.5 on Group 3 data', new Map<string, CodecParam>([['K', 0.5], ['Columns', 16]]), FAX_G3, image],
    ['/K as a boolean', g4({ K: true }), FAX_G4, image],
    // pdf.js cuts the decoder's rows as one run of bytes, PDFium takes each row's first bits.
    ['no /Columns, so 1728', new Map<string, CodecParam>([['K', -1]]), FAX_G4, image],
    ['/Columns wider than the image', g4({ Columns: 24 }), FAX_G4, image],
    ['/Columns 16.5', g4({ Columns: 16.5 }), FAX_G4, image],
    ['/Rows that is not the /Height', g4({ Rows: 8 }), FAX_G4, image],
    // Data that is not what the parameters say.
    ['Group 4 data with no parameters but /Columns (so /K 0)', new Map([['Columns', 16]]), FAX_G4, image],
    ['Group 3 data under /K -1', g4(), FAX_G3, image],
    ['eight bits a sample', g4(), FAX_G4, { ...image, bits: 8 }],
    ['three components', g4(), FAX_G4, { ...image, components: 3 }],
  ])('refuses %s', (_name, params, data, described) => {
    expect(ccittFault(described, params, data)).toEqual(expect.any(String));
  });
});

/** `jp2` with the contents of its `type` box (inside the header box) put through `edit`. */
function editBox(jp2: Uint8Array, type: string, edit: (body: Uint8Array) => Uint8Array, siblings = false): Uint8Array {
  const walk = (data: Uint8Array): Uint8Array => {
    const out: Uint8Array[] = [];
    for (let i = 0; i < data.length;) {
      const length = new DataView(data.buffer, data.byteOffset + i).getUint32(0) || data.length - i;
      const name = Buffer.from(data.subarray(i + 4, i + 8)).toString('latin1');
      let body: Uint8Array = data.subarray(i + 8, i + length);
      if (name === 'jp2h') body = walk(body);
      let after: Uint8Array = new Uint8Array(0);
      if (name === type) {
        const edited = edit(Uint8Array.from(body));
        // With `siblings`, what `edit` adds to the contents follows the box as boxes of its own.
        after = siblings ? edited.subarray(body.length) : after;
        body = siblings ? edited.subarray(0, body.length) : edited;
      }
      const head = new Uint8Array(8);
      new DataView(head.buffer).setUint32(0, body.length + 8);
      head.set(data.subarray(i + 4, i + 8), 4);
      out.push(head, body, after);
      i += length;
    }
    return join(out);
  };
  return walk(jp2);
}
const enumerated = (jp2: Uint8Array, space: number) => editBox(jp2, 'colr', (body) => { new DataView(body.buffer).setUint32(3, space); return body; });

describe('jpxFacts', () => {
  it('reads the size, the components, the opacity channel and the colour space', () => {
    expect(jpxFacts(JP2_RGB)).toEqual({ width: 16, height: 16, components: 3, alpha: false, depth: 8, enumerated: 16 });
    expect(jpxFacts(JP2_GRAY)).toEqual({ width: 16, height: 16, components: 1, alpha: false, depth: 8, enumerated: 17 });
    expect(jpxFacts(JP2_RGBA)).toMatchObject({ components: 4, alpha: true });
    expect(jpxFacts(J2K_RGB)).toEqual({ width: 16, height: 16, components: 3, alpha: false, depth: 8 });
  });

  it.each([
    ['a colour space of other components than the picture', enumerated(JP2_RGB, 17)],
    ['CMYK named for three components', enumerated(JP2_RGB, 12)],
    ['a colour space outside the ones seen to draw alike', enumerated(JP2_RGB, 14)],
    ['a palette', editBox(JP2_RGB, 'colr', (body) => join([body, Uint8Array.from([0, 0, 0, 12]), Buffer.from('pclr'), new Uint8Array(4)]), true)],
    ['channel definitions that put the opacity first', editBox(JP2_RGBA, 'cdef', (body) => { body[5] = 1; return body; })],
    ['a component sampled at every other pixel', (() => { const data = Uint8Array.from(J2K_RGB); data[2 + 40 + 1] = 2; return data; })()],
    ['twelve-bit components', (() => { const data = Uint8Array.from(J2K_RGB); for (let c = 0; c < 3; c++) data[42 + 3 * c] = 11; return data; })()],
    ['something that is no JPEG 2000 data', JPEG_RGB],
  ])('gives nothing for %s', (_name, data) => {
    expect(jpxFacts(data)).toBeUndefined();
  });
});

/** JP2_RGBA read as CMYK: its fourth channel defined as a colour, its colour space named CMYK. */
const fourColours = editBox(enumerated(JP2_RGBA, 12), 'cdef', (body) => { body[23] = 0; body[25] = 4; return body; });

describe('jpxFault', () => {
  const none: JpxImage = { width: 16, height: 16, mask: false, bits: undefined, components: undefined, space: 'none', smaskInData: 0, softMask: false, decoded: false };
  const inRgb: JpxImage = { ...none, space: 'known', components: 3 };
  it.each<[string, JpxImage, Uint8Array]>([
    ['an RGB picture with no /ColorSpace', none, JP2_RGB],
    ['a gray one', none, JP2_GRAY],
    ['a codestream alone', none, J2K_RGB],
    ['an RGB picture under /DeviceRGB', inRgb, JP2_RGB],
    ['a gray picture under a one-component space', { ...inRgb, components: 1 }, JP2_GRAY],
    ['an opacity channel with no /ColorSpace', none, JP2_RGBA],
    ['an opacity channel under /SMaskInData 1', { ...none, smaskInData: 1 }, JP2_RGBA],
    ['an opacity channel under /DeviceRGB and /SMaskInData 1', { ...inRgb, smaskInData: 1 }, JP2_RGBA],
    ['a picture with an /SMask of its own', { ...inRgb, softMask: true }, JP2_RGB],
    ['four colours under a four-component space', { ...inRgb, components: 4 }, fourColours],
    ['sYCC with no /ColorSpace', none, enumerated(JP2_RGB, 18)],
  ])('takes %s', (_name, image, data) => {
    expect(jpxFault(image, data)).toBeUndefined();
  });

  it.each<[string, JpxImage, Uint8Array]>([
    ['an RGB picture under /DeviceGray', { ...inRgb, components: 1 }, JP2_RGB],
    ['a gray picture under /DeviceCMYK', { ...inRgb, components: 4 }, JP2_GRAY],
    ['a colour space of another family (/Separation)', { ...inRgb, space: 'other', components: 1 }, JP2_GRAY],
    ['an opacity channel under /DeviceRGB that no /SMaskInData names', inRgb, JP2_RGBA],
    ['an opacity channel beside gray', none, JP2_GRAY_ALPHA],
    ['/SMaskInData 1 and an /SMask', { ...none, smaskInData: 1, softMask: true }, JP2_RGBA],
    ['/SMaskInData 2', { ...none, smaskInData: 2 }, JP2_RGBA],
    ['/SMaskInData that is no whole number', { ...none, smaskInData: null }, JP2_RGBA],
    ['a /Decode', { ...inRgb, decoded: true }, JP2_RGB],
    ['a /Height that is not the picture\'s', { ...inRgb, height: 8 }, JP2_RGB],
    ['an image mask', { ...none, mask: true }, JP2_GRAY],
    ['sYCC under /DeviceRGB', inRgb, enumerated(JP2_RGB, 18)],
    ['four colours with no /ColorSpace', none, fourColours],
  ])('refuses %s', (_name, image, data) => {
    expect(jpxFault(image, data)).toEqual(expect.any(String));
  });
});

// JBIG2 segments, as a PDF holds them: no file header, each segment its number, its type, the segments it refers to, its page and its data.
const u32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const jbSegment = (number: number, type: number, data: number[] | Uint8Array, over: { refs?: number[]; page?: number; referred?: number } = {}) =>
  Uint8Array.from([...u32(number), type, over.referred ?? ((over.refs?.length ?? 0) << 5), ...(over.refs ?? []), over.page ?? 1, ...u32(data.length), ...data]);
const jbPage = (width: number, height: number, flags = 0, striping = 0) => jbSegment(0, 48, [...u32(width), ...u32(height), ...u32(0), ...u32(0), flags, striping >> 8, striping & 255]);
const jbRegion = (width: number, height: number, x = 0, y = 0, operator = 0) => [...u32(width), ...u32(height), ...u32(x), ...u32(y), operator];
/** An immediate generic region of MMR data (FAX_G4 is 16 by 16). */
const jbMmr = (data: Uint8Array = FAX_G4, region = jbRegion(16, 16), number = 1, type = 39) => jbSegment(number, type, [...region, 1, ...data]);
/** One of arithmetic data, template 0 with its four nominal AT pixels unless `flags` and `at` say otherwise. */
const NOMINAL_AT = [3, 0xff, 0xfd, 0xff, 2, 0xfe, 0xfe, 0xfe];
const jbArith = (region = jbRegion(16, 16), flags = 0, at = NOMINAL_AT, number = 1) => jbSegment(number, 38, [...region, flags, ...at, 0x00, 0xff, 0xac]);
const JB_END_OF_PAGE = jbSegment(9, 49, []);
const JB_CONTROL = join([jbPage(16, 16), jbMmr(), JB_END_OF_PAGE]);

describe('jbig2Fault', () => {
  const image: CodecImage = { width: 16, height: 16, mask: false, bits: 1, components: 1 };
  const symbols = (number: number, flags = 0, page = 0) => jbSegment(number, 0, [flags >> 8, flags & 255, ...NOMINAL_AT, ...u32(0), ...u32(0)], { page });
  const text = (refs: number[], flags = 0, number = 5) => jbSegment(number, 6, [...jbRegion(16, 16), flags >> 8, flags & 255, ...u32(0)], { refs });
  const patterns = (number: number) => jbSegment(number, 16, [0, 4, 4, ...u32(0)]);
  const halftone = (refs: number[], flags = 0) => jbSegment(5, 22, [...jbRegion(16, 16), flags, ...u32(4), ...u32(4), ...u32(0), ...u32(0), 4, 0, 4, 0], { refs });

  it.each<[string, Uint8Array, Uint8Array | undefined, CodecImage]>([
    ['page information, an MMR region and the end of the page', JB_CONTROL, undefined, image],
    ['page information and an arithmetic region and nothing after, as jbig2enc writes a page', join([jbPage(16, 16, 1), jbArith()]), undefined, image],
    ['typical prediction, and the other templates with their one AT pixel', join([jbPage(16, 16), jbArith(jbRegion(16, 8), 8), jbArith(jbRegion(16, 8, 0, 8), 2, [3, 0xff], 2)]), undefined, image],
    ['an image mask', JB_CONTROL, undefined, { ...image, mask: true }],
    ['a page whose default pixel is black', join([jbPage(16, 16, 4), jbMmr()]), undefined, image],
    ['an end of file after the end of the page', join([JB_CONTROL, jbSegment(10, 51, [])]), undefined, image],
    ['two regions side by side', join([jbPage(16, 16), jbArith(jbRegion(8, 16)), jbArith(jbRegion(8, 16, 8, 0), 0, NOMINAL_AT, 2)]), undefined, image],
    ['a text region over a symbol dictionary of the globals, as jbig2enc\'s symbol mode writes one', join([jbPage(16, 16), text([0])]), symbols(0), image],
    ['a text region over a dictionary of its own page', join([jbPage(16, 16), symbols(3, 0, 1), text([3])]), undefined, image],
    ['a halftone region over a pattern dictionary', join([jbPage(16, 16), patterns(3), halftone([3])]), undefined, image],
    ['an extension segment and the end of a stripe on a page whose height is known', join([jbPage(16, 16, 0, 0x8010), jbSegment(1, 62, [0x20, 0, 0, 1, 0]), jbMmr(FAX_G4, jbRegion(16, 16), 2), jbSegment(3, 50, u32(15))]), undefined, image],
    ['empty globals', JB_CONTROL, new Uint8Array(0), image],
  ])('takes %s', (_name, data, globals, described) => {
    expect(jbig2Fault(described, globals, data)).toBeUndefined();
  });

  it.each<[string, Uint8Array, Uint8Array | undefined | null, CodecImage]>([
    // Each of these drew a black block in one viewer alone.
    ['a region with the combination operator REPLACE, which pdf.js does not have', join([jbPage(16, 16, 0x40), jbMmr(FAX_G4, jbRegion(16, 16, 0, 0, 4))]), undefined, image],
    ['one with XNOR', join([jbPage(16, 16, 0x40), jbMmr(FAX_G4, jbRegion(16, 16, 0, 0, 3))]), undefined, image],
    ['a region\'s operator that the page does not let it use, which PDFium uses all the same', join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 0, 0, 2))]), undefined, image],
    ['a page whose default operator is AND', join([jbPage(16, 16, 1 << 3), jbMmr()]), undefined, image],
    ['a page whose default operator is XNOR', join([jbPage(16, 16, 3 << 3), jbMmr()]), undefined, image],
    ['a segment of a reserved type', join([jbPage(16, 16), jbMmr(), jbSegment(2, 5, [0, 0, 0, 0])]), undefined, image],
    ['a profiles segment, which pdf.js does not read', join([jbPage(16, 16), jbMmr(), jbSegment(2, 52, [0, 0, 0, 0])]), undefined, image],
    ['an intermediate region', join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16), 1, 36)]), undefined, image],
    ['a refinement region', join([jbPage(16, 16), jbMmr(), jbSegment(2, 42, [...jbRegion(16, 16), 0])]), undefined, image],
    ['a page of unknown height, in stripes', join([jbPage(16, 0xffffffff, 0, 0x8010), jbMmr(), jbSegment(2, 50, u32(15))]), undefined, image],
    ['a region that reaches past the page\'s right side, which pdf.js wraps onto the next row', join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 8, 0))]), undefined, image],
    ['a region that reaches below the page', join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 0, 8))]), undefined, image],
    ['a region placed at 0xffffff9c', join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 0xffffff9c, 0))]), undefined, image],
    ['a page wider than the image\'s /Width', join([jbPage(24, 16), jbMmr()]), undefined, image],
    ['a page lower than the image\'s /Height', join([jbPage(16, 8), jbMmr(FAX_G4, jbRegion(16, 8))]), undefined, image],
    ['a second page', join([JB_CONTROL, jbSegment(10, 48, [...u32(16), ...u32(16), ...u32(0), ...u32(0), 0, 0, 0], { page: 2 }), jbMmr(FAX_G4, jbRegion(16, 16), 11)]), undefined, image],
    ['no page information', jbMmr(), undefined, image],
    ['a region ahead of the page information', join([jbMmr(FAX_G4, jbRegion(16, 16), 1), jbSegment(2, 48, [...u32(16), ...u32(16), ...u32(0), ...u32(0), 0, 0, 0])]), undefined, image],
    ['page information in the globals, which only pdf.js draws from', jbMmr(), jbPage(16, 16), image],
    ['a region in the globals', join([jbPage(16, 16)]), jbMmr(), image],
    ['three components', JB_CONTROL, undefined, { ...image, components: 3 }],
    ['eight bits a sample', JB_CONTROL, undefined, { ...image, bits: 8 }],
    ['/JBIG2Globals that is no stream', JB_CONTROL, null, image],
    // Segment headers the two read differently, or that end elsewhere than the data does.
    ['a segment after the end of the page, which PDFium does not read', join([JB_CONTROL, jbMmr(FAX_G4, jbRegion(16, 16), 10)]), undefined, image],
    ['bytes after the last segment', join([JB_CONTROL, Uint8Array.of(0x0a)]), undefined, image],
    ['a segment after the end of the file', join([jbPage(16, 16), jbMmr(), jbSegment(10, 51, []), jbSegment(11, 49, [])]), undefined, image],
    ['a segment cut short', JB_CONTROL.subarray(0, JB_CONTROL.length - 3), undefined, image],
    ['a region of unknown length', join([jbPage(16, 16), Uint8Array.from([...u32(1), 38, 0, 1, ...u32(0xffffffff), ...jbRegion(16, 16), 0, ...NOMINAL_AT, 0xff, 0xac, ...u32(16)])]), undefined, image],
    ['a header pdf.js reads as naming many segments and PDFium as none', join([jbPage(16, 16), jbSegment(1, 39, [...jbRegion(16, 16), 1, ...FAX_G4], { referred: 7 })]), undefined, image],
    ['one that names seven segments, which only PDFium reads the long way', join([jbPage(16, 16), jbSegment(1, 39, [...jbRegion(16, 16), 1, ...FAX_G4], { referred: 0xe0 })]), undefined, image],
    ['two symbol dictionaries of one number, of which PDFium draws from the first and pdf.js from the last', join([jbPage(16, 16), symbols(3, 0, 1), text([3])]), symbols(3), image],
    ['a JBIG2 file\'s own header before the segments', join([Uint8Array.from([0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 1, 0, 0, 0, 1]), JB_CONTROL]), undefined, image],
    // What a region's own header asks of a decoder only one has.
    ['MMR data that is not the region\'s rows', join([jbPage(16, 16), jbMmr(FAX_G4.subarray(0, 6))]), undefined, image],
    ['MMR data coded for another width', join([jbPage(24, 16), jbMmr(FAX_G4, jbRegion(24, 16))]), undefined, { ...image, width: 24 }],
    ['a generic region with the extended template', join([jbPage(16, 16), jbArith(jbRegion(16, 16), 0x10)]), undefined, image],
    ['an AT pixel on a row below the one being read', join([jbPage(16, 16), jbArith(jbRegion(16, 16), 0, [3, 1, 0xfd, 0xff, 2, 0xfe, 0xfe, 0xfe])]), undefined, image],
    ['an AT pixel that is the pixel being read', join([jbPage(16, 16), jbArith(jbRegion(16, 16), 0, [0, 0, 0xfd, 0xff, 2, 0xfe, 0xfe, 0xfe])]), undefined, image],
    ['a text region that names a segment there is none of', join([jbPage(16, 16), text([3])]), undefined, image],
    ['a text region that names a region', join([jbPage(16, 16), jbMmr(), text([1])]), undefined, image],
    ['a text region whose own operator is AND', join([jbPage(16, 16), text([0], 1 << 7)]), symbols(0), image],
    ['a text region that refines with Huffman codes, which pdf.js does not', join([jbPage(16, 16), text([0], 3)]), symbols(0), image],
    ['a symbol dictionary that does', join([jbPage(16, 16), text([0])]), symbols(0, 3), image],
    ['a halftone region with no pattern dictionary', join([jbPage(16, 16), halftone([])]), undefined, image],
    ['a halftone region that skips, which pdf.js does not', join([jbPage(16, 16), patterns(3), halftone([3], 8)]), undefined, image],
    ['a halftone region whose own operator is XOR', join([jbPage(16, 16), patterns(3), halftone([3], 2 << 4)]), undefined, image],
  ])('refuses %s', (_name, data, globals, described) => {
    expect(jbig2Fault(described, globals, data)).toEqual(expect.any(String));
  });
});

const jbig2 = (data: Uint8Array, dict: Record<string, unknown> = {}) =>
  codecImagePdf(data, { BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'JBIG2Decode', ...dict });
/** A JBIG2 image whose /JBIG2Globals is a stream of `globals`. */
async function jbig2Globals(data: Uint8Array, globals: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await jbig2(data));
  const image = doc.context.enumerateIndirectObjects().map(([, object]) => object).find((object) => object instanceof PDFRawStream && object.dict.has(PDFName.of('Width'))) as PDFRawStream;
  image.dict.set(PDFName.of('DecodeParms'), doc.context.obj({ JBIG2Globals: doc.context.register(doc.context.stream(globals)) }));
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}

describe('an upload whose image filter is handed something the viewers read differently', () => {
  const dct = (data: Uint8Array, dict: Record<string, unknown>) =>
    codecImagePdf(data, { BitsPerComponent: 8, Filter: 'DCTDecode', ...dict });
  const fax = (data: Uint8Array, parms: Record<string, unknown> | undefined, dict: Record<string, unknown> = {}) => codecImagePdf(data, {
    BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'CCITTFaxDecode', ...(parms ? { DecodeParms: parms } : {}), ...dict,
  });
  const jpx = (data: Uint8Array, dict: Record<string, unknown> = {}) => codecImagePdf(data, { Filter: 'JPXDecode', ...dict });
  const accepted = async (pdf: Promise<Uint8Array>) => (await canonicalizeUploadedPdf(await pdf)).ok;

  it('is accepted when the picture and the dictionary agree', async () => {
    expect(await accepted(dct(JPEG_RGB, { ColorSpace: 'DeviceRGB' }))).toBe(true);
    expect(await accepted(dct(JPEG_GRAY, { ColorSpace: 'DeviceGray' }))).toBe(true);
    expect(await accepted(dct(JPEG_CMYK, { ColorSpace: 'DeviceCMYK', Decode: [1, 0, 1, 0, 1, 0, 1, 0] }))).toBe(true);
    expect(await accepted(dct(new Uint8Array(deflateSync(JPEG_RGB)), { ColorSpace: 'DeviceRGB', Filter: ['FlateDecode', 'DCTDecode'] }))).toBe(true);
    expect(await accepted(fax(FAX_G4, { K: -1, Columns: 16, Rows: 16 }))).toBe(true);
    expect(await accepted(fax(FAX_G4, { K: -1, Columns: 16, BlackIs1: true }))).toBe(true);
    expect(await accepted(fax(FAX_G3, { Columns: 16 }))).toBe(true);
    expect(await accepted(codecImagePdf(FAX_G4, { ImageMask: true, Filter: 'CCITTFaxDecode', DecodeParms: { K: -1, Columns: 16 } }, '0 g q 200 0 0 200 100 100 cm /Im Do Q'))).toBe(true);
    expect(await accepted(jpx(JP2_RGB))).toBe(true);
    expect(await accepted(jpx(JP2_RGB, { ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }))).toBe(true);
    expect(await accepted(jpx(JP2_GRAY, { ColorSpace: 'DeviceGray' }))).toBe(true);
    expect(await accepted(codecInlinePdf('/W 16 /H 16 /BPC 8 /CS /RGB /F /DCT', JPEG_RGB))).toBe(true);
    expect(await accepted(codecInlinePdf('/W 16 /H 16 /BPC 1 /CS /G /F /CCF /DP << /K -1 /Columns 16 >>', FAX_G4))).toBe(true);
    expect(await accepted(jbig2(JB_CONTROL))).toBe(true);
    expect(await accepted(jbig2(join([jbPage(16, 16, 1), jbArith()])))).toBe(true);
    expect(await accepted(jbig2(new Uint8Array(deflateSync(JB_CONTROL)), { Filter: ['FlateDecode', 'JBIG2Decode'] }))).toBe(true);
    expect(await accepted(codecImagePdf(JB_CONTROL, { ImageMask: true, Filter: 'JBIG2Decode' }, '0 g q 200 0 0 200 100 100 cm /Im Do Q'))).toBe(true);
    expect(await accepted(jbig2Globals(join([jbPage(16, 16), jbMmr()]), new Uint8Array(0)))).toBe(true);
  });

  it.each<[string, () => Promise<Uint8Array>]>([
    ['a fax image\'s /BlackIs1 0.5, which inverts it in pdf.js alone', () => fax(FAX_G4, { K: -1, Columns: 16, BlackIs1: 0.5 })],
    ['/BlackIs1 as a name', () => fax(FAX_G4, { K: -1, Columns: 16, BlackIs1: PDFName.of('true') })],
    ['/K -0.5', () => fax(FAX_G4, { K: -0.5, Columns: 16 })],
    ['/EncodedByteAlign 0.5', () => fax(FAX_G4, { K: -1, Columns: 16, EncodedByteAlign: 0.5 })],
    ['a fax image with no /Columns that is not 1728 wide', () => fax(FAX_G4, { K: -1 })],
    ['a fax image with no /DecodeParms at all', () => fax(FAX_G4, undefined)],
    // Refused before pdf.js is given the copy: it never comes back from a fraction of a column.
    ['a fax image with /Columns 16.5', () => fax(FAX_G4, { K: -1, Columns: 16.5 })],
    ['a fax image wider than its /Columns', () => fax(FAX_G4, { K: -1, Columns: 24 })],
    ['Group 4 data under the default /K', () => fax(FAX_G4, { Columns: 16 })],
    ['an inline fax image\'s /BlackIs1 0.5', () => codecInlinePdf('/W 16 /H 16 /BPC 1 /CS /G /F /CCF /DP << /K -1 /Columns 16 /BlackIs1 0.5 >>', FAX_G4)],
    ['an RGB JPEG under /DeviceCMYK', () => dct(JPEG_RGB, { ColorSpace: 'DeviceCMYK' })],
    ['a CMYK JPEG under /DeviceGray', () => dct(JPEG_CMYK, { ColorSpace: 'DeviceGray' })],
    ['an inline RGB JPEG under /CMYK', () => codecInlinePdf('/W 16 /H 16 /BPC 8 /CS /CMYK /F /DCT', JPEG_RGB)],
    ['a JPEG at /BitsPerComponent 1', () => dct(JPEG_GRAY, { ColorSpace: 'DeviceGray', BitsPerComponent: 1 })],
    ['an inline JPEG at /BPC 1', () => codecInlinePdf('/W 16 /H 16 /BPC 1 /CS /G /F /DCT', JPEG_GRAY)],
    ['a JPEG as an image mask', () => codecImagePdf(JPEG_GRAY, { ImageMask: true, Filter: 'DCTDecode' }, '0 g q 200 0 0 200 100 100 cm /Im Do Q')],
    ['a JPEG taller than its /Height', () => dct(JPEG_RGB, { ColorSpace: 'DeviceRGB', Height: 8 })],
    ['a JPEG shorter than its /Height', () => dct(JPEG_RGB, { ColorSpace: 'DeviceRGB', Height: 32 })],
    ['/ColorTransform 1 on a CMYK JPEG with no Adobe marker', () => dct(rewrite(JPEG_CMYK, [0xee]), { ColorSpace: 'DeviceCMYK', DecodeParms: { ColorTransform: 1 } })],
    ['a JPEG 2000 picture of three colours under /DeviceGray', () => jpx(JP2_RGB, { ColorSpace: 'DeviceGray' })],
    ['a JPEG 2000 picture with an opacity channel under /DeviceRGB', () => jpx(JP2_RGBA, { ColorSpace: 'DeviceRGB' })],
    ['a JPEG 2000 picture with a /Decode', () => jpx(JP2_RGB, { ColorSpace: 'DeviceRGB', Decode: [1, 0, 1, 0, 1, 0] })],
    // Measured, pdf.js against PDFium: 0.00 against 0.50 for the first three, 0.50 against 0.25, and 0.50 against 0.00.
    ['a JBIG2 region with the operator REPLACE, which pdf.js drops the image for', () => jbig2(join([jbPage(16, 16, 0x40), jbMmr(FAX_G4, jbRegion(16, 16, 0, 0, 4))]))],
    ['a JBIG2 segment of a reserved type', () => jbig2(join([jbPage(16, 16), jbMmr(), jbSegment(2, 5, [0, 0, 0, 0])]))],
    ['a JBIG2 page of unknown height', () => jbig2(join([jbPage(16, 0xffffffff, 0, 0x8010), jbMmr(), jbSegment(2, 50, u32(15))]))],
    ['a JBIG2 region that reaches past the page', () => jbig2(join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 8, 0))]))],
    ['a second JBIG2 page', () => jbig2(join([JB_CONTROL, jbSegment(10, 48, [...u32(16), ...u32(16), ...u32(0), ...u32(0), 0, 0, 0], { page: 2 }), jbMmr(FAX_G4, jbRegion(16, 16), 11)]))],
    ['a JBIG2 page wider than the image', () => jbig2(join([jbPage(24, 16), jbMmr(FAX_G4, jbRegion(16, 16))]))],
    ['a JBIG2 image under /DeviceRGB', () => jbig2(JB_CONTROL, { ColorSpace: 'DeviceRGB' })],
    ['such a region as an image mask', () => codecImagePdf(join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 8, 0))]), { ImageMask: true, Filter: 'JBIG2Decode' }, '0 g q 200 0 0 200 100 100 cm /Im Do Q')],
    ['such a region behind a Flate filter', () => jbig2(new Uint8Array(deflateSync(join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 8, 0))]))), { Filter: ['FlateDecode', 'JBIG2Decode'] })],
    ['JBIG2 page information in the /JBIG2Globals, which only pdf.js draws from', () => jbig2Globals(jbMmr(), jbPage(16, 16))],
    ['/JBIG2Globals that is a name', () => jbig2(JB_CONTROL, { DecodeParms: { JBIG2Globals: 'x' } })],
  ])('is refused: %s', async (_name, pdf) => {
    expect(await accepted(pdf())).toBe(false);
  });
});

describe('a copy an earlier canonicalizer stored of such an image', () => {
  // Version 5 copies were held to none of this, and the deployed canonicalizer accepts every one of these uploads.
  it.each<[string, () => Promise<Uint8Array>]>([
    ['a fax image whose /BlackIs1 is 0.5', () => codecImagePdf(FAX_G4, { BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'CCITTFaxDecode', DecodeParms: { K: -1, Columns: 16, BlackIs1: 0.5 } })],
    ['an RGB JPEG under /DeviceCMYK', () => codecImagePdf(JPEG_RGB, { BitsPerComponent: 8, ColorSpace: 'DeviceCMYK', Filter: 'DCTDecode' })],
    ['a JPEG taller than its /Height', () => codecImagePdf(JPEG_RGB, { BitsPerComponent: 8, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode', Height: 8 })],
    ['a JPEG 2000 picture of three colours under /DeviceGray', () => codecImagePdf(JP2_RGB, { ColorSpace: 'DeviceGray', Filter: 'JPXDecode' })],
    ['a JBIG2 region that reaches past the page', () => jbig2(join([jbPage(16, 16), jbMmr(FAX_G4, jbRegion(16, 16, 8, 0))]))],
    ['a JBIG2 region with the operator REPLACE', () => jbig2(join([jbPage(16, 16, 0x40), jbMmr(FAX_G4, jbRegion(16, 16, 0, 0, 4))]))],
  ])('is refused at the seal: %s', async (_name, pdf) => {
    const sealed = await sealOne(await olderCopy(await pdf())).catch((err: unknown) => err);
    expect(sealed).toBeInstanceOf(SealedContentStructureError);
  });

  it('seals where the picture and the dictionary agree', async () => {
    const copy = await olderCopy(await codecImagePdf(JPEG_RGB, { BitsPerComponent: 8, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' }));
    expect(await sealOne(copy)).toBeInstanceOf(Uint8Array);
    expect(await sealOne(await olderCopy(await jbig2(JB_CONTROL)))).toBeInstanceOf(Uint8Array);
  });
});

describe('the signing page\'s Content-Security-Policy', () => {
  // pdf.js 4.10 decodes JPEG 2000 with a WebAssembly build of OpenJPEG and
  // has no other decoder for it: under a policy that forbids compiling
  // WebAssembly it draws no such image, where the upload check (pdf.js in
  // node, under no policy) and PDFium both draw it.
  it('lets the pdf.js worker compile WebAssembly', async () => {
    const config = createRequire(import.meta.url)('../../../next.config.js') as {
      headers: () => Promise<Array<{ headers: Array<{ key: string; value: string }> }>>;
    };
    const policy = (await config.headers())[0]!.headers.find((header) => header.key === 'Content-Security-Policy')!.value;
    const scripts = policy.split('; ').find((directive) => directive.startsWith('script-src '))!;
    expect(scripts.split(' ')).toContain("'wasm-unsafe-eval'");
    expect(scripts.split(' ')).not.toContain("'unsafe-eval'");
  });
});
