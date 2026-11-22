/**
 * What the flattener checks with pdf-lib, beside PDFium: every font the file
 * holds, wherever content may use it, and every page's /UserUnit.
 *
 * PDFium's API reaches the text objects of a page, of the Form XObjects it
 * draws and of annotation appearances (font-check.ts), but not the content
 * PDFium runs elsewhere: a tiling pattern's cell, a soft mask's group, a
 * Type3 glyph (which, with no /Resources of its own, takes fonts from the
 * page's). So the whole file is read here, under the same parse and decode
 * ceilings as every other upload read, and every font dictionary reachable
 * from the catalog through any /Font resource map (page, form, pattern,
 * Type3 and soft-mask resources, annotation appearances, the form's /DR)
 * is held to the font rule, used or not: pdf-lib cannot tell which PDFium
 * loads, and a file that names a font no one draws is rare.
 *
 * The rule, by the dictionary, since PDFium is not asked here:
 *   - a simple font that embeds its program (FontFile, FontFile2,
 *     FontFile3) passes (PDFium's walk refuses one whose program it cannot
 *     load, where text is drawn on a page);
 *   - a simple font without one passes only under a name PDFium draws with
 *     a standard face: the 14 standard names (Symbol and ZapfDingbats only
 *     as Type1: as TrueType PDFium draws a stand-in), with or without a
 *     subset prefix, and Arial, Times New Roman and Courier New, in their
 *     styles;
 *   - a composite (Type0) font must embed its descendant's program. One
 *     that does not is refused whatever its name: PDFium draws CJK fonts it
 *     does not have as nothing, and an Identity-H font named ArialMT with
 *     glyph ids for Arial's own program as garbage, from the Helvetica face.
 *
 * Not held to the rule: a font PDFium drew only invisible text in, on the
 * pages it walked (render mode 3, an OCR layer; `invisibleOnly`), and what
 * only a Hidden or NoView annotation's appearance reaches, which PDFium
 * does not show.
 *
 * A page with a /UserUnit other than 1 is reported: PDFium draws pages at
 * their size in points and ignores it, other viewers scale the page by it.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFStream, type PDFObject } from 'pdf-lib';
import { PdfDecodeLimitError, withPdfDecodeBudget } from '../pdf/decode-limits';
import { PdfComplexityError } from '../pdf/seal-limits';
import { assertParseObjectCeiling, getParseObjectCeiling, withParseObjectCeiling } from '../pdf/object-ceiling';
import { STANDARD_FONT_NAMES } from './font-check';

/** The names PDFium draws with a standard face (its alternate-name table, as far as it reaches these three families). */
const STANDARD_ALIAS = /^(?:Arial|ArialMT|TimesNewRoman|TimesNewRomanPS|TimesNewRomanPSMT|CourierNew|CourierNewPS|CourierNewPSMT)(?:[-,](?:Bold|Italic|BoldItalic|BoldMT|ItalicMT|BoldItalicMT))?$/;
const TYPE1_ONLY = new Set(['Symbol', 'ZapfDingbats']);

/** A simple font name drawn with a standard face whether or not the font is embedded. */
export function isStandardFontName(name: string, subtype = 'Type1'): boolean {
  const bare = name.replace(/^[A-Z]{6}\+/, '');
  if (TYPE1_ONLY.has(bare)) return subtype === 'Type1';
  return (STANDARD_FONT_NAMES as readonly string[]).includes(bare) || STANDARD_ALIAS.test(bare);
}

/** Reading the document stopped at a parse or decode ceiling, or could not be done. */
export class DocumentScanError extends Error {
  constructor(override readonly cause: unknown) {
    super('The PDF could not be read to check its fonts and page sizes');
    this.name = 'DocumentScanError';
  }
}

export interface DocumentScan {
  /** The first font that breaks the rule, by its name, if any. */
  unembeddedFont?: string;
  /** Some page has a /UserUnit other than 1. */
  userUnit: boolean;
}

/** Objects the walk visits at most; past it the file is too complex to check. */
export const SCAN_MAX_OBJECTS = 2_000_000;

/** More objects reachable than the scan visits, or a parse or decode ceiling met while reading. */
export class DocumentScanLimitError extends Error {
  constructor() {
    super(`The PDF is past a parse or decode ceiling, or reaches more than ${SCAN_MAX_OBJECTS} objects`);
    this.name = 'DocumentScanLimitError';
  }
}

function nameOf(dict: PDFDict, key: string): string | undefined {
  const value = dict.get(PDFName.of(key));
  return value instanceof PDFName ? value.decodeText() : undefined;
}

/**
 * Read `bytes` with pdf-lib and walk everything reachable from its catalog.
 * Throws DocumentScanError when the file cannot be read (refused as
 * unreadable: its fonts cannot be checked), DocumentScanLimitError past a
 * parse or decode ceiling or SCAN_MAX_OBJECTS (too complex).
 */
export async function scanDocument(
  bytes: Uint8Array,
  options: { invisibleOnly?: ReadonlySet<string> } = {},
): Promise<DocumentScan> {
  const exempt = options.invisibleOnly ?? new Set<string>();
  let doc: PDFDocument;
  try {
    const max = getParseObjectCeiling();
    assertParseObjectCeiling(bytes, max);
    doc = await withPdfDecodeBudget(() =>
      withParseObjectCeiling(() => PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }), max),
    );
  } catch (err) {
    // Past a parse or decode ceiling (a decompression bomb in an object stream): too complex, not unreadable.
    if (err instanceof PdfDecodeLimitError || err instanceof PdfComplexityError) throw new DocumentScanLimitError();
    throw new DocumentScanError(err);
  }
  const { context } = doc;
  const resolve = (value: PDFObject | undefined): PDFObject | undefined => (value instanceof PDFRef ? context.lookup(value) : value);
  const dictOf = (value: PDFObject | undefined): PDFDict | undefined => {
    const object = resolve(value);
    if (object instanceof PDFStream) return object.dict;
    return object instanceof PDFDict ? object : undefined;
  };
  const embedsProgram = (font: PDFDict): boolean => {
    const descriptor = dictOf(font.get(PDFName.of('FontDescriptor')));
    if (!descriptor) return false;
    return ['FontFile', 'FontFile2', 'FontFile3'].some((key) => resolve(descriptor.get(PDFName.of(key))) instanceof PDFStream);
  };

  const result: DocumentScan = { userUnit: false };
  const checkFont = (font: PDFDict): void => {
    if (result.unembeddedFont !== undefined) return;
    const subtype = nameOf(font, 'Subtype');
    const name = nameOf(font, 'BaseFont') ?? '';
    if (subtype === 'Type3') return; // its glyphs are content, walked like any other
    if (name && exempt.has(name)) return;
    if (subtype === 'Type0') {
      const kids = resolve(font.get(PDFName.of('DescendantFonts')));
      const kid = kids instanceof PDFArray && kids.size() > 0 ? dictOf(kids.get(0)) : undefined;
      if (!kid || !embedsProgram(kid)) result.unembeddedFont = name || '(unnamed font)';
      return;
    }
    if (embedsProgram(font)) return;
    if (!isStandardFontName(name, subtype ?? 'Type1')) result.unembeddedFont = name || '(unnamed font)';
  };

  const seen = new Set<PDFObject>();
  const pending: Array<PDFObject | undefined> = [context.trailerInfo.Root];
  let visited = 0;
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === undefined) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    const object = resolve(value);
    if (object === undefined || (object !== value && seen.has(object))) continue;
    seen.add(object);
    if (++visited > SCAN_MAX_OBJECTS) throw new DocumentScanLimitError();
    if (object instanceof PDFArray) {
      for (let i = 0; i < object.size(); i++) pending.push(object.get(i));
      continue;
    }
    const dict = object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : undefined;
    if (!dict) continue;
    const fonts = dictOf(dict.get(PDFName.of('Font')));
    if (fonts) for (const [, font] of fonts.entries()) {
      const fontDict = dictOf(font);
      if (fontDict) checkFont(fontDict);
    }
    // What PDFium does not show: a Hidden or NoView annotation's appearance.
    const flags = resolve(dict.get(PDFName.of('F')));
    if (dict.has(PDFName.of('Rect')) && dict.has(PDFName.of('Subtype')) && flags instanceof PDFNumber && (flags.asNumber() & (2 | 32))) continue;
    if (nameOf(dict, 'Type') === 'Page') {
      const unit = resolve(dict.get(PDFName.of('UserUnit')));
      if (unit !== undefined && !(unit instanceof PDFNumber && unit.asNumber() === 1)) result.userUnit = true;
    }
    for (const [key, entry] of dict.entries()) {
      // A page's /Parent leads back up the tree; everything below the catalog is reached from it.
      if (key !== PDFName.of('Parent')) pending.push(entry);
    }
  }
  return result;
}
