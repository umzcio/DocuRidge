/**
 * The data of a canonical copy's streams, read as pdf.js (the signer's
 * view) reads it and as PDFium (Chrome, Edge) does, wherever the two can be
 * told apart without drawing: every stream that is not only an image.
 * Image XObjects have their own check (`assertImagesDecodeAlike`,
 * resource-check.ts), which this one stands beside: both run when a copy is
 * made, and at seal time on a copy an earlier canonicalizer wrote.
 *
 * pdf.js decodes a form, a pattern cell, a glyph, a font program, an
 * /Indexed lookup table, a function's samples, a CMap or an ICC profile
 * through whatever filters its dictionary names, leniently; PDFium decodes
 * the same bytes with zlib and its own LZW reader, which stop where pdf.js
 * reads on, and leaves a filter it does not know, or an image filter, to an
 * image decoder that is never run. So a stream that is not used only as an
 * image (`imagesUsedOnlyAsImages`) may name only the filters pdf-lib decodes
 * as pdf.js does, by their full names, and each of its Flate and LZW stages
 * must read alike in both, in full (strict-decode.ts).
 *
 * Worker-side: pdf-lib, node:zlib (through strict-decode.ts) and the
 * modules named above. No prisma, env, crypto, audit or logger imports, and
 * no file reads.
 */

import { PDFName, PDFRawStream, type PDFDocument, type PDFRef } from 'pdf-lib';
import { PdfDecodeLimitError, chargePdfDecode, getPdfDecodeLimits, withPdfDecodeBudget } from './decode-limits';
import { imagesUsedOnlyAsImages } from './pdfjs-content-check';
import { ResourceDrawError, decodableStages, decodeStage, stageReadsAlike, type DecodableStage } from './resource-check';

const N = (name: string) => PDFName.of(name);
const IMAGE = N('Image');
const SUBTYPE = N('Subtype');
/** Filters whose data is read twice. */
const STRICT_FILTERS = new Set(['FlateDecode', 'LZWDecode']);

/**
 * Throws `ResourceDrawError` when a stream of `doc` holds data pdf.js and
 * PDFium would read differently (see the module comment), and
 * `PdfDecodeLimitError` past the decode limits. Every stream is decoded once
 * as pdf.js reads it, under the limits every other decode is held to, and
 * its Flate and LZW stages once more as PDFium reads them, which puts out
 * no more: the budget is twice the document total, so a copy that passed
 * the other checks is not refused for its size here.
 */
export async function assertStreamDataReadsAlike(doc: PDFDocument): Promise<void> {
  const limits = getPdfDecodeLimits();
  const twice = { maxStreamBytes: limits.maxStreamBytes, maxTotalBytes: 2 * limits.maxTotalBytes };
  await withPdfDecodeBudget(() => assertStreamsReadAlike(doc), twice);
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

async function assertStreamsReadAlike(doc: PDFDocument): Promise<void> {
  const images = imageOnlyStreams(doc);
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream) || images.has(object)) continue;
    const stages = decodableStages(doc, object.dict);
    if (!stages) throw new ResourceDrawError('A stream that is not an image names a filter viewers do not all decode alike');
    // No data is no data to every viewer, and no stage to read twice is nothing to compare.
    if (object.contents.length === 0 || !stages.some((stage) => STRICT_FILTERS.has(stage.name))) continue;
    let data = object.contents;
    for (const stage of stages) {
      const decoded = decodedStage(doc, stage, data, 'A stream\'s data');
      const reading = await stageReadsAlike(stage, data, decoded, true);
      chargePdfDecode(reading.bytes);
      if (!reading.alike) throw readDifference('A stream\'s data');
      data = decoded;
    }
  }
}
