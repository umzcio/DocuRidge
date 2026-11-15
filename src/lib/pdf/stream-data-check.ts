/**
 * The data of a canonical copy's streams, read as pdf.js (the signer's
 * view) reads it and as PDFium (Chrome, Edge) does, wherever the two can be
 * told apart without drawing: every stream that is not only an image, and
 * every inline image in content. Image XObjects have their own check
 * (`assertImagesDecodeAlike`, resource-check.ts), which this one stands
 * beside: both run when a copy is made, and at seal time on a copy an
 * earlier canonicalizer wrote (copy-checks.ts).
 *
 * Streams. pdf.js decodes a form, a pattern cell, a glyph, a font program,
 * an /Indexed lookup table, a function's samples, a CMap or an ICC profile
 * through whatever filters its dictionary names, leniently; PDFium decodes
 * the same bytes with zlib and its own LZW reader, which stop where pdf.js
 * reads on, and leaves a filter it does not know, or an image filter, to an
 * image decoder that is never run. So a stream that is not used only as an
 * image (`imagesUsedOnlyAsImages`) may name only the filters pdf-lib decodes
 * as pdf.js does, by their full names, and each of its stages must read
 * alike in both, in full: a Flate or LZW stage read twice, an ASCIIHex,
 * ASCII85 or RunLength stage in the form both end and skip alike
 * (strict-decode.ts).
 *
 * Inline images. Content is copied byte for byte, an inline image's data
 * with it, so that data is held to what an Image XObject's is: it decodes
 * as pdf.js decodes it, its Flate and LZW stages read alike in both, and it
 * holds every byte its dictionary sizes (pdf.js pads missing rows black,
 * PDFium white after some filters and in some colour spaces). And it ends
 * where PDFium ends it, which content-lexer.ts cannot tell for filtered
 * data or a colour space named through the resources (`checkInlineImage`).
 * One thing stays out of reach: where an inline image whose only filter is
 * an image filter (DCT, CCITT) ends in PDFium, which sizes it by running
 * that decoder and then takes the next `EI` it finds. Ghostscript writes
 * small pictures both ways, so they are accepted as pdf.js ends them, and
 * the two can still part: PDFium's JPEG decoder stops at the last row of
 * the picture, so a comment segment between that and the JPEG's end
 * marker that holds ` EI ` and operators is content to PDFium and part of
 * the image to pdf.js, which follows the markers to the end (seen with
 * both). Telling where each decoder stops takes reading the entropy-coded
 * data as it does, which is not done here.
 *
 * Worker-side: pdf-lib, node:zlib (through strict-decode.ts) and the
 * modules named above. No prisma, env, crypto, audit or logger imports, and
 * no file reads.
 */

import { PDFDict, PDFName, PDFRawStream, PDFStream, type PDFDocument, type PDFRef } from 'pdf-lib';
import { storedInlineDataEnds, type InlineImageRead } from './content-lexer';
import { PdfDecodeLimitError, chargePdfDecode, getPdfDecodeLimits, withPdfDecodeBudget } from './decode-limits';
import { ccittFault, dctFault } from './image-codec';
import { CopyContent, contentStreamsOf } from './page-content';
import { imagesUsedOnlyAsImages } from './pdfjs-content-check';
import { ResourceDrawError, decodedName, isPdfWhiteSpace } from './pdf-values';
import {
  componentCount, decodableStages, decodeStage, hasUnknownPngTag, predictedLength, stageReadsAlike, type DecodableStage,
} from './resource-check';
import { inflateToEnd } from './strict-decode';

const N = (name: string) => PDFName.of(name);
const IMAGE = N('Image');
const SUBTYPE = N('Subtype');
/** Image filters an inline image may end with (content-lexer.ts lets no other through). */
const INLINE_CODECS = new Set(['DCTDecode', 'CCITTFaxDecode']);


/**
 * Throws `ResourceDrawError` when a stream of `doc`, or an inline image in
 * its content, holds data pdf.js and PDFium would read differently (see the
 * module comment), and `PdfDecodeLimitError` past the decode limits: the
 * two checks below, one after the other.
 */
export async function assertStreamDataReadsAlike(doc: PDFDocument, content?: CopyContent): Promise<void> {
  await assertStreamsReadAlike(doc);
  await assertInlineImagesReadAlike(doc, content);
}

/** Twice the document total: one reading as pdf.js reads, one as PDFium does, which puts out no more. */
function bothReadings<T>(fn: () => Promise<T>): Promise<T> {
  const limits = getPdfDecodeLimits();
  return withPdfDecodeBudget(fn, { maxStreamBytes: limits.maxStreamBytes, maxTotalBytes: 2 * limits.maxTotalBytes });
}

/** The streams both viewers decode only as images: Image XObjects and their /Mask and /SMask streams, with no other use. */
function imageOnlyStreams(doc: PDFDocument): Set<PDFRawStream> {
  const images = new Map<PDFRawStream, PDFRef>();
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream) || object.dict.lookup(SUBTYPE) !== IMAGE) continue;
    images.set(object, ref);
    for (const key of ['Mask', 'SMask']) {
      const raw = object.dict.get(N(key));
      const mask = object.dict.lookup(N(key));
      if (mask instanceof PDFRawStream && raw !== mask && raw !== undefined) images.set(mask, raw as PDFRef);
    }
  }
  return imagesUsedOnlyAsImages(doc, images);
}

const decodeFailure = (what: string) => new ResourceDrawError(`${what} cannot be decoded as pdf.js decodes it`);
const readDifference = (what: string) => new ResourceDrawError(`${what} decodes differently in pdf.js and in other viewers`);

/** Decode one stage as pdf.js does; a failure that is not a decode limit refuses the copy. */
function decodedStage(doc: PDFDocument, stage: DecodableStage, data: Uint8Array, what: string): Uint8Array {
  try {
    return decodeStage(doc, stage, data);
  } catch (err) {
    if (err instanceof PdfDecodeLimitError) throw err;
    throw decodeFailure(what);
  }
}

/**
 * Every stream that is not only an image (see the module comment). Each is
 * decoded once as pdf.js reads it, under the limits every other decode is
 * held to, and its Flate and LZW stages once more as PDFium reads them: the
 * budget is twice the document total, so a copy is not refused here for a
 * size the other checks accept.
 */
export function assertStreamsReadAlike(doc: PDFDocument): Promise<void> {
  return bothReadings(async () => {
    const images = imageOnlyStreams(doc);
    for (const [, object] of doc.context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream) || images.has(object)) continue;
      const stages = decodableStages(doc, object.dict);
      if (!stages) throw new ResourceDrawError('A stream that is not an image names a filter viewers do not all decode alike');
      // No data is no data to every viewer, and stored bytes are read alike.
      if (object.contents.length === 0 || stages.length === 0) continue;
      let data = object.contents;
      for (const stage of stages) {
        const decoded = decodedStage(doc, stage, data, 'A stream\'s data');
        const reading = await stageReadsAlike(stage, data, decoded, true);
        chargePdfDecode(reading.bytes);
        if (!reading.alike) throw readDifference('A stream\'s data');
        data = decoded;
      }
    }
  });
}

/**
 * Every inline image in content (see the module comment). The content
 * streams are read through `content`: given the one the content checks
 * used (page-content.ts), none is decoded or lexed again to find its
 * images, and the budget here, twice the document total as for streams,
 * counts only the images' own data, read both ways.
 */
export function assertInlineImagesReadAlike(doc: PDFDocument, content: CopyContent = new CopyContent(doc)): Promise<void> {
  return bothReadings(async () => {
    for (const { target, resources } of contentStreamsOf(doc)) {
      const reading = content.reading(target);
      if (reading.kind === 'none') continue;
      if (reading.kind === 'undecodable') throw decodeFailure('A content stream');
      if (reading.kind === 'unreadable') throw new ResourceDrawError('A content stream cannot be read to its end');
      if (reading.facts.inlineImages.length === 0) continue;
      // Kept by `content` for this: content that holds inline images.
      const bytes = content.bytesOf(target);
      if (!(bytes instanceof Uint8Array)) throw decodeFailure('A content stream');
      for (const image of reading.facts.inlineImages) await checkInlineImage(doc, bytes, image, resources);
    }
  });
}

/** The components of the colour space `name` (the lexer's, decoded once) in `resources`, as an inline image names one. */
function namedComponents(doc: PDFDocument, resources: PDFDict | undefined, name: string): number {
  const spaces = resources?.lookup(N('ColorSpace'));
  const components = spaces instanceof PDFDict && !(spaces instanceof PDFStream) ? componentCount(doc, spaces.get(decodedName(name))) : undefined;
  if (components === undefined) {
    throw new ResourceDrawError('An inline image names a colour space its content stream\'s own resources do not hold');
  }
  return components;
}

/**
 * Where the encoded data of an inline image's first filter ends, counted
 * from the image's first data byte, or undefined when it does not end the
 * way both viewers end it. PDFium runs that one decoder over the rest of
 * the content stream and takes what it consumes: a zlib stream to its
 * checksum, LZW to its end-of-data code, ASCII85 to the first byte that is
 * neither a digit of it nor white space, ASCIIHex to the first `>`,
 * RunLength to its end-of-data byte. Data without its end mark runs on
 * into the operators after the image there, so the mark is required, in the
 * one spelling both read (`~>` with nothing between).
 */
function encodedEnd(filter: string, data: Uint8Array): number | undefined {
  if (filter === 'ASCIIHexDecode') {
    const end = data.indexOf(0x3e);
    return end < 0 ? undefined : end + 1;
  }
  if (filter === 'ASCII85Decode') {
    for (let i = 0; i < data.length; i++) {
      const c = data[i]!;
      if ((c >= 0x21 && c <= 0x75) || c === 0x7a || c === 0x0a || c === 0x0d || c === 0x20 || c === 0x09) continue;
      return c === 0x7e && data[i + 1] === 0x3e ? i + 2 : undefined;
    }
    return undefined;
  }
  if (filter === 'RunLengthDecode') {
    for (let i = 0; i < data.length;) {
      const run = data[i]!;
      if (run === 128) return i + 1;
      i += run < 128 ? run + 2 : 2;
    }
  }
  return undefined;
}

/**
 * An inline image's data must draw alike (see the module comment). `bytes`
 * is the content stream, `image` what content-lexer.ts read of it, which
 * has already held its dictionary, its filters' names and parameters, and
 * the `EI` after the data pdf.js takes, to the rules it can check alone.
 * Here:
 *
 *   - stored data in a colour space named through `resources` is exactly
 *     the bytes the dictionary sizes (`storedInlineDataEnds`);
 *   - filtered data ends where its first filter's encoding ends, with only
 *     white space between that and the `EI` (`encodedEnd`; for Flate and
 *     LZW, where the strict reading ends), so PDFium, which takes what its
 *     decoder consumes and then the next `EI`, ends the image at the same
 *     `EI` as pdf.js. A zlib stream must be whole and sound here: PDFium
 *     would read a broken one on into the content after the image;
 *   - each stage decodes as pdf.js decodes it, in full, a Flate or LZW
 *     stage to the same bytes as PDFium reads, and the last gives at least
 *     the bytes the dictionary sizes (through a predictor, the rows they
 *     are undone from, as for an Image XObject). What an image filter in
 *     the last place decodes is left to the viewers' decoders, the stages
 *     before it decoded in full; what it is handed is held to what an
 *     Image XObject's is (image-codec.ts).
 */
async function checkInlineImage(doc: PDFDocument, bytes: Uint8Array, image: InlineImageRead, resources: PDFDict | undefined): Promise<void> {
  const what = 'An inline image\'s data';
  const components = image.components ?? namedComponents(doc, resources, image.space!);
  const data = bytes.subarray(image.start, image.start + image.length);
  if (image.filters.length === 0) {
    if (!storedInlineDataEnds(bytes, image, components)) throw new ResourceDrawError(`${what} is not the bytes its dictionary sizes`);
    return;
  }
  const codec = INLINE_CODECS.has(image.filters[image.filters.length - 1]!);
  const stages = (codec ? image.filters.slice(0, -1) : image.filters).map((name, i): DecodableStage => ({ name, early: image.early[i]! }));
  let current: Uint8Array = data;
  for (const [i, stage] of stages.entries()) {
    const decoded = decodedStage(doc, stage, current, what);
    let end: number | undefined;
    if (i === 0 && stage.name === 'FlateDecode') {
      // PDFium inflates from the image's first byte to the end of the
      // zlib stream, whatever follows; that must be what pdf.js decoded.
      const inflated = inflateToEnd(bytes.subarray(image.start), Math.max(1, decoded.length));
      chargePdfDecode(decoded.length);
      if (!inflated || Buffer.compare(inflated.out, decoded) !== 0) throw readDifference(what);
      end = inflated.consumed;
    } else {
      const reading = await stageReadsAlike(stage, current, decoded, true);
      chargePdfDecode(reading.bytes);
      if (!reading.alike) throw readDifference(what);
      end = i > 0 ? undefined : stage.name === 'LZWDecode' ? reading.consumed : encodedEnd(stage.name, current);
    }
    if (i === 0) {
      const ends = end !== undefined && end <= data.length && data.subarray(end).every(isPdfWhiteSpace);
      if (!ends) throw new ResourceDrawError(`${what} does not end where its encoding does`);
    }
    current = decoded;
  }
  if (codec) {
    // What the image filter is handed: held to what an Image XObject's is (image-codec.ts).
    const described = { width: image.width, height: image.height, mask: image.mask, bits: image.bits, components };
    const params = image.codecParams ?? new Map<string, number | boolean | null>();
    const fault = image.filters[image.filters.length - 1] === 'DCTDecode'
      ? dctFault(described, params.get('ColorTransform'), current) : ccittFault(described, params, current);
    if (fault) throw new ResourceDrawError(fault);
    return;
  }
  // The last stage's output is the image's bytes, or with a predictor the
  // rows those are undone from, each PNG row under a tag pdf.js knows.
  const size = Math.ceil((image.width * components * image.bits) / 8) * image.height;
  const row = image.predictor?.png ? image.predictor.row : undefined;
  const need = row === undefined ? size : predictedLength(size, row);
  if (current.length < need) throw new ResourceDrawError('An inline image has less data than its dictionary sizes');
  if (row !== undefined && hasUnknownPngTag(current.subarray(0, need), row)) {
    throw new ResourceDrawError('An inline image\'s PNG predictor row has an unknown tag');
  }
}
