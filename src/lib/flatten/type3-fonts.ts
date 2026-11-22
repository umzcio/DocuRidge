/**
 * The font rule (font-check.ts) inside Type3 glyphs. A Type3 glyph is a
 * content stream run against the font's own /Resources, and PDFium's API
 * does not reach those. So when PDFium reports that a page draws text in a
 * Type3 font, the document is read here with pdf-lib, under the same parse
 * and decode ceilings as every other upload read, and every font reachable
 * from any Type3 font's resources (through Form XObjects and nested Type3
 * fonts too) must embed its program or be a standard font by name.
 *
 * By name, because these fonts are not PDFium's to report: the 14 standard
 * names, with or without a subset prefix, and the Arial, Times New Roman and
 * Courier New names PDFium draws with the standard faces (font-check.ts).
 * Every Type3 font in the file is checked, used or not: pdf-lib cannot tell
 * which of them PDFium loaded.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFStream, type PDFObject } from 'pdf-lib';
import { withPdfDecodeBudget } from '../pdf/decode-limits';
import { assertParseObjectCeiling, getParseObjectCeiling, withParseObjectCeiling } from '../pdf/object-ceiling';
import { STANDARD_FONT_NAMES, UnembeddedFontError } from './font-check';

/** The names PDFium draws with a standard face (its alternate-name table, as far as it reaches these three families). */
const STANDARD_ALIAS = /^(?:Arial|ArialMT|TimesNewRoman|TimesNewRomanPS|TimesNewRomanPSMT|CourierNew|CourierNewPS|CourierNewPSMT)(?:[-,](?:Bold|Italic|BoldItalic|BoldMT|ItalicMT|BoldItalicMT))?$/;

/** A font name drawn with a standard face whether or not the font is embedded. */
export function isStandardFontName(name: string): boolean {
  const bare = name.replace(/^[A-Z]{6}\+/, '');
  return (STANDARD_FONT_NAMES as readonly string[]).includes(bare) || STANDARD_ALIAS.test(bare);
}

/** Reading the document stopped at a parse or decode ceiling, or could not be done. */
export class Type3ReadError extends Error {
  constructor(override readonly cause: unknown) {
    super('The PDF could not be read to check the fonts its Type3 glyphs use');
    this.name = 'Type3ReadError';
  }
}

function dictOf(doc: PDFDocument, value: PDFObject | undefined): PDFDict | undefined {
  const object = value instanceof PDFRef ? doc.context.lookup(value) : value;
  if (object instanceof PDFStream) return object.dict;
  return object instanceof PDFDict ? object : undefined;
}

function nameOf(dict: PDFDict, key: string): string | undefined {
  const value = dict.get(PDFName.of(key));
  return value instanceof PDFName ? value.decodeText() : undefined;
}

/** Whether a font dictionary carries its program (for a Type0 font, its descendant does). */
function embedsProgram(doc: PDFDocument, font: PDFDict): boolean {
  let subject = font;
  if (nameOf(font, 'Subtype') === 'Type0') {
    const kids = doc.context.lookup(font.get(PDFName.of('DescendantFonts')));
    const kid = kids instanceof PDFArray && kids.size() > 0 ? dictOf(doc, kids.get(0)) : undefined;
    if (!kid) return false;
    subject = kid;
  }
  const descriptor = dictOf(doc, subject.get(PDFName.of('FontDescriptor')));
  if (!descriptor) return false;
  return ['FontFile', 'FontFile2', 'FontFile3'].some((key) => doc.context.lookup(descriptor.get(PDFName.of(key))) instanceof PDFStream);
}

/**
 * Throws UnembeddedFontError for the first font reachable from a Type3
 * font's resources that breaks the rule, Type3ReadError when the file cannot
 * be read for this (refused as unreadable: its fonts cannot be checked).
 */
export async function checkType3Fonts(bytes: Uint8Array): Promise<void> {
  let doc: PDFDocument;
  try {
    const max = getParseObjectCeiling();
    assertParseObjectCeiling(bytes, max);
    doc = await withPdfDecodeBudget(() =>
      withParseObjectCeiling(() => PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }), max),
    );
  } catch (err) {
    throw new Type3ReadError(err);
  }

  const seen = new Set<PDFDict>();
  const checkFont = (font: PDFDict): void => {
    if (seen.has(font)) return;
    seen.add(font);
    if (nameOf(font, 'Subtype') === 'Type3') {
      checkResources(dictOf(doc, font.get(PDFName.of('Resources'))));
      return;
    }
    if (embedsProgram(doc, font)) return;
    const name = nameOf(font, 'BaseFont') ?? '';
    if (!isStandardFontName(name)) throw new UnembeddedFontError(name || '(unnamed font)');
  };
  const checkResources = (resources: PDFDict | undefined): void => {
    if (!resources || seen.has(resources)) return;
    seen.add(resources);
    const fonts = dictOf(doc, resources.get(PDFName.of('Font')));
    for (const [, value] of fonts?.entries() ?? []) {
      const font = dictOf(doc, value);
      if (font) checkFont(font);
    }
    const xobjects = dictOf(doc, resources.get(PDFName.of('XObject')));
    for (const [, value] of xobjects?.entries() ?? []) {
      const xobject = dictOf(doc, value);
      if (xobject && nameOf(xobject, 'Subtype') === 'Form') checkResources(dictOf(doc, xobject.get(PDFName.of('Resources'))));
    }
  };

  const isType3 = (dict: PDFDict) => nameOf(dict, 'Subtype') === 'Type3';
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    const dict = object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : undefined;
    if (!dict) continue;
    if (isType3(dict)) checkFont(dict);
    // A Type3 font written directly inside a resource dictionary's /Font.
    const fonts = dict.get(PDFName.of('Font'));
    if (fonts instanceof PDFDict) {
      for (const [, value] of fonts.entries()) {
        if (value instanceof PDFDict && isType3(value)) checkFont(value);
      }
    }
  }
}
