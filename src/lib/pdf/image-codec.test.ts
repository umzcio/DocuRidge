import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { deflateSync } from 'node:zlib';
import { PDFName } from 'pdf-lib';
import { canonicalizeUploadedPdf } from './canonicalize';
import {
  ccittFault, dctFault, faxDataReadsAsCoded, jpegFacts, jpxFacts, jpxFault, type CodecImage, type CodecParam, type JpxImage,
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
  ])('is refused at the seal: %s', async (_name, pdf) => {
    const sealed = await sealOne(await olderCopy(await pdf())).catch((err: unknown) => err);
    expect(sealed).toBeInstanceOf(SealedContentStructureError);
  });

  it('seals where the picture and the dictionary agree', async () => {
    const copy = await olderCopy(await codecImagePdf(JPEG_RGB, { BitsPerComponent: 8, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' }));
    expect(await sealOne(copy)).toBeInstanceOf(Uint8Array);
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
