/**
 * A JPEG (a sender's stamp is the only image that may be one) is never put
 * into a PDF. It is decoded here, once, when it arrives, and what is stored
 * and drawn from then on is a PNG of the decoded pixels (png-pixels.ts,
 * png-decode-check.ts), so the signing page and the sealed document show
 * the same pixels whatever decoders the signer's browser and the relying
 * party's PDF viewer have.
 *
 * Embedded as a file, a JPEG is decoded by whoever opens the sealed PDF, and
 * decoders do not agree: pdf-lib labelled an image by a marker walk that an
 * arithmetic-conditioning segment shaped like a frame header fooled (CMYK
 * with inverted colours in the PDF, the original RGB in a browser), a
 * truncated scan is grey in one viewer and coloured in another, EXIF
 * orientation turns the image in a browser and not in a PDF, and CMYK and
 * YCCK are handled differently everywhere.
 *
 * What is decoded is held to the ordinary forms first, marker by marker:
 * one frame, Huffman-coded baseline or progressive (SOF0, SOF1, SOF2), 8-bit
 * samples, one or three components, no arithmetic coding, no hierarchical or
 * lossless frames, no DNL, every segment inside the file, an EOI at the very
 * end, and no EXIF orientation other than upright (the picture would be
 * stored turned from how the sender saw it). The decoder is pdf.js's, which
 * the worker already carries.
 *
 * Two more rules, each for a way a small file chose what the decoder did:
 *
 *   - at most JPEG_MAX_SCANS scans. A progressive decoder walks every block
 *     of the picture once per scan, whatever the scan holds, and a scan can
 *     be a few bytes long: a 24 KB file of 1,000 scans over 2 megapixels
 *     took 6.8 s to decode (3.4 ms per megapixel and scan), longer than the
 *     job that decodes it may run, on every attempt.
 *   - its colour coding must be said one way. A three-component JPEG is
 *     YCbCr unless it says otherwise, and it can say so twice: a JFIF header
 *     means YCbCr, an Adobe segment with transform 0 or components named
 *     R, G, B means RGB. libjpeg (and so browsers) believes the JFIF header,
 *     pdf.js the other two, and a file carrying both is one picture to the
 *     sender and another once stored. Such a file is refused; one that says
 *     RGB alone (what an encoder told to keep RGB writes) is decoded as RGB.
 *
 * Worker-side only (it loads pdf.js's image decoders and decodes).
 */

export type JpegShape =
  | { ok: true; width: number; height: number; components: number }
  | { ok: false; detail: string };

/**
 * The most scans one JPEG may have. Encoders write 1 (baseline), 3 (baseline,
 * one scan per component) or about 10 (libjpeg's progressive script; mozjpeg's
 * and others' scripts stay under 20). 32 leaves room for unusual scripts, and
 * holds the extra work of scans to under a second at the 8 megapixel cap
 * (32 scans x 8 MP x 3.4 ms).
 */
export const JPEG_MAX_SCANS = 32;

/** Frame headers that are accepted: baseline, extended sequential and progressive, all Huffman-coded. */
const ACCEPTED_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
/** Every other marker in the SOF range: other frame kinds, and arithmetic conditioning (0xcc). 0xc4 is DHT. */
const isOtherFrameOrArithmetic = (marker: number) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && !ACCEPTED_FRAMES.has(marker);

/** EXIF orientation from an APP1 segment's data, or 1 when it has none. Null when the EXIF block cannot be read. */
function exifOrientation(data: Buffer): number | null {
  if (data.length < 6 || data.toString('latin1', 0, 6) !== 'Exif\0\0') return 1;
  const tiff = data.subarray(6);
  if (tiff.length < 8) return null;
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return null;
  const entries = u16(ifd);
  if (ifd + 2 + entries * 12 > tiff.length) return null;
  for (let i = 0; i < entries; i++) {
    const at = ifd + 2 + i * 12;
    if (u16(at) === 0x0112) return u16(at + 8);
  }
  return 1;
}

/** Walk every marker of a JPEG and hold it to the accepted forms (see above). Reads no pixel data. */
export function jpegShape(buf: Buffer): JpegShape {
  const bad = (detail: string): JpegShape => ({ ok: false, detail });
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return bad('jpeg has no SOI');
  if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return bad('jpeg does not end with EOI');
  let frame: { width: number; height: number; components: number } | null = null;
  let scans = 0;
  let jfif = false;
  /** The Adobe segment's colour transform (0: none, the components are RGB or CMYK as they are), when it has one. */
  let adobeTransform: number | null = null;
  let namedRgb = false;
  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) return bad('jpeg segment does not start with a marker');
    // Fill bytes before a marker.
    while (offset < buf.length && buf[offset + 1] === 0xff) offset++;
    const marker = buf[offset + 1];
    if (marker === undefined) return bad('jpeg ends inside a marker');
    offset += 2;
    if (marker === 0xd9) {
      if (offset !== buf.length) return bad('jpeg has data after EOI');
      break;
    }
    if (marker === 0xd8) return bad('jpeg has a second SOI');
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return bad('jpeg has a stray restart or TEM marker');
    if (offset + 2 > buf.length) return bad('jpeg segment overruns the file');
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) return bad('jpeg segment overruns the file');
    const data = buf.subarray(offset + 2, offset + length);
    if (isOtherFrameOrArithmetic(marker)) return bad('jpeg uses a frame type or coding that is not accepted');
    if (marker === 0xdc || marker === 0xde || marker === 0xdf) return bad('jpeg uses DNL or hierarchical coding');
    if (ACCEPTED_FRAMES.has(marker)) {
      if (frame) return bad('jpeg has more than one frame');
      if (data.length < 6) return bad('jpeg frame header is truncated');
      const components = data[5]!;
      if (data[0] !== 8) return bad('jpeg samples are not 8-bit');
      if (components !== 1 && components !== 3) return bad('jpeg has neither one nor three components');
      if (data.length !== 6 + components * 3) return bad('jpeg frame header has the wrong length');
      frame = { height: data.readUInt16BE(1), width: data.readUInt16BE(3), components };
      if (frame.width === 0 || frame.height === 0) return bad('jpeg declares a zero dimension');
      namedRgb = components === 3 && data[6] === 0x52 && data[9] === 0x47 && data[12] === 0x42;
    } else if (marker === 0xe0) {
      if (data.length >= 5 && data.toString('latin1', 0, 5) === 'JFIF\0') jfif = true;
    } else if (marker === 0xee) {
      if (data.length >= 12 && data.toString('latin1', 0, 5) === 'Adobe') adobeTransform = data[11]!;
    } else if (marker === 0xe1) {
      const orientation = exifOrientation(data);
      if (orientation === null) return bad('jpeg EXIF data cannot be read');
      if (orientation !== 1) return bad('jpeg is turned by its EXIF orientation');
    }
    offset += length;
    if (marker === 0xda) {
      if (!frame) return bad('jpeg has a scan before its frame header');
      scans++;
      if (scans > JPEG_MAX_SCANS) return bad('jpeg has more scans than are accepted');
      // Entropy-coded data: up to the next marker that is not a stuffed zero or a restart.
      while (offset < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++;
          continue;
        }
        const next = buf[offset + 1];
        if (next === 0x00 || (next !== undefined && next >= 0xd0 && next <= 0xd7)) {
          offset += 2;
          continue;
        }
        if (next === 0xff) {
          offset++;
          continue;
        }
        break;
      }
    }
  }
  if (!frame) return bad('jpeg has no frame header');
  if (scans === 0) return bad('jpeg has no scan');
  if (frame.components === 3 && jfif && (adobeTransform === 0 || (adobeTransform === null && namedRgb))) {
    return bad('jpeg says both that it is YCbCr (JFIF) and that it is RGB');
  }
  return { ok: true, ...frame };
}

interface PdfjsJpegImage {
  width: number;
  height: number;
  parse(data: Uint8Array): void;
  getData(options: { width: number; height: number; forceRGBA: boolean; isSourcePDF: boolean }): Uint8ClampedArray;
}

let decoders: Promise<{ JpegImage: new () => PdfjsJpegImage }> | undefined;

/**
 * pdf.js's image decoders. Loaded with `webpackIgnore`, as pdf.js itself is
 * (pdf/pdfjs-content-check.ts): the Next.js server reaches this module
 * through the job table and must not bundle it; esbuild, which bundles the
 * worker child, ignores the comment.
 */
function loadDecoders(): Promise<{ JpegImage: new () => PdfjsJpegImage }> {
  decoders ??= import(/* webpackIgnore: true */ 'pdfjs-dist/image_decoders/pdf.image_decoders.mjs') as Promise<{
    JpegImage: new () => PdfjsJpegImage;
  }>;
  return decoders;
}

export type JpegPixels =
  | { ok: true; width: number; height: number; rgba: Uint8Array }
  | { ok: false; detail: string };

/** The pixels of an accepted JPEG as 8-bit RGBA (every pixel opaque), or why it is not accepted. */
export async function jpegToRgba(buf: Buffer): Promise<JpegPixels> {
  const shape = jpegShape(buf);
  if (!shape.ok) return shape;
  try {
    const { JpegImage } = await loadDecoders();
    const image = new JpegImage();
    image.parse(new Uint8Array(buf));
    if (image.width !== shape.width || image.height !== shape.height) return { ok: false, detail: 'jpeg decodes at another size than it declares' };
    const data = image.getData({ width: shape.width, height: shape.height, forceRGBA: true, isSourcePDF: false });
    const pixels = shape.width * shape.height;
    if (data.length === pixels * 4) {
      return { ok: true, width: shape.width, height: shape.height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
    }
    // pdf.js makes RGBA only where it converts colours. A JPEG whose
    // components are RGB already (no conversion) comes back as three bytes a
    // pixel whatever was asked for, and a grey one may come back as one.
    const samples = data.length === pixels * 3 && shape.components === 3 ? 3 : data.length === pixels && shape.components === 1 ? 1 : 0;
    if (samples === 0) return { ok: false, detail: 'jpeg decodes to the wrong amount of data' };
    const rgba = new Uint8Array(pixels * 4);
    for (let i = 0, from = 0, to = 0; i < pixels; i++, from += samples, to += 4) {
      rgba[to] = data[from]!;
      rgba[to + 1] = data[samples === 3 ? from + 1 : from]!;
      rgba[to + 2] = data[samples === 3 ? from + 2 : from]!;
      rgba[to + 3] = 255;
    }
    return { ok: true, width: shape.width, height: shape.height, rgba };
  } catch {
    return { ok: false, detail: 'jpeg cannot be decoded' };
  }
}
