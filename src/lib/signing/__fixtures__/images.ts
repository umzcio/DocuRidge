import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { PDFName, type PDFDocument, type PDFImage, type PDFRawStream } from 'pdf-lib';

/** Assemble one PNG chunk (length, type, data, CRC). */
export function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([len, typeAndData, crc]);
}

/**
 * Build a PNG with an arbitrary IHDR. `idat` defaults to a correctly sized
 * all-zero scanline payload, so the image decodes for real; callers crafting
 * hostile files pass their own. `tag` goes in a tEXt chunk, to make files
 * that are otherwise the same distinct.
 */
export function makePng(
  opts: { width?: number; height?: number; bitDepth?: number; colorType?: number; idat?: Buffer; tag?: string } = {},
): Buffer {
  const width = opts.width ?? 1;
  const height = opts.height ?? 1;
  const bitDepth = opts.bitDepth ?? 8;
  const colorType = opts.colorType ?? 6;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType] ?? 4;
  const idat = opts.idat ?? deflateSync(Buffer.alloc((Math.ceil((width * channels * bitDepth) / 8) + 1) * height));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...(opts.tag === undefined ? [] : [pngChunk('tEXt', Buffer.from(`t\0${opts.tag}`, 'latin1'))]),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * The image data of a PNG at the default pixel cap with the most bytes per
 * pixel (4096 x 2048, 16-bit RGBA: 64 MiB raw, about 65 KB compressed).
 * Made once: deflating it is the slow part of building such a file.
 */
let maximalIdat: Buffer | undefined;
export function maximalPng(tag?: string): Buffer {
  maximalIdat ??= deflateSync(Buffer.alloc((4096 * 8 + 1) * 2048), { level: 9 });
  return makePng({ width: 4096, height: 2048, bitDepth: 16, colorType: 6, idat: maximalIdat, tag });
}

/** A JPEG skeleton: SOI, APP0, and a SOF0 segment carrying the dimensions. */
export function makeJpeg(width = 1, height = 1): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 0, 0, 0, 0x01, 0x01, 0x11, 0x00]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    sof,
    Buffer.from([0xff, 0xd9]),
  ]);
}

/**
 * A real JPEG: 16 x 12, baseline, three components, no subsampling. (The
 * skeleton above has a frame header and no image data: enough for a header
 * check, and not a picture.)
 */
export function realJpeg(): Buffer {
  return Buffer.from(
    '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAMABADAREAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAQME/8QAJBAAAQQABQQDAAAAAAAAAAAAAQIDBBEABRIhMRMUIlFBUqH/xAAXAQADAQAAAAAAAAAAAAAAAAABAwQC/8QAKxEAAgECBAMHBQAAAAAAAAAAAQIRAyEEEjFRABMiBRRBUmFxgSQyNEKh/9oADAMBAAIRAxEAPwBaixzNbytpBEFpxMd3ToSst9WTGCjYANpcbA29bUMLfmYelAhq7ggbZuWZCmxAJpyZIvqZ0df83EAASSiQctmRoK+QrUJABv8AN4KkKnwzJQUMxGWu4JQANS+3jyBsCDZVHc392TzRpU92fk0+qoxJJ0OXmAkSfBFqWE+wvaPIBTFfE3kQok3EMoaRplZR0nX24cxfUyWWmxpQq3iNRPmTAcJ5+5J/OMDA3RsR+xdlJ9FquANrAn1341h/q68V7wjen20jl02yj3i/jxulRUS86YyhSlogl4RwhJukF2c1Xld+J+b35vENGq+F7JOLUy7pnM7ikNIjyj+/DcO3eK9XFVupk64IsSaig5hscxsI4//Z',
    'base64',
  );
}

/**
 * The pixels a PDF document holds for an image a seal embedded
 * (`embedSealImages` writes each into the document as it goes): its RGB
 * stream and soft mask, inflated, as RGBA.
 */
export function embeddedRgba(document: PDFDocument, image: PDFImage): Buffer {
  const stream = document.context.lookup(image.ref) as PDFRawStream;
  const rgb = inflateSync(stream.contents);
  const mask = stream.dict.get(PDFName.of('SMask'));
  const alpha = mask ? inflateSync((document.context.lookup(mask) as PDFRawStream).contents) : null;
  const out = Buffer.alloc((rgb.length / 3) * 4, 255);
  for (let i = 0; i < rgb.length / 3; i++) {
    out[i * 4] = rgb[i * 3]!;
    out[i * 4 + 1] = rgb[i * 3 + 1]!;
    out[i * 4 + 2] = rgb[i * 3 + 2]!;
    if (alpha) out[i * 4 + 3] = alpha[i]!;
  }
  return out;
}

/** Whether the document holds a soft mask for the image (it does not for one with no transparency). */
export function embeddedHasMask(document: PDFDocument, image: PDFImage): boolean {
  return (document.context.lookup(image.ref) as PDFRawStream).dict.has(PDFName.of('SMask'));
}
