/**
 * The resources a tiling pattern's cell runs against, which pdf.js (the
 * signer's view) and PDFium (Chrome, Edge) choose differently, for
 * resource-check.ts.
 *
 * pdf.js runs a cell against the pattern's own /Resources merged with those
 * of the content that set the pattern (`handleTilingType`, `Dict.merge`):
 * every category the pattern's own dictionary lacks (/XObject, /ExtGState,
 * /Font, ...) is taken whole from the page or form, and with no /Resources
 * of its own the cell runs against the caller's alone. PDFium gives the
 * cell the pattern's own /Resources and nothing else, so a name the cell
 * finds only through the page draws in pdf.js and is skipped in PDFium: a
 * cell that runs `/W Do`, with `/W` a white form only the page lists, hides
 * what is under the pattern from the signer alone.
 *
 * So every category a cell's operators name something in must be a
 * dictionary in the pattern's own /Resources; pdf.js then reads that one
 * too, and a name it lacks is missing to both. What the cell can run
 * against the same merged resources counts as the cell's: a Form XObject
 * without /Resources of its own that the pattern's /XObject lists, and the
 * glyphs of a Type3 font without /Resources that its /Font lists.
 *
 * Worker-side: pdf-lib, content-lexer.ts and decode-limits.ts only. No
 * prisma, env, crypto, audit or logger imports, and no file reads.
 */

import {
  PDFContentStream, PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { resourceCategoriesUsed, type ResourceCategory } from './content-lexer';
import { PdfDecodeLimitError, usesPredictor } from './decode-limits';

const N = (name: string) => PDFName.of(name);
const RESOURCES = N('Resources');

const isPlainDict = (value: unknown): value is PDFDict => value instanceof PDFDict && !(value instanceof PDFStream);

/** The categories each content stream names, once it has been read: undefined for one that cannot be. */
export type CategoryCache = Map<PDFStream, Set<ResourceCategory> | undefined>;

/** The categories `stream`'s content names, or undefined when it cannot be decoded or read as pdf.js does. */
function categoriesOf(doc: PDFDocument, stream: PDFStream, cache: CategoryCache): Set<ResourceCategory> | undefined {
  if (cache.has(stream)) return cache.get(stream);
  let categories: Set<ResourceCategory> | undefined;
  try {
    if (stream instanceof PDFRawStream) {
      if (!usesPredictor(doc, stream)) categories = resourceCategoriesUsed(decodePDFRawStream(stream).decode());
    } else if (stream instanceof PDFContentStream) {
      categories = resourceCategoriesUsed(stream.getUnencodedContents());
    }
  } catch (err) {
    if (err instanceof PdfDecodeLimitError) throw err;
  }
  cache.set(stream, categories);
  return categories;
}

/**
 * What is wrong with the resources the tiling pattern `cell` runs against,
 * or undefined when pdf.js and PDFium resolve every name its content uses
 * in the same dictionary (see the module comment). `cache` is shared by the
 * patterns of one document, so a stream several of them reach is read once.
 * Decodes the cell and what it counts with it: run it under a decode budget.
 */
export function tilingCellResourceFault(doc: PDFDocument, cell: PDFStream, cache: CategoryCache): string | undefined {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const unreadable = 'A tiling pattern\'s cell cannot be read as pdf.js reads it';
  const own = resolve(cell.dict.get(RESOURCES));
  // The cell, and the streams pdf.js runs against the cell's merged
  // resources because they have none of their own.
  const streams: PDFStream[] = [cell];
  if (isPlainDict(own)) {
    const xobjects = resolve(own.get(N('XObject')));
    for (const value of isPlainDict(xobjects) ? xobjects.values() : []) {
      const form = resolve(value);
      if (form instanceof PDFStream && resolve(form.dict.get(N('Subtype'))) === N('Form') && !isPlainDict(resolve(form.dict.get(RESOURCES)))) {
        streams.push(form);
      }
    }
    const fonts = resolve(own.get(N('Font')));
    for (const value of isPlainDict(fonts) ? fonts.values() : []) {
      const font = resolve(value);
      const glyphs = font instanceof PDFDict ? resolve(font.get(N('CharProcs'))) : undefined;
      if (!isPlainDict(glyphs) || isPlainDict(resolve((font as PDFDict).get(RESOURCES)))) continue;
      for (const glyph of glyphs.values()) {
        const procedure = resolve(glyph);
        if (procedure instanceof PDFStream) streams.push(procedure);
      }
    }
  }
  const used = new Set<ResourceCategory>();
  for (const stream of streams) {
    const categories = categoriesOf(doc, stream, cache);
    if (!categories) return unreadable;
    for (const category of categories) used.add(category);
  }
  if (used.size === 0) return undefined;
  if (!isPlainDict(own)) return 'A tiling pattern\'s cell names resources, but the pattern has no /Resources dictionary of its own';
  for (const category of used) {
    if (!isPlainDict(resolve(own.get(N(category))))) {
      return `A tiling pattern's cell names /${category} resources that the pattern's own /Resources does not hold`;
    }
  }
  return undefined;
}
