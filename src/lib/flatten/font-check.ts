/**
 * The flattener's font rule: a PDF that draws text in a font it does not
 * embed is refused, unless PDFium draws that font with one of its own faces
 * for the 14 standard fonts (Helvetica, Times, Courier in their four styles,
 * Symbol, ZapfDingbats).
 *
 * The WebAssembly build has no system fonts. For any other font a PDF names
 * without embedding it, PDFium draws a stand-in (a multiple-master face that
 * only approximates the width and weight) or, for CJK fonts, nothing at all,
 * so the copy would not show the text as its author set it.
 *
 * The rule is decided by the face PDFium actually loads, not by the name the
 * PDF gives: the font data PDFium reports for a font it does not embed is
 * the face it substitutes, and that must be one of the 14 standard faces of
 * this build (`standardFaces`, measured from the build itself, so an upgrade
 * cannot silently change the answer). Names PDFium maps to a standard face
 * are therefore accepted as drawn: Arial and Arial MT as Helvetica, Times
 * New Roman as Times, Courier New as Courier, in every style, whether the
 * font is declared Type1 or TrueType; these draw pixel for pixel as the
 * standard font does (font-check.test.ts). Calibri, Verdana, Garamond and
 * the like are refused. A font whose embedded program PDFium cannot load is
 * reported by PDFium as not embedded, and is held to the same rule.
 *
 * Where fonts are looked for, as PDFium lays them out after loading the
 * page and its form:
 *   - every text object of the page content, and of every Form XObject it
 *     draws, at any depth;
 *   - every text object in the normal appearance of each annotation PDFium
 *     shows (not Hidden, not NoView), form widgets included, after the form
 *     environment has made any appearance the form asked it to make;
 *   - everything PDFium's API does not reach (Type3 glyphs, which may take
 *     the page's fonts; tiling pattern cells; soft-mask groups) and
 *     composite fonts, by their dictionaries: every font the file holds is
 *     checked with pdf-lib as well (document-scan.ts).
 * Invisible text (render mode 3, as an OCR text layer is written) draws
 * nothing and is not held to the rule.
 */

import { createHash } from 'node:crypto';
import type { Pdfium } from './pdfium';

/** The 14 standard fonts, by their PDF names. */
export const STANDARD_FONT_NAMES = [
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Symbol', 'ZapfDingbats',
] as const;

const FPDF_PAGEOBJ_TEXT = 1;
const FPDF_PAGEOBJ_FORM = 5;
const FPDF_TEXTRENDERMODE_INVISIBLE = 3;
const FPDF_ANNOT_FLAG_HIDDEN = 1 << 1;
const FPDF_ANNOT_FLAG_NOVIEW = 1 << 5;

/** A font the rule refuses, by the name the PDF gives it (sanitised by the parent before it is shown). */
export class UnembeddedFontError extends Error {
  constructor(readonly fontName: string) {
    super(`The PDF uses a font it does not embed: ${fontName}`);
    this.name = 'UnembeddedFontError';
  }
}

/** More page objects than the walk will visit for one document. */
export class FontWalkLimitError extends Error {
  constructor(readonly limit: number) {
    super(`The PDF's pages hold more than ${limit} objects`);
    this.name = 'FontWalkLimitError';
  }
}

/** The faces PDFium draws the standard fonts with, by sha256 and by length (a cheap first test). */
export interface StandardFaces {
  hashes: Set<string>;
  lengths: Set<number>;
}

/** Copy `length` bytes out of the module's memory at `pointer`. */
function readBytes(pdfium: Pdfium, pointer: number, length: number): Uint8Array {
  return pdfium.heap().slice(pointer, pointer + length);
}

/** The font data PDFium uses for `font`: its embedded program, or the face it substituted. */
function fontData(pdfium: Pdfium, font: number): Uint8Array {
  const out = pdfium._malloc(4);
  if (!out) throw new Error('PDFium could not allocate');
  try {
    if (!pdfium._FPDFFont_GetFontData(font, 0, 0, out)) return new Uint8Array(0);
    const length = new DataView(pdfium.heap().buffer).getUint32(out, true);
    if (length === 0) return new Uint8Array(0);
    const buffer = pdfium._malloc(length);
    if (!buffer) throw new Error('PDFium could not allocate');
    try {
      if (!pdfium._FPDFFont_GetFontData(font, buffer, length, out)) return new Uint8Array(0);
      return readBytes(pdfium, buffer, length);
    } finally {
      pdfium._free(buffer);
    }
  } finally {
    pdfium._free(out);
  }
}

function fontDataLength(pdfium: Pdfium, font: number): number {
  const out = pdfium._malloc(4);
  if (!out) throw new Error('PDFium could not allocate');
  try {
    if (!pdfium._FPDFFont_GetFontData(font, 0, 0, out)) return 0;
    return new DataView(pdfium.heap().buffer).getUint32(out, true);
  } finally {
    pdfium._free(out);
  }
}

/** The name the PDF gives `font` (its /BaseFont), as Latin-1, at most 127 bytes. */
export function fontName(pdfium: Pdfium, font: number): string {
  const size = 128;
  const buffer = pdfium._malloc(size);
  if (!buffer) throw new Error('PDFium could not allocate');
  try {
    const length = pdfium._FPDFFont_GetBaseFontName(font, buffer, size);
    if (length <= 1) return '';
    return Buffer.from(readBytes(pdfium, buffer, Math.min(length, size) - 1)).toString('latin1');
  } finally {
    pdfium._free(buffer);
  }
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * Measure the faces this PDFium build draws the 14 standard fonts with: a
 * one-page PDF that shows a character in each, not embedded, loaded and
 * walked like any upload. The document is the module's own, so the answer
 * is the build's.
 */
export function standardFaces(pdfium: Pdfium): StandardFaces {
  const fonts = STANDARD_FONT_NAMES.map((name, i) => `/F${i} << /Type /Font /Subtype /Type1 /BaseFont /${name} >>`).join(' ');
  const content = STANDARD_FONT_NAMES.map((_, i) => `BT /F${i} 12 Tf 10 ${10 + i * 14} Td (a) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 220] /Resources << /Font << ${fonts} >> >> /Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.7\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  const bytes = Buffer.from(pdf, 'latin1');
  const pointer = pdfium._malloc(bytes.length);
  if (!pointer) throw new Error('PDFium could not allocate');
  pdfium.heap().set(bytes, pointer);
  const doc = pdfium._FPDF_LoadMemDocument64(pointer, bytes.length, 0);
  if (!doc) throw new Error('PDFium could not load its standard-font sample');
  const faces: StandardFaces = { hashes: new Set(), lengths: new Set() };
  try {
    const page = pdfium._FPDF_LoadPage(doc, 0);
    if (!page) throw new Error('PDFium could not load its standard-font sample');
    try {
      const count = pdfium._FPDFPage_CountObjects(page);
      for (let i = 0; i < count; i++) {
        const object = pdfium._FPDFPage_GetObject(page, i);
        if (pdfium._FPDFPageObj_GetType(object) !== FPDF_PAGEOBJ_TEXT) continue;
        const data = fontData(pdfium, pdfium._FPDFTextObj_GetFont(object));
        if (data.length === 0) continue;
        faces.hashes.add(sha256(data));
        faces.lengths.add(data.length);
      }
    } finally {
      pdfium._FPDF_ClosePage(page);
    }
  } finally {
    pdfium._FPDF_CloseDocument(doc);
    pdfium._free(pointer);
  }
  // The 14 fonts are drawn with fewer faces than 14 only if the build maps
  // two of them to one face; none at all means the measure failed.
  if (faces.hashes.size === 0) throw new Error('PDFium reported no standard font faces');
  return faces;
}

/**
 * Checks the fonts of one document's pages against the rule. One per
 * document: it counts the objects visited, across pages, against
 * `maxObjects`.
 */
export class FontCheck {
  private visited = 0;
  /** Verdicts by font handle, for the page being checked (handles may be reused once it is closed). */
  private verdicts = new Map<number, 'ok' | 'type3' | string>();
  /** Some page drew text in a Type3 font, whose own resources PDFium does not expose. */
  type3 = false;
  /** The names of fonts PDFium showed text in, visibly and invisibly (render mode 3), across pages. */
  readonly visibleNames = new Set<string>();
  readonly invisibleNames = new Set<string>();
  private names = new Map<number, string>();

  /** Fonts PDFium drew only invisible text in (an OCR layer): the document scan does not hold them to the rule. */
  invisibleOnly(): Set<string> {
    return new Set([...this.invisibleNames].filter((name) => !this.visibleNames.has(name)));
  }

  private nameOf(font: number): string {
    let name = this.names.get(font);
    if (name === undefined) this.names.set(font, (name = fontName(this.pdfium, font)));
    return name;
  }

  constructor(
    private readonly pdfium: Pdfium,
    private readonly faces: StandardFaces,
    private readonly maxObjects: number,
  ) {}

  private count(): void {
    if (++this.visited > this.maxObjects) throw new FontWalkLimitError(this.maxObjects);
  }

  private verdict(font: number): 'ok' | 'type3' | string {
    const known = this.verdicts.get(font);
    if (known !== undefined) return known;
    const p = this.pdfium;
    let verdict: 'ok' | 'type3' | string;
    if (p._FPDFFont_GetIsEmbedded(font)) {
      // A Type3 font is "embedded" (its glyphs are content streams) and has no font program.
      verdict = fontDataLength(p, font) === 0 ? 'type3' : 'ok';
    } else {
      const length = fontDataLength(p, font);
      verdict = this.faces.lengths.has(length) && this.faces.hashes.has(sha256(fontData(p, font)))
        ? 'ok'
        : fontName(p, font) || '(unnamed font)';
    }
    this.verdicts.set(font, verdict);
    return verdict;
  }

  private visit(object: number): void {
    this.count();
    const p = this.pdfium;
    const type = p._FPDFPageObj_GetType(object);
    if (type === FPDF_PAGEOBJ_TEXT) {
      const font = p._FPDFTextObj_GetFont(object);
      if (!font) return;
      if (p._FPDFTextObj_GetTextRenderMode(object) === FPDF_TEXTRENDERMODE_INVISIBLE) {
        this.invisibleNames.add(this.nameOf(font));
        return;
      }
      this.visibleNames.add(this.nameOf(font));
      const verdict = this.verdict(font);
      if (verdict === 'type3') this.type3 = true;
      else if (verdict !== 'ok') throw new UnembeddedFontError(verdict);
    } else if (type === FPDF_PAGEOBJ_FORM) {
      const n = p._FPDFFormObj_CountObjects(object);
      for (let i = 0; i < n; i++) this.visit(p._FPDFFormObj_GetObject(object, i));
    }
  }

  /** Check one loaded page (after FORM_OnAfterLoadPage): throws UnembeddedFontError or FontWalkLimitError. */
  checkPage(page: number): void {
    const p = this.pdfium;
    this.verdicts.clear();
    this.names.clear();
    const objects = p._FPDFPage_CountObjects(page);
    for (let i = 0; i < objects; i++) this.visit(p._FPDFPage_GetObject(page, i));
    const annots = p._FPDFPage_GetAnnotCount(page);
    for (let i = 0; i < annots; i++) {
      this.count();
      const annot = p._FPDFPage_GetAnnot(page, i);
      if (!annot) continue;
      try {
        if (p._FPDFAnnot_GetFlags(annot) & (FPDF_ANNOT_FLAG_HIDDEN | FPDF_ANNOT_FLAG_NOVIEW)) continue;
        const n = p._FPDFAnnot_GetObjectCount(annot);
        for (let j = 0; j < n; j++) this.visit(p._FPDFAnnot_GetObject(annot, j));
      } finally {
        p._FPDFPage_CloseAnnot(annot);
      }
    }
  }
}
