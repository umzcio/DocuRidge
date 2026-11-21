/**
 * The font rules of the pdf.js check (pdfjs-content-check.ts runs them
 * while it has each page's operator lists): what pdf.js draws for a glyph
 * must be what the embedded font program draws in the viewers built on
 * FreeType, and text that clips must have outlines to clip to.
 *
 * pdf.js never draws from an embedded font program as it is. It parses the
 * program, repairs it by its own rules and writes a new one, which the
 * signing page hands to the browser; PDFium (Chrome, Edge), poppler and
 * Ghostscript give the original bytes to FreeType. The two part silently:
 * pdf.js empties a CFF glyph that nests subroutines more than 10 deep, a
 * Type 1 glyph with an operator short of operands, a TrueType composite
 * whose contour count is below -1, a TrueType glyph whose `loca` range
 * another entry points into; FreeType draws all four. A signer would see
 * blank where the sealed file shows a clause. The canonical copy keeps font
 * programs byte for byte, so the difference cannot be removed, only
 * refused.
 *
 * Rule A, glyph by glyph. The check already runs pdf.js with
 * `disableFontFace`, which makes its worker send the outline of every glyph
 * a page shows (a `FontPath`, built from the program pdf.js rewrote). Each
 * is compared with the same glyph read from the original program the way
 * FreeType reads it (font-truetype.ts, font-cff.ts, font-type1.ts,
 * font-charstring.ts):
 *
 * - one drawn and the other empty, or control boxes more than
 *   GLYPH_BOX_TOLERANCE of an em apart on any side, refuses the copy
 *   (`font_glyph_differs`);
 * - so does a difference in what the two outlines fill (font-coverage.ts).
 *   A control box says where a glyph is, not which glyph it is: a
 *   charstring can be written so that pdf.js cuts a hole FreeType never
 *   reaches, inside one box. On real fonts the two outlines are the same
 *   segments, point for point, which is told first and is all most glyphs
 *   cost; any other pair may differ by GLYPH_AREA_TOLERANCE of an em
 *   square, measured exactly, and past that only by a sliver along its
 *   edges (GLYPH_SLIVER_WIDTH), never by more for a longer outline, unless
 *   the difference is proven to be pdf.js's reading of `flex1` and nothing
 *   else (GLYPH_FLEX1_AREA);
 * - a shown glyph that cannot be compared refuses it too
 *   (`font_glyph_unreadable`): its program is one the readers do not read
 *   as FreeType does, pdf.js built no outline for it, or the font cannot be
 *   traced to its program;
 * - a TrueType code pdf.js left without a glyph is accepted only when
 *   pdf.js emptied no glyph of that font that FreeType draws, since that
 *   is how its repair unmaps a code;
 * - and a code pdf.js has no glyph for, in any font, only when the glyph
 *   the program gives it in the other viewers has no outline. pdf.js draws
 *   nothing for such a code. That is right for a code mapped to an empty
 *   glyph (a space, which pdf.js unmaps in every TrueType font), but a
 *   code the program does not map at all gets glyph 0 from FreeType,
 *   which PDFium and poppler draw: the box of most TrueType fonts, or
 *   anything its author drew (`unmappedCodeDrawn`). The other way round,
 *   pdf.js draws the first glyph of a Type 1 program that has no `.notdef`
 *   for a code that names none, where FreeType draws an empty glyph of its
 *   own, so such a code is refused as well;
 * - and in a simple TrueType font, where each viewer finds a code's glyph
 *   through the `cmap` by rules of its own, the glyph PDFium finds
 *   (font-pdfium-glyph.ts) must be the one pdf.js drew, or one of the same
 *   outline, and for a code pdf.js has no glyph for, one with no outline;
 * - in a simple Type 1 or CFF font, where both find a glyph by the name
 *   the encoding gives the code, the name must be one name: PDFium reads
 *   /Encoding /MacExpertEncoding, given as a name, as /WinAnsiEncoding, so
 *   a code the two encodings name differently is refused. And where the
 *   program has no glyph of the name, so that pdf.js draws nothing, or
 *   the empty glyph 0, PDFium goes on to look the name's character up in
 *   the Unicode charmap FreeType makes of the glyph names (`uni0041`, or
 *   `A.alt`, is the letter A): no glyph with an outline may be named for
 *   that character (`glyphByCharacter`).
 *
 * The tolerances are fractions of an em, so each is held to the size a
 * glyph is shown at (GLYPH_TOLERANCE_SIZE): the walk follows the matrix
 * content is drawn through and the text matrix, and notes the largest size
 * each glyph comes to on the page, however large: a size that is followed
 * is not capped, so a difference under the tolerance at the largest size
 * a page holds is not passed at a million points.
 *
 * Only glyphs that are shown count, so a font pdf.js repairs elsewhere
 * stays accepted. So does one it falls back from altogether (it then has
 * no outlines to compare, and draws the text in a system font), except
 * where text is shown in it and the embedded program, read as FreeType
 * reads it, draws something for that text: the signer then reads the
 * text's characters in a system font, and PDFium draws the program's
 * glyphs, whatever they are (one byte of a TrueType `head` makes pdf.js
 * fall back from a program FreeType reads). Every distinct code shown in
 * the font is asked about, in whatever order and mode it was shown; a
 * font shown in more of them than are noted (MAX_FALLBACK_CODES) is
 * refused, not passed on the first. That the program draws
 * nothing has to be worked out, as for a loaded font: where it cannot be
 * (a program the readers do not read as FreeType does, a glyph PDFium's
 * lookup is not followed to, the readers' work spent), text a viewer
 * draws in the font is refused (`font_glyph_unreadable`), but for the two
 * such programs real tools embed (below, not covered). Only a file with
 * no bytes is taken for no font to any viewer: what FreeType opens is
 * whatever one of its drivers takes, which no list of headers settles,
 * so bytes the readers know no font by are a program that is not read.
 * A descriptor that names several font files is asked about each. And a
 * font file, or a /CIDToGIDMap, written under a /Predictor is not read
 * (`viewerBytes`): the viewers undo it and the decoder used here does
 * not, so a glyph shown through one cannot be compared, in any font.
 *
 * Where a TrueType glyph is drawn has one more term. FreeType, like every
 * TrueType rasterizer, moves an outline so that its left side bearing
 * (`hmtx`) is where the `xMin` of its header says it starts; Ghostscript
 * writes subsets where the two differ. The browser does the same with the
 * font pdf.js rewrote, so the two are compared as each viewer moves them.
 * But pdf.js draws text that clips, and text filled or stroked with a
 * pattern, from its own outline, which it does not move; a glyph shown that
 * way is compared unmoved, and so refused when its bearing would move it
 * further than the tolerance, or further on the page than
 * GLYPH_BEARING_SHIFT: a bearing a unit off is nothing at the size of
 * text, under a point in the largest heading, and fifty points at 50000.
 *
 * Which program a pdf.js font came from is asked of pdf.js itself. Its
 * font objects carry no reference to the PDF's, and their names
 * (`g_d0_f3`) number fonts in the order they were loaded. So one page is
 * appended to the bytes pdf.js is given, after the real ones and only
 * there: it sets every font dictionary of the file that embeds a program,
 * in a known order, and pdf.js answers with the name it gave each (it keeps
 * one translated font per dictionary, and per descriptor for dictionaries
 * it treats as one). The page is read after every real page, so it changes
 * nothing pdf.js does for them. Dictionaries pdf.js treats as one are drawn
 * with the encoding of the first it loaded, so they must be one font in
 * everything a viewer reads (`sameFontDictionary`).
 *
 * Rule B, text that clips. Text shown in a clipping mode (`Tr` 4 to 7)
 * clips what follows to its glyphs' outlines. pdf.js has outlines only for
 * a font whose embedded program it loaded. For one that is not embedded,
 * or that it fell back from, the signing page clips to nothing, where
 * PDFium, poppler and Ghostscript clip to a substitute font's glyphs: what
 * is painted next, up to the `Q` that drops the clip, shows in one viewer
 * only. So the copy is refused (`clip_text_without_outlines`) when anything
 * is painted while such a clip is in force: from the `ET` that closes the
 * text object to the restore of the graphics state it closed in. The same
 * holds, the other way round, for a text object whose clipping text is all
 * codes pdf.js has no glyph for, in a font it does have outlines for (a
 * space, which it unmaps in every TrueType font, or a code the font does
 * not map), or is shown at a size of 0: pdf.js adds nothing to its clip
 * and so sets none, where the other viewers clip to the empty outlines
 * they have and paint nothing more. A clip
 * nothing is painted under changes no viewer's page, and is accepted:
 * fpdf2 and PyMuPDF write `q BT 7 Tr (...) Tj ET Q` for text asked for in
 * a clipping mode and never used as a clip. For a Type3 font the viewers
 * part among themselves at the text itself (pdf.js, PDFium and poppler
 * paint the glyphs and do not clip; Ghostscript clips everything away), so
 * such text is refused where it is shown. Both hold wherever the text is:
 * page content, forms, Type3 glyphs, pattern cells, with the font set by
 * `Tf` or by an ExtGState.
 *
 * The same walk carries three rules that are not about fonts but need
 * what it follows, the matrix and the boxes of what pdf.js paints
 * (pdfjs-paint-check.ts): a dash pattern, a tiling pattern's cell and a
 * soft mask's /G box, each by what it comes to on the page.
 *
 * Not covered: hinting. FreeType runs a TrueType font's instructions when
 * it hints, and PDFium hints small text, so a glyph program can still move
 * points there that pdf.js, which runs none, leaves in place. Nor a font
 * pdf.js falls back from whose program is one of the two that real tools
 * embed and the readers here do not read (`embeddedByRealTools`): a
 * TrueType collection, which WeasyPrint embeds for some families, where
 * the signing page shows the text in a system font, by its Unicode
 * values, and other viewers draw the glyphs of the collection's first
 * font, which a crafted one can make any shapes; and a TrueType program
 * with no `glyf` table (Noto Color Emoji as Chrome and Firefox embed it),
 * which has no outline for FreeType to draw, and whose bitmaps are not
 * read. And in a simple Type 1 or CFF font where pdf.js does
 * find a glyph for a code, PDFium is taken to find the same one: by the
 * name, or by the program's own encoding.
 *
 * Worker-side like pdfjs-content-check.ts: pdf-lib and the readers, no
 * file reads.
 */

import {
  PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream,
  type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { usesPredictor, withPdfDecodeBudget } from './decode-limits';
import { CffProgram } from './font-cff';
import { cmapSubtables } from './font-cmap';
import { coverageDifference, outlineEdges, sameEdges, samePath, transposed } from './font-coverage';
import {
  FONT_READ_STEP_BUDGET, FontProgramError, OP_CUBIC, OP_LINE, OP_MOVE, OP_QUAD, pathBox, type FontReadBudget, type GlyphBox,
  type GlyphPath, type Matrix,
} from './font-outline';
import { fallbackCharacters, namedCharacters, namesMacExpert, pdfDocName, pdfiumSimpleTrueTypeGlyphs, winAnsiName } from './font-pdfium-glyph';
import { TrueTypeProgram, sfntFlavour, sfntGlyphCount, sfntTable, sfntUnitsPerEm } from './font-truetype';
import { Type1Program } from './font-type1';
import { latin1, withIncrementalUpdate, type UpdateObject } from './pdf-update';
import {
  TEXT_STEP_SHIFT, TextPlace, boxThrough, boxesShared, dashFault, dashedTextFault, farPathFault, matrixScales, rectangleApart, softMaskMisses,
  strokeEscapesMask,
  tilingCellFault, type Box, type PathReach,
} from './pdfjs-paint-check';

/** How far apart, in ems, a side of two control boxes may be. */
export const GLYPH_BOX_TOLERANCE = 0.02;
/**
 * How much of an em square two outlines that are not the same segments may
 * fill differently. A full stop fills about ten times this; over 10,959
 * glyphs of fonts from real tools the largest difference measured was
 * 2e-16. It is a fixed allowance: one that grew with the outline's length
 * could be bought with outline that encloses nothing.
 */
export const GLYPH_AREA_TOLERANCE = 0.001;
/**
 * How far apart, in ems, the matching points of two outlines made of the
 * same segments may be: a fiftieth of a point at 10 points. It covers what
 * the two legitimately part by: FreeType keeps a CFF or Type 1 outline in
 * whole units where pdf.js keeps it as written, the two scale by
 * differently rounded matrices, and Ghostscript writes TrueType subsets
 * whose left side bearing is a unit off the glyph's own. It is not a font
 * unit, which a font could call anything.
 */
export const GLYPH_POINT_TOLERANCE = 0.002;
/**
 * A difference that is a sliver: no wider than GLYPH_SLIVER_WIDTH of an em
 * across (level lines, or upright ones, cross it in runs no longer than
 * that), and GLYPH_SLIVER_AREA of an em square in all. pdf.js's own outline
 * of a real glyph can part from FreeType's by one: it ends a `flex1` curve
 * level with its fifth point where FreeType, and the browser drawing the
 * font pdf.js rewrote, end it level with its start, and what follows in the
 * contour is then a few units to one side (two of FontAwesome's 705 icons:
 * up to 0.0034 em along a whole contour as WeasyPrint and cairo embed the
 * font, up to 0.008 em as Ghostscript rewrites it; 0.014 of an em square
 * at most but for one icon, which GLYPH_FLEX1_AREA is for). A hole is not
 * a sliver, however small its area is made, and thin slats that add up to
 * more than this are refused for their sum.
 */
export const GLYPH_SLIVER_WIDTH = 0.01;
export const GLYPH_SLIVER_AREA = 0.02;
/**
 * What a difference proven to be that reading of `flex1`, and nothing else,
 * may add up to. The strip is as long as the contour that follows the
 * curve, so its area is the outline's doing, not the reading's: one
 * FontAwesome icon, as Ghostscript rewrites the font, is 0.008 em to one
 * side along 0.046 of an em square. It is proven by reading the program
 * once more with pdf.js's rule for the curve: pdf.js's outline must be that
 * one, point for point (GLYPH_POINT_TOLERANCE), so nothing else in the glyph
 * differs, and no point of it further than GLYPH_SLIVER_WIDTH from
 * FreeType's. Only where the signing page draws the text from the font
 * pdf.js rewrote, whose `flex1` the browser reads as FreeType does: text
 * pdf.js draws from its own outline keeps to GLYPH_SLIVER_AREA. The bound
 * that remains is for contours laid within a sliver's width of each other,
 * which a shift that small could still merge or part.
 */
export const GLYPH_FLEX1_AREA = 0.1;

/**
 * The size, in points on the page, up to which a glyph is held to the
 * tolerances above as they stand. They are fractions of an em, and what a
 * fraction of an em can show grows with the em: the hole GLYPH_AREA_TOLERANCE
 * lets pdf.js cut where FreeType cuts none is a third of a point across at
 * 10 points and 95 points across at 3000. So a glyph shown larger is held
 * to what the tolerances come to at this size, in points: each length
 * divided by how many times larger the glyph is shown, each area by its
 * square. A font the two read alike, point for point, passes at any size;
 * what is given up is the slack for a font they read a little differently,
 * shown large.
 */
export const GLYPH_TOLERANCE_SIZE = 10;
/**
 * How far, in points on the page, a bearing may move a glyph that pdf.js
 * draws from its own outline, which it does not move: a point. Ghostscript
 * writes a bearing one unit off for every glyph that starts left of its
 * origin, which is 0.39 of a point in a heading of 390 points set in a
 * font of 1000 units to the em and 0.68 at 675, the largest such headings
 * found (a gradient- or pattern-filled SVG heading from Chrome or
 * WeasyPrint, distilled); rendered, the two viewers then differ in the
 * antialiasing of the glyph's edges alone. A quarter of a point, the
 * bound this once was, refused those from 250 points up. What a point
 * leaves is a sliver along the glyph's side less than a point wide, in
 * which one viewer clips or fills and the other does not.
 */
const GLYPH_BEARING_SHIFT = 1;
/** The largest size a glyph is taken to be shown at, where the size cannot be followed: no page is as large. */
const MAX_SHOWN_SIZE = 20_000;

/**
 * The distinct codes noted of the text shown in one font pdf.js has no
 * program for: every code a simple font has, and every code of a composite
 * font read two bytes at a time, the only composite fonts text a viewer
 * draws may be shown in (`codespaceFault`). Each is asked about (`compare`).
 * A font shown in more (invisible text under a CMap of longer codes) is
 * not held: its copy is refused when the font embeds a program, never
 * passed on the codes that were noted.
 */
const MAX_FALLBACK_CODES = 65_536;

/** What a rule of the walk found: a font rule, or one of pdfjs-paint-check.ts's. */
export interface FontFinding {
  kind: 'font_glyph_differs' | 'font_glyph_unreadable' | 'clip_text_without_outlines' | 'dash_drawn_differently' | 'tiling_pattern_out_of_reach'
    | 'soft_mask_missed' | 'float_precision_lost';
  /** For logs and tests; never shown to users. */
  detail: string;
}

/** An operator list as pdf.js's API returns it, or as a tiling pattern's IR carries its cell's. */
export interface OperatorListIR {
  fnArray: number[];
  argsArray: unknown[];
}

/** A glyph as pdf.js puts it in a text operator's arguments. */
interface PdfjsGlyph {
  originalCharCode: number;
  fontChar: string;
  accent: { fontChar: string; offset: { x: number; y: number } } | null;
  isInFont: boolean;
}

/** A font as pdf.js's API holds it (with `fontExtraProperties`). */
interface PdfjsFont {
  data?: Uint8Array | null;
  missingFile?: boolean;
  isType3Font?: boolean;
  toFontChar?: Record<number, number>;
  /**
   * A composite font's CMap: the character identifier of each code, but
   * for an identity CMap; the codespace ranges it cuts a string into codes
   * by, a low and a high end for each, those of one byte first, then of
   * two, three and four; and a CMap it builds on, if any.
   */
  cMap?: { _map?: Record<number, unknown>; codespaceRanges?: unknown; numCodespaceRanges?: unknown; useCMap?: unknown } | null;
  /** What pdf.js takes each code to stand for: from /ToUnicode, or from the glyph name the encoding gives it. */
  toUnicode?: { _map?: Record<number, unknown> } | null;
  /** The glyph name each code of a simple font has: by /Differences, and by the encoding under them. */
  differences?: Record<number, unknown> | null;
  defaultEncoding?: Record<number, unknown> | null;
}

// Asked at every text operator; a font's CMap is one object for as long as the font is.
const CODESPACE_FAULTS = new WeakMap<object, boolean>();
/**
 * Whether the composite font `font` has a CMap that pdf.js and PDFium do
 * not cut a string into the same codes by. pdf.js tries one byte, then
 * two, three and four against the codespace ranges of that length, by the
 * code's value, and takes a string's next byte for code 0 when none
 * holds it. PDFium reads a CMap with one range a byte or two bytes at a
 * time, whatever the range holds; with more than one it takes a code for
 * one of a range when its first byte is the first byte of the range's low
 * end and it is as long as the range, whatever its other bytes are
 * (`CheckFourByteCodeRange`). Under `<00> <7F>` and `<8140> <81A0>` the
 * bytes 81 20 are code 0 and code 0x20 to pdf.js and code 0x8120 to
 * PDFium, each with a glyph of its own. The two agree on every string
 * under one range that holds every code of one byte, or every code of
 * two: /Identity-H and /Identity-V, and a CMap written out that says the
 * same. (A predefined CMap pdf.js cannot load at all, which is refused
 * with the font; one that builds on another, by `usecmap`, PDFium reads
 * without it.)
 */
function codespaceFault(font: PdfjsFont): boolean {
  const cMap = font.cMap;
  if (!cMap) return false;
  let fault = CODESPACE_FAULTS.get(cMap);
  if (fault === undefined) {
    const ranges = Array.isArray(cMap.codespaceRanges) ? cMap.codespaceRanges as unknown[] : [];
    const [one, two, three, four] = [0, 1, 2, 3].map((n) => (Array.isArray(ranges[n]) ? ranges[n] as unknown[] : undefined));
    const whole = (range: unknown[] | undefined, high: number) => range?.length === 2 && range[0] === 0 && range[1] === high;
    const none = (range: unknown[] | undefined) => range?.length === 0;
    const alike = cMap.numCodespaceRanges === 1 && none(three) && none(four) && !cMap.useCMap
      && ((whole(one, 0xff) && none(two)) || (whole(two, 0xffff) && none(one)));
    CODESPACE_FAULTS.set(cMap, (fault = !alike));
  }
  return fault;
}

/** Where pdf.js keeps fonts and glyph outlines. */
interface CommonObjs {
  has(id: string): boolean;
  get(id: string): unknown;
}

/** The page of pdf.js the rules read. */
interface PdfjsPage {
  /** The page's box, in its own units. */
  view?: number[];
  commonObjs: CommonObjs;
  getOperatorList(): Promise<OperatorListIR>;
  cleanup(): unknown;
}

/** One glyph a page shows in a font pdf.js has a program for. */
interface GlyphUse {
  glyph: PdfjsGlyph;
  /** pdf.js's outline for it, and for its accent; undefined when pdf.js sent none. */
  path: string | undefined;
  accentPath: string | undefined;
  /** Shown where the signing page draws from the font the browser loaded. */
  asText: boolean;
  /** Shown where the signing page draws from pdf.js's own outline: text that clips, or is painted with a pattern. */
  asPath: boolean;
  /** The largest size it is shown at, in points on the page: the font size through the text matrix and every `cm` above it. */
  size: number;
}

interface FontUse {
  font: PdfjsFont;
  /** By the character pdf.js draws, and the code when no glyph stands for it. */
  glyphs: Map<string, GlyphUse>;
}

/** A font dictionary the probe page sets, and the program its descriptor embeds. */
interface Probe {
  /** The object the probe page names: the font itself, or a copy of a font dictionary held directly. */
  ref: PDFRef;
  copy?: PDFDict;
  /**
   * The font files its descriptor names that are streams, in the order
   * /FontFile, /FontFile2, /FontFile3: one, but for a descriptor that
   * names several, or names something that is no stream beside one
   * (`several`), where viewers need not read the same.
   */
  programs: PDFRawStream[];
  several: boolean;
  /** The font dictionary itself. */
  font: PDFDict;
}

/** The text and colour state the rules follow through an operator list. */
interface TextState {
  font: string | null;
  /** The font size, as `Tf` or an ExtGState gave it; unknown (not 0) before either. */
  size: number;
  /** The matrix content is drawn through (every `cm`, and each form's /Matrix), and the text matrix `Tm` set. */
  ctm: Matrix;
  textMatrix: Matrix;
  /** Horizontal scaling (`Tz`), as a factor. */
  stretch: number;
  /**
   * Where the next glyph goes, as pdf.js reckons it and as PDFium does
   * (pdfjs-paint-check.ts, `TextPlace`), with what moves it: the leading
   * as pdf.js keeps it (what `T*` moves down the page by, negated), the
   * character and word spacing, the horizontal scaling with its sign, and
   * the text rise.
   */
  place: TextPlace;
  leading: number;
  charSpacing: number;
  wordSpacing: number;
  hScale: number;
  rise: number;
  /** The matrix a tiling pattern's own is set through: the one in force where the innermost form began. */
  base: Matrix;
  /** The dash array, line cap and line width a stroke is drawn with (pdfjs-paint-check.ts). */
  dash: readonly unknown[];
  cap: number;
  width: number;
  /**
   * The matrix of the canvas pdf.js is drawing on, by which it works out
   * the boxes below: `ctm` for a page or a glyph, and for a tiling
   * pattern's cell, which it draws upright on a canvas of its own, the
   * cell's scale alone with what the cell's content has put before it.
   */
  canvas: Matrix;
  /** Where the last path segment ended, which pdf.js starts a curve's box from. */
  point: readonly [number, number];
  /** The box pdf.js keeps of the clip in force, and the box of the soft mask set, when it has one with no backdrop (pdfjs-paint-check.ts). */
  clip: Box;
  softMask: Box | null;
  /** A soft mask is set, with a backdrop or without. */
  masked: boolean;
  mode: unknown;
  patternFill: boolean;
  patternStroke: boolean;
  /**
   * A clip pdf.js and other viewers set differently is in force: of text
   * pdf.js had no outlines for (it clips to nothing, other viewers to
   * glyphs), or of text it had no glyph to add to (it does not clip at
   * all, other viewers clip everything away).
   */
  emptyClip: boolean;
}

/**
 * What the text object being read has shown as a clip. pdf.js holds such
 * text for the whole canvas, not in the graphics state, and clips to it at
 * the next `ET`: to nothing when a font had no outlines (`emptyClip`), and
 * not at all when it added no glyph (`shown` and not `added`).
 */
interface PendingClip {
  emptyClip: boolean;
  /** A glyph was shown in a clipping mode, in a font pdf.js has outlines for. */
  shown: boolean;
  /** pdf.js added one of them to its clip: a code it has a glyph for, at a size other than 0. */
  added: boolean;
}

/**
 * Operators of pdf.js that put nothing on the canvas (those that set
 * state, by their name, aside): building a path, clipping, moving text,
 * marked content, the bounds of a form or a group. Any other paints, or is
 * taken to.
 */
const NOT_PAINTING = [
  'dependency', 'save', 'restore', 'transform', 'moveTo', 'lineTo', 'curveTo', 'curveTo2', 'curveTo3', 'closePath', 'rectangle',
  'constructPath', 'endPath', 'clip', 'eoClip', 'beginText', 'endText', 'moveText', 'setLeadingMoveText', 'nextLine', 'markPoint',
  'markPointProps', 'beginMarkedContent', 'beginMarkedContentProps', 'endMarkedContent', 'beginCompat', 'endCompat',
  'paintFormXObjectBegin', 'paintFormXObjectEnd', 'beginGroup', 'endGroup',
];

const N = (name: string) => PDFName.of(name);
const FONT_FILE_KEYS = ['FontFile', 'FontFile2', 'FontFile3'];

/**
 * A font file's or a /CIDToGIDMap's bytes as the viewers decode them.
 * pdf-lib, which decodes here, does not undo a /Predictor, which pdf.js and
 * PDFium do (nor read the /F and /DP pdf.js goes by): under one the bytes
 * read here would not be the program the viewers load. A TrueType program
 * written under a TIFF predictor of four bytes to a sample keeps its first
 * four and is differences after them, which read as a program with none of
 * the tables it names, where PDFium undoes it and draws its glyphs. So
 * such a stream is not read at all (`FontProgramError`), and what is shown
 * through it is refused like any glyph that cannot be compared.
 */
function viewerBytes(doc: PDFDocument, stream: PDFRawStream): Uint8Array {
  if (usesPredictor(doc, stream)) throw new FontProgramError('a font file or /CIDToGIDMap under a /Predictor, which is not undone here');
  return decodePDFRawStream(stream).decode();
}

/** A font program read as FreeType reads it. */
type Original =
  | { kind: 'truetype'; program: TrueTypeProgram }
  | { kind: 'cff'; program: CffProgram }
  | { kind: 'type1'; program: Type1Program };

/** `data` as the viewers built on FreeType open it; `FontProgramError` when the readers do not. */
function readOriginal(data: Uint8Array): Original {
  const flavour = sfntFlavour(data);
  if (flavour === 'truetype') return { kind: 'truetype', program: new TrueTypeProgram(data) };
  if (flavour === 'opentype-cff') {
    const table = sfntTable(data, 'CFF ');
    const unitsPerEm = sfntUnitsPerEm(data);
    if (!table || !unitsPerEm || !sfntTable(data, 'hhea') || !sfntTable(data, 'maxp')) {
      throw new FontProgramError('an OpenType font program without the tables FreeType opens it by');
    }
    return { kind: 'cff', program: new CffProgram(data, table.offset, unitsPerEm) };
  }
  if (data.length >= 4 && String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!) === 'ttcf') {
    throw new FontProgramError('a TrueType collection');
  }
  // FreeType tries its Type 1 driver on a PostScript header, then its CFF driver.
  if ((data[0] === 0x25 && data[1] === 0x21) || (data[0] === 0x80 && data[1] === 0x01)) {
    return { kind: 'type1', program: new Type1Program(data) };
  }
  return { kind: 'cff', program: new CffProgram(data) };
}

/**
 * The outline pdf.js sent for a glyph (an SVG path in em units: `M`, `L`,
 * `Q`, `C` with their numbers, `Z`) as a `GlyphPath`; `undefined` when the
 * path holds anything else, such as the `NaN` an operator short of
 * operands leaves.
 */
export function pdfjsGlyphPath(path: string): GlyphPath | undefined {
  const out: GlyphPath = [];
  const length = path.length;
  // The command being read, and how many of its numbers are still to come.
  let wanted = 0;
  let i = 0;
  while (i < length) {
    const c = path.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c) {
      i++;
    } else if (c === 0x4d || c === 0x4c || c === 0x51 || c === 0x43 || c === 0x5a) {
      // M, L, Q, C or Z: the command before it must have had all its numbers.
      if (wanted !== 0) return undefined;
      if (c !== 0x5a) {
        out.push(c === 0x4d ? OP_MOVE : c === 0x4c ? OP_LINE : c === 0x51 ? OP_QUAD : OP_CUBIC);
        wanted = c === 0x51 ? 4 : c === 0x43 ? 6 : 2;
      }
      i++;
    } else {
      // A number: an optional minus, digits with at most one point, an optional exponent.
      const start = i;
      if (c === 0x2d) i++;
      let digits = 0;
      while (i < length && path.charCodeAt(i) >= 0x30 && path.charCodeAt(i) <= 0x39) (i++, digits++);
      if (i < length && path.charCodeAt(i) === 0x2e) {
        i++;
        while (i < length && path.charCodeAt(i) >= 0x30 && path.charCodeAt(i) <= 0x39) (i++, digits++);
      }
      if (digits === 0) return undefined;
      if (i < length && path.charCodeAt(i) === 0x65) {
        i++;
        if (i < length && (path.charCodeAt(i) === 0x2d || path.charCodeAt(i) === 0x2b)) i++;
        const exponent = i;
        while (i < length && path.charCodeAt(i) >= 0x30 && path.charCodeAt(i) <= 0x39) i++;
        if (i === exponent) return undefined;
      }
      const value = Number(path.slice(start, i));
      if (wanted === 0 || !Number.isFinite(value)) return undefined;
      out.push(value);
      wanted--;
    }
  }
  return wanted === 0 ? out : undefined;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** A box that holds everything, for a canvas whose size is not known (a pattern's cell, a glyph), and one that holds nothing. */
const EVERYWHERE: Box = [-Infinity, -Infinity, Infinity, Infinity];
const NOWHERE: Box = [Infinity, Infinity, Infinity, Infinity];

/** `m` then `n`, as `cm` puts `m` before the matrix in force. */
const concatenated = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];

/** The box that holds two boxes. */
const boxesJoined = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** The box of a cubic curve as pdf.js works it out (`Util.bezierBoundingBox`): its ends, and where it turns back along either axis. */
function bezierBox(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): [number, number, number, number] {
  const box: [number, number, number, number] = [Math.min(x0, x3), Math.min(y0, y3), Math.max(x0, x3), Math.max(y0, y3)];
  const at = (t: number) => {
    if (!(t > 0 && t < 1)) return;
    const mt = 1 - t;
    const px = mt * (mt * (mt * x0 + 3 * t * x1) + 3 * t * t * x2) + t * t * t * x3;
    const py = mt * (mt * (mt * y0 + 3 * t * y1) + 3 * t * t * y2) + t * t * t * y3;
    box[0] = Math.min(box[0], px);
    box[1] = Math.min(box[1], py);
    box[2] = Math.max(box[2], px);
    box[3] = Math.max(box[3], py);
  };
  const turns = (a: number, b: number, c: number) => {
    if (Math.abs(a) < 1e-12) {
      if (Math.abs(b) >= 1e-12) at(-c / b);
      return;
    }
    const delta = b ** 2 - 4 * c * a;
    if (delta < 0) return;
    at((-b + Math.sqrt(delta)) / (2 * a));
    at((-b - Math.sqrt(delta)) / (2 * a));
  };
  turns(3 * (-x0 + 3 * (x1 - x2) + x3), 6 * (x0 - 2 * x1 + x2), 3 * (x1 - x0));
  turns(3 * (-y0 + 3 * (y1 - y2) + y3), 6 * (y0 - 2 * y1 + y2), 3 * (y1 - y0));
  return box;
}

/** The six numbers of a matrix among an operator's arguments, or undefined. */
function matrixOf(value: unknown): Matrix | undefined {
  const numbers = Array.isArray(value) || ArrayBuffer.isView(value) ? Array.from(value as ArrayLike<unknown>) : undefined;
  return numbers?.length === 6 && numbers.every((n) => typeof n === 'number') ? numbers as unknown as Matrix : undefined;
}

/** The most a matrix stretches a length. No number for a matrix that holds none. */
const largestScale = (m: Matrix): number => matrixScales(m)[1];

/** The control box of the outline pdf.js sent for a glyph, by the rule of `pathBox`; `undefined` when it is not a path. */
export function pdfjsPathBox(path: string): GlyphBox | null | undefined {
  const outline = pdfjsGlyphPath(path);
  return outline && pathBox(outline, IDENTITY);
}

/** Whether two control boxes are of different glyphs: one empty, or a side further apart than the tolerance. */
function boxesDiffer(a: GlyphBox | null, b: GlyphBox | null): boolean {
  if (!a || !b) return a !== b;
  return a.some((value, i) => Math.abs(value - b[i]!) > GLYPH_BOX_TOLERANCE);
}

const boxText = (box: GlyphBox | null) => (box ? `[${box.map((v) => v.toFixed(3)).join(' ')}]` : 'empty');
const moved = (box: GlyphBox | null, dx: number): GlyphBox | null => (box && dx !== 0 ? [box[0] + dx, box[1], box[2] + dx, box[3]] : box);

/** `path` moved by `(dx, dy)`. */
function translated(path: GlyphPath, dx: number, dy: number): GlyphPath {
  const out = path.slice();
  for (let i = 0; i < out.length;) {
    const count = out[i] === OP_QUAD ? 4 : out[i] === OP_CUBIC ? 6 : 2;
    for (let k = 1; k <= count; k += 2) {
      out[i + k]! += dx;
      out[i + k + 1]! += dy;
    }
    i += count + 1;
  }
  return out;
}

/**
 * The glyph index pdf.js's own renderer draws for a character of the font
 * it rewrote: its `parseCmap` and `lookupCmap` (font_renderer.js), which
 * read one subtable of the `cmap` pdf.js wrote, format 4 or 12.
 */
export function rewrittenGlyphIds(data: Uint8Array): (char: string) => number {
  const table = sfntTable(data, 'cmap');
  if (!table) throw new FontProgramError('a font pdf.js rewrote without a cmap');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const start = table.offset;
  const offset = view.getUint16(start + 2) === 1 ? view.getUint32(start + 8) : view.getUint32(start + 16);
  const format = view.getUint16(start + offset);
  interface Range { start: number; end: number; idDelta: number; ids?: number[] }
  const ranges: Range[] = [];
  if (format === 4) {
    const segments = view.getUint16(start + offset + 6) >> 1;
    let p = start + offset + 14;
    for (let i = 0; i < segments; i++, p += 2) ranges.push({ end: view.getUint16(p), start: 0, idDelta: 0 });
    p += 2;
    for (let i = 0; i < segments; i++, p += 2) ranges[i]!.start = view.getUint16(p);
    for (let i = 0; i < segments; i++, p += 2) ranges[i]!.idDelta = view.getUint16(p);
    for (let i = 0; i < segments; i++, p += 2) {
      let idOffset = view.getUint16(p);
      if (idOffset === 0) continue;
      const ids: number[] = [];
      for (let j = 0, count = ranges[i]!.end - ranges[i]!.start + 1; j < count; j++) {
        ids.push(view.getUint16(p + idOffset));
        idOffset += 2;
      }
      ranges[i]!.ids = ids;
    }
  } else if (format === 12) {
    const groups = view.getUint32(start + offset + 12);
    let p = start + offset + 16;
    for (let i = 0; i < groups; i++, p += 12) {
      const first = view.getUint32(p);
      ranges.push({ start: first, end: view.getUint32(p + 4), idDelta: view.getUint32(p + 8) - first });
    }
  } else {
    throw new FontProgramError('a font pdf.js rewrote with a cmap of an unknown format');
  }
  return (char) => {
    const code = char.codePointAt(0);
    if (code === undefined || ranges.length === 0) return 0;
    let l = 0;
    let r = ranges.length - 1;
    while (l < r) {
      const c = (l + r + 1) >> 1;
      if (code < ranges[c]!.start) r = c - 1;
      else l = c;
    }
    const range = ranges[l]!;
    if (range.start <= code && code <= range.end) {
      return (range.idDelta + (range.ids ? range.ids[code - range.start]! : code)) & 0xffff;
    }
    return 0;
  };
}

/** The font rules, over one run of pdf.js. */
export class PdfjsFontCheck {
  /** The first thing a rule found. */
  finding: FontFinding | null = null;
  /** How much rule A compared, for tests and measurements. */
  readonly compared = { fonts: 0, glyphs: 0, largestDifference: 0 };

  private readonly showOps: Set<number>;
  private readonly strokeOps: Set<number>;
  private readonly fillOps: Set<number>;
  private readonly notPainting: Set<number>;
  private readonly used = new Map<string, FontUse>();
  /**
   * The fonts pdf.js has no program for (one not embedded, or one it fell
   * back from), with the codes shown in each, whether any was shown in a
   * mode a viewer draws or clips with (any but 3), and whether more
   * distinct codes were shown than are noted (`unnoted`).
   */
  private readonly unloaded = new Map<string, { font: PdfjsFont; codes: Set<number>; drawn: boolean; unnoted: boolean }>();
  /** The largest scale each Type3 font's glyph space is drawn at on the page being read. */
  private readonly glyphSpaceScale = new Map<string, number>();
  private probes: Probe[] = [];
  private realPages: number | null = null;
  private readonly budget: FontReadBudget = { steps: FONT_READ_STEP_BUDGET };

  /** `ops` is pdf.js's `OPS` table; `doc` the document as pdf-lib loaded it, which is read, never changed. */
  constructor(private readonly ops: Record<string, number>, private readonly doc: PDFDocument) {
    this.showOps = new Set([ops.showText!, ops.showSpacedText!, ops.nextLineShowText!, ops.nextLineSetSpacingShowText!]);
    this.strokeOps = new Set([ops.stroke!, ops.closeStroke!, ops.fillStroke!, ops.eoFillStroke!, ops.closeFillStroke!, ops.closeEOFillStroke!]);
    this.fillOps = new Set([ops.fill!, ops.eoFill!]);
    this.notPainting = new Set(Object.entries(ops).filter(([name]) => name.startsWith('set') || NOT_PAINTING.includes(name)).map(([, fn]) => fn));
  }

  private find(kind: FontFinding['kind'], detail: string): void {
    this.finding ??= { kind, detail };
  }

  // ----- the probe page -----

  /**
   * `bytes` (what pdf.js is about to be given) with the probe page appended
   * as an incremental update: a page after the last real one that sets
   * every font dictionary with an embedded program. `bytes` come back
   * unchanged when there is nothing to probe, or no update can be written
   * (no final classic `startxref`, a page tree whose root does not count
   * its pages plainly); fonts are then untraceable, and a shown glyph of
   * one refuses the copy.
   */
  withProbePage(bytes: Uint8Array): Uint8Array {
    const { doc } = this;
    const probes = embeddedFonts(doc);
    if (probes.length === 0) return bytes;
    const rootRef = doc.context.trailerInfo.Root;
    if (!(rootRef instanceof PDFRef)) return bytes;
    const catalog = doc.context.lookup(rootRef);
    if (!(catalog instanceof PDFDict)) return bytes;
    const pagesRef = catalog.get(N('Pages'));
    const pages = pagesRef instanceof PDFRef ? doc.context.lookup(pagesRef) : undefined;
    const count = pages instanceof PDFDict ? pages.lookup(N('Count')) : undefined;
    const pageCount = doc.getPageCount();
    if (!(pagesRef instanceof PDFRef) || !(count instanceof PDFNumber) || count.asNumber() !== pageCount) return bytes;

    let next = doc.context.largestObjectNumber + 1;
    const objects: UpdateObject[] = [];
    const add = (body: string): PDFRef => {
      const ref = PDFRef.of(next++);
      objects.push({ ref, body: [latin1(body)] });
      return ref;
    };
    for (const probe of probes) if (probe.copy) probe.ref = add(probe.copy.toString());
    const stream = `BT ${probes.map((_, i) => `/P${i} 1 Tf`).join(' ')} ET`;
    const contentRef = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const fonts = probes.map((probe, i) => `/P${i} ${probe.ref.toString()}`).join(' ');
    const newPagesRef = PDFRef.of(next + 1);
    const pageRef = add(
      `<< /Type /Page /Parent ${newPagesRef.toString()} /MediaBox [ 0 0 1 1 ] /Resources << /Font << ${fonts} >> >> /Contents ${contentRef.toString()} >>`,
    );
    add(`<< /Type /Pages /Kids [ ${pagesRef.toString()} ${pageRef.toString()} ] /Count ${pageCount + 1} >>`);
    const newCatalog = catalog.clone(doc.context);
    newCatalog.set(N('Pages'), newPagesRef);
    const newRootRef = add(newCatalog.toString());

    const updated = withIncrementalUpdate(bytes, objects, { size: next, root: newRootRef });
    if (!updated) return bytes;
    this.probes = probes;
    this.realPages = pageCount;
    return updated;
  }

  /** The pages of the document itself, of the `numPages` pdf.js counts in what it was given. */
  pageCount(numPages: number): number {
    return this.realPages !== null && numPages === this.realPages + 1 ? this.realPages : numPages;
  }

  // ----- reading pages -----

  /**
   * Read one page's operator lists, the page's own first and then those of
   * the Type3 glyphs it depends on, once pdf.js has sent everything they
   * need: note every glyph shown in a font with a program, and refuse text
   * that clips in a font without outlines.
   */
  readPage(page: PdfjsPage, lists: Array<OperatorListIR & { type3Font?: string }>): void {
    // A glyph's procedure runs in the state of the text that shows it, which
    // may paint with a pattern, at the scale that text is shown at: the
    // page's own list is read first, and says how large each Type3 font is
    // shown. A glyph of a font it never shows is read as shown at any size.
    this.glyphSpaceScale.clear();
    lists.forEach((list, i) => {
      const scale = i === 0 ? 1 : (list.type3Font !== undefined ? this.glyphSpaceScale.get(list.type3Font) : undefined) ?? Infinity;
      const view = i === 0 && page.view?.length === 4 && page.view.every((n) => typeof n === 'number') ? page.view as unknown as Box : EVERYWHERE;
      this.readList(page.commonObjs, list, i > 0, [scale, 0, 0, scale, 0, 0], view);
    });
  }

  /**
   * One operator list, from the state its evaluation starts in: no font,
   * and text that fills. A form runs inside its caller's list and state; a
   * Type3 glyph and a pattern cell have lists of their own. `patterned`
   * says the caller may be painting with a pattern, which a glyph's
   * procedure inherits on the canvas, and `through` the matrix the list's
   * own units are drawn through. The line style starts as a canvas's: a
   * solid line, which a glyph's procedure is taken to start with as well.
   */
  private readList(objs: CommonObjs, list: OperatorListIR, patterned: boolean, through: Matrix, canvas: Box = EVERYWHERE, onCanvas: Matrix = through): void {
    const { ops } = this;
    let state: TextState = {
      font: null, size: NaN, ctm: through, textMatrix: IDENTITY, stretch: 1, base: through, dash: [], cap: 0, width: 1,
      place: TextPlace.at(IDENTITY), leading: 0, charSpacing: 0, wordSpacing: 0, hScale: 1, rise: 0,
      canvas: onCanvas, point: [0, 0],
      clip: canvas, softMask: null, masked: false, mode: 0, patternFill: patterned, patternStroke: patterned, emptyClip: false,
    };
    const number = (value: unknown, fallback: number) => (typeof value === 'number' ? value : fallback);
    // The box of the path being built, as pdf.js keeps it; whether `W` has
    // marked it as a clip; the canvases of the groups being drawn, a soft
    // mask's /G among them; and the box of the last such /G drawn, which
    // the `gs` that follows sets as the mask.
    let path: Box | undefined;
    let clipPending = false;
    // How far the path being built reaches from the origin of its units.
    let reach: PathReach = { points: 0, rectangles: 0 };
    /** The path is painted, stroked or not, or made the clip: refused where a float does not hold it (pdfjs-paint-check.ts). */
    const far = (stroked: boolean): boolean => {
      const fault = farPathFault(reach, stroked, state.width, state.ctm);
      if (fault) this.find('float_precision_lost', fault);
      return fault !== undefined;
    };
    const groups: Array<{ box: Box; mask: boolean; plain: boolean }> = [];
    let drawnMask: Box | null = null;
    /** pdf.js has painted `painted` (the whole canvas when undefined): refused when the mask in force may miss it. */
    const masked = (painted: Box | undefined): boolean => {
      if (state.softMask === null || painted === undefined || !softMaskMisses(painted, state.softMask)) return false;
      this.find('soft_mask_missed', 'content painted under a soft mask whose /G box does not meet it, which pdf.js then leaves unmasked');
      return true;
    };
    /** The path is painted or ended: its box within the clip is what pdf.js takes for it, and a pending clip takes the path's box. */
    const endPath = (painted: boolean): boolean => {
      const box = path ? boxesShared(state.clip, path) : state.clip;
      if (clipPending) state.clip = box ?? NOWHERE;
      // pdf.js composes nothing at a path that is also a clip.
      const refused = (painted && !clipPending && path !== undefined && masked(box)) || (clipPending && !painted && far(false));
      clipPending = false;
      path = undefined;
      reach = { points: 0, rectangles: 0 };
      return refused;
    };
    const stack: TextState[] = [];
    // Text shown as a clip in the text object still open.
    const pending: PendingClip = { emptyClip: false, shown: false, added: false };
    for (let i = 0; i < list.fnArray.length; i++) {
      const fn = list.fnArray[i]!;
      const args = list.argsArray[i] as unknown[] | null;
      if (state.emptyClip && !this.notPainting.has(fn) && !(this.showOps.has(fn) && (state.mode === 3 || state.mode === 7))) {
        this.find('clip_text_without_outlines', 'content painted under a clip of text pdf.js has no outlines to clip to');
        return;
      }
      if (fn === ops.endText) {
        if (pending.emptyClip || (pending.shown && !pending.added)) state.emptyClip = true;
        pending.emptyClip = pending.shown = pending.added = false;
      } else if (fn === ops.save || fn === ops.paintFormXObjectBegin) {
        stack.push({ ...state });
        // A form is drawn through its /Matrix.
        const matrix = fn === ops.paintFormXObjectBegin ? matrixOf(args?.[0]) : undefined;
        if (matrix) {
          state.ctm = concatenated(matrix, state.ctm);
          state.canvas = concatenated(matrix, state.canvas);
        }
        // And a pattern set inside it is set through the matrix in force here.
        if (fn === ops.paintFormXObjectBegin) state.base = state.ctm;
        // And it is clipped to its /BBox.
        const formBox = fn === ops.paintFormXObjectBegin && Array.isArray(args?.[1]) && args[1].length === 4 ? args[1] as unknown as Box : undefined;
        if (formBox) state.clip = boxesShared(state.clip, boxThrough(formBox, state.canvas)) ?? NOWHERE;
      } else if (fn === ops.constructPath) {
        const built = this.pathBox(args, state.canvas, state.point);
        state.point = built.point;
        if (built.box) path = path ? boxesJoined(path, built.box) : built.box;
        reach = { points: Math.max(reach.points, built.reach.points), rectangles: Math.max(reach.rectangles, built.reach.rectangles) };
      } else if (fn === ops.clip || fn === ops.eoClip) {
        clipPending = true;
      } else if (fn === ops.endPath) {
        if (endPath(false)) return;
      } else if (this.fillOps.has(fn) || this.strokeOps.has(fn)) {
        if (far(this.strokeOps.has(fn))) return;
        if (this.strokeOps.has(fn)) {
          const fault = dashFault(state.dash, state.ctm, state.cap, state.width);
          if (fault) return this.find('dash_drawn_differently', `a path stroked with ${fault}`);
        }
        // A path that is only stroked, under a soft mask of either kind:
        // pdf.js masks what lies inside the path's own box, which a line's
        // width reaches past and a level or upright line has none of.
        if ((fn === ops.stroke || fn === ops.closeStroke) && state.masked && !clipPending) {
          const box = path ? boxesShared(state.clip, path) : undefined;
          if (strokeEscapesMask(box, Math.abs(state.width) * matrixScales(state.ctm)[1])) {
            return this.find('soft_mask_missed', 'a path stroked under a soft mask, of which pdf.js masks only what lies inside the path\'s own box');
          }
        }
        if (endPath(true)) return;
      } else if (fn === ops.shadingFill) {
        // `sh`: pdf.js takes the clip's box for what it painted.
        if (masked(state.clip)) return;
      } else if (fn === ops.beginGroup) {
        // A group is drawn on a canvas of its own, the size of its box on
        // the one it is drawn onto, with no soft mask set.
        const group = (args?.[0] ?? {}) as { matrix?: unknown; bbox?: unknown; smask?: { backdrop?: unknown } | null };
        const matrix = matrixOf(group.matrix);
        const bbox = Array.isArray(group.bbox) && group.bbox.length === 4 ? group.bbox as unknown as Box : undefined;
        const onCanvas = groups.length > 0 ? groups[groups.length - 1]!.box : canvas;
        const box = bbox ? boxesShared(boxThrough(bbox, matrix ? concatenated(matrix, state.canvas) : state.canvas), onCanvas) : undefined;
        // A box that misses the canvas: pdf.js draws the group on one pixel at the canvas's corner.
        groups.push({ box: box ?? [onCanvas[0], onCanvas[3], onCanvas[0], onCanvas[3]], mask: Boolean(group.smask), plain: !group.smask || Boolean(group.smask.backdrop) });
        stack.push({ ...state });
        state.clip = groups[groups.length - 1]!.box;
        state.softMask = null;
        state.masked = false;
      } else if (fn === ops.endGroup) {
        const group = groups.pop();
        state = stack.pop() ?? state;
        if (group?.mask) drawnMask = group.plain ? null : group.box;
        // A transparency group is painted whole, once it is drawn.
        else if (group && masked(group.box)) return;
      } else if (fn === ops.setDash) {
        state.dash = Array.isArray(args?.[0]) ? args[0] as unknown[] : [NaN];
      } else if (fn === ops.setLineCap) {
        state.cap = number(args?.[0], 0);
      } else if (fn === ops.setLineWidth) {
        state.width = number(args?.[0], 1);
      } else if (fn === ops.restore || fn === ops.paintFormXObjectEnd) {
        state = stack.pop() ?? state;
      } else if (fn === ops.transform) {
        const matrix = matrixOf(args) ?? [NaN, NaN, NaN, NaN, 0, 0];
        state.ctm = concatenated(matrix, state.ctm);
        state.canvas = concatenated(matrix, state.canvas);
      } else if (fn === ops.beginText) {
        state.textMatrix = IDENTITY;
        state.place = TextPlace.at(IDENTITY);
      } else if (fn === ops.setTextMatrix) {
        state.textMatrix = matrixOf(args) ?? [NaN, NaN, NaN, NaN, 0, 0];
        state.place = TextPlace.at(state.textMatrix);
      } else if (fn === ops.moveText || fn === ops.setLeadingMoveText) {
        // pdf.js keeps the leading negated: `TD` sets it to its own second operand.
        if (fn === ops.setLeadingMoveText) state.leading = number(args?.[1], NaN);
        state.place = state.place.moved(number(args?.[0], NaN), number(args?.[1], NaN));
      } else if (fn === ops.setLeading) {
        state.leading = -number(args?.[0], NaN);
      } else if (fn === ops.nextLine) {
        state.place = state.place.moved(0, state.leading);
      } else if (fn === ops.setCharSpacing) {
        state.charSpacing = number(args?.[0], NaN);
      } else if (fn === ops.setWordSpacing) {
        state.wordSpacing = number(args?.[0], NaN);
      } else if (fn === ops.setTextRise) {
        state.rise = number(args?.[0], NaN);
      } else if (fn === ops.setHScale) {
        state.hScale = number(args?.[0], NaN) / 100;
        state.stretch = typeof args?.[0] === 'number' ? Math.abs(args[0]) / 100 : NaN;
      } else if (fn === ops.setFont) {
        state.font = typeof args?.[0] === 'string' ? args[0] : null;
        state.size = typeof args?.[1] === 'number' ? args[1] : NaN;
      } else if (fn === ops.setTextRenderingMode) {
        state.mode = args?.[0];
      } else if (fn === ops.setGState) {
        for (const entry of (args?.[0] as unknown[] | undefined) ?? []) {
          if (!Array.isArray(entry)) continue;
          if (entry[0] === 'Font' && Array.isArray(entry[1])) {
            state.font = typeof entry[1][0] === 'string' ? entry[1][0] : null;
            state.size = typeof entry[1][1] === 'number' ? entry[1][1] : NaN;
          } else if (entry[0] === 'D') {
            state.dash = Array.isArray(entry[1]) && Array.isArray(entry[1][0]) ? entry[1][0] as unknown[] : [NaN];
          } else if (entry[0] === 'LC') {
            state.cap = number(entry[1], 0);
          } else if (entry[0] === 'LW') {
            state.width = number(entry[1], 1);
          } else if (entry[0] === 'SMask') {
            // The /G just drawn becomes the mask, or the mask is taken off.
            state.softMask = entry[1] ? drawnMask : null;
            state.masked = Boolean(entry[1]);
            drawnMask = null;
          }
        }
      } else if (fn === ops.setFillColorN || fn === ops.setStrokeColorN) {
        if (fn === ops.setFillColorN) state.patternFill = true;
        else state.patternStroke = true;
        // A tiling pattern carries its cell's operator list, drawn on a
        // canvas of its own through the pattern's /Matrix, from the units
        // of the form it is set in (pdfjs-paint-check.ts holds the cell to
        // sizes both viewers tile).
        const cell = Array.isArray(args) && args[0] === 'TilingPattern' ? args[2] as OperatorListIR | undefined : undefined;
        if (cell && Array.isArray(cell.fnArray) && Array.isArray(cell.argsArray)) {
          const placed = concatenated(matrixOf(args![3]) ?? IDENTITY, state.base);
          const fault = tilingCellFault(Array.isArray(args![4]) ? args![4] as unknown[] : [], args![5], args![6], placed);
          if (fault) return this.find('tiling_pattern_out_of_reach', fault);
          // pdf.js draws a cell on a canvas of its own, upright whatever
          // the pattern's /Matrix turns it by, and scaled as the cell is.
          this.readList(objs, cell, false, placed, EVERYWHERE, [Math.hypot(placed[0], placed[1]), 0, 0, Math.hypot(placed[2], placed[3]), 0, 0]);
          if (this.finding) return;
        }
      } else if (fn === ops.setFillRGBColor || fn === ops.setFillTransparent) {
        state.patternFill = false;
      } else if (fn === ops.setStrokeRGBColor || fn === ops.setStrokeTransparent) {
        state.patternStroke = false;
      } else if (this.showOps.has(fn)) {
        // Text that strokes (modes 1, 2, 5 and 6) is stroked with the dash in force.
        if ((state.mode === 1 || state.mode === 2 || state.mode === 5 || state.mode === 6) && state.dash.some((length) => length !== 0)) {
          const fault = dashedTextFault(state.size, state.textMatrix, state.stretch) ?? dashFault(state.dash, state.ctm, state.cap, state.width);
          if (fault) return this.find('dash_drawn_differently', fault.startsWith('text') ? fault : `text stroked with ${fault}`);
        }
        const shown = Array.isArray(args?.[0]) ? args[0] as unknown[] : [];
        if (this.placeText(objs, state, shown)) return;
        if (this.readText(objs, state, shown, pending)) pending.emptyClip = true;
      }
    }
  }

  /**
   * The box pdf.js keeps for the segments one `constructPath` adds
   * (`CanvasGraphics.constructPath`), through `matrix`, and the point they
   * end at; no box for one that adds no point. For a matrix that only
   * scales, or turns by a quarter, pdf.js takes the box of the points its
   * worker noted (rectangles and the ends of lines) with the box of each
   * curve, and puts that through the matrix. For any other it puts each
   * point through the matrix, a rectangle and a curve's box by their four
   * corners. A curve's box is the curve's own (`Util.bezierBoundingBox`),
   * not that of its control points, and starts where the segment before
   * ended.
   */
  private pathBox(
    args: unknown[] | null, matrix: Matrix, from: readonly [number, number],
  ): { box: Box | undefined; point: readonly [number, number]; reach: PathReach } {
    const { ops } = this;
    const list = (value: unknown): number[] => (Array.isArray(value) || ArrayBuffer.isView(value) ? Array.from(value as ArrayLike<number>) : []);
    const [segments, numbers, noted] = [list(args?.[0]), list(args?.[1]), list(args?.[2])];
    const scaling = (matrix[0] === 0 && matrix[3] === 0) || (matrix[1] === 0 && matrix[2] === 0);
    let [x, y] = from;
    // In the path's own units: what the worker noted, with the curves' boxes.
    let own: [number, number, number, number] = noted.length === 4 ? [noted[0]!, noted[1]!, noted[2]!, noted[3]!] : [Infinity, Infinity, -Infinity, -Infinity];
    // Through the matrix, point by point.
    let through: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    const corner = (px: number, py: number) => {
      const [tx, ty] = [matrix[0] * px + matrix[2] * py + matrix[4], matrix[1] * px + matrix[3] * py + matrix[5]];
      through = [Math.min(through[0], tx), Math.min(through[1], ty), Math.max(through[2], tx), Math.max(through[3], ty)];
    };
    const rectangle = (x0: number, y0: number, x1: number, y1: number) => {
      corner(x0, y0);
      corner(x1, y1);
      corner(x0, y1);
      corner(x1, y0);
    };
    const curve = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => {
      const box = bezierBox(x, y, x1, y1, x2, y2, x3, y3);
      own = [Math.min(own[0], box[0]), Math.min(own[1], box[1]), Math.max(own[2], box[2]), Math.max(own[3], box[3])];
      rectangle(box[0], box[1], box[2], box[3]);
      far(x3, y3);
      [x, y] = [x3, y3];
    };
    // How far the path reaches from the origin, and how far apart its rectangles' far corners add up.
    const reach = { points: 0, rectangles: 0 };
    const far = (px: number, py: number) => {
      reach.points = Math.max(reach.points, Math.abs(px), Math.abs(py));
    };
    let at = 0;
    for (const segment of segments) {
      if (segment === ops.rectangle) {
        [x, y] = [numbers[at]!, numbers[at + 1]!];
        rectangle(x, y, x + numbers[at + 2]!, y + numbers[at + 3]!);
        far(x, y);
        far(x + numbers[at + 2]!, y + numbers[at + 3]!);
        reach.rectangles = Math.max(reach.rectangles, rectangleApart(x, y, numbers[at + 2]!, numbers[at + 3]!));
        at += 4;
      } else if (segment === ops.moveTo || segment === ops.lineTo) {
        [x, y] = [numbers[at]!, numbers[at + 1]!];
        corner(x, y);
        far(x, y);
        at += 2;
      } else if (segment === ops.curveTo) {
        curve(numbers[at]!, numbers[at + 1]!, numbers[at + 2]!, numbers[at + 3]!, numbers[at + 4]!, numbers[at + 5]!);
        at += 6;
      } else if (segment === ops.curveTo2) {
        curve(x, y, numbers[at]!, numbers[at + 1]!, numbers[at + 2]!, numbers[at + 3]!);
        at += 4;
      } else if (segment === ops.curveTo3) {
        curve(numbers[at]!, numbers[at + 1]!, numbers[at + 2]!, numbers[at + 3]!, numbers[at + 2]!, numbers[at + 3]!);
        at += 4;
      }
    }
    const box: Box | undefined = scaling ? (own[0] <= own[2] && own[1] <= own[3] ? boxThrough(own, matrix) : undefined)
      : through[0] <= through[2] && through[1] <= through[3] ? through : undefined;
    return { box, point: [x, y], reach };
  }

  /**
   * Move the text place past the glyphs one text operator shows, as
   * pdf.js moves it (`CanvasGraphics.showText`) and as PDFium does, in
   * floats; true, with a finding, when the two put a glyph further apart
   * on the page than a float's rounding should (pdfjs-paint-check.ts,
   * `TextPlace`). `shown` holds glyphs and, from a `TJ` array, numbers.
   */
  private placeText(objs: CommonObjs, state: TextState, shown: unknown[]): boolean {
    const value = state.font !== null && objs.has(state.font) ? objs.get(state.font) : null;
    const font = value !== null && typeof value === 'object' ? value as PdfjsFont & { vertical?: boolean; fontMatrix?: unknown } : null;
    const upright = Boolean(font?.vertical);
    // pdf.js takes a negative size as its size, written the other way.
    const size = Math.abs(state.size);
    const direction = state.size < 0 ? -1 : 1;
    const unit = Array.isArray(font?.fontMatrix) && typeof font.fontMatrix[0] === 'number' ? font.fontMatrix[0] : 0.001;
    const advances: number[] = [];
    const glyphs: boolean[] = [];
    for (const item of shown) {
      if (typeof item === 'number') {
        advances.push(((upright ? 1 : -1) * item * size) / 1000);
        glyphs.push(false);
      } else if (item !== null && typeof item === 'object') {
        const glyph = item as PdfjsGlyph & { width?: unknown; isSpace?: unknown; vmetric?: unknown };
        const down = upright && Array.isArray(glyph.vmetric) && typeof glyph.vmetric[0] === 'number' ? -glyph.vmetric[0] : undefined;
        const width = down ?? (typeof glyph.width === 'number' ? glyph.width : 0);
        advances.push(width * size * unit + ((glyph.isSpace ? state.wordSpacing : 0) + state.charSpacing) * direction);
        glyphs.push(true);
      }
    }
    const { place, apart } = state.place.shown(advances, glyphs, state.hScale * direction, state.rise, upright);
    state.place = place;
    if (!(apart * matrixScales(state.ctm)[1] > TEXT_STEP_SHIFT)) return false;
    this.find('float_precision_lost', 'text placed by sums a float does not hold, which PDFium makes in floats and pdf.js in doubles');
    return true;
  }

  /**
   * Note the glyphs one text operator shows; true when they are a clip
   * pdf.js has no outlines for. In a font it has outlines for, `pending`
   * is told whether a glyph was shown as a clip and whether pdf.js added
   * one to its clip: it adds a glyph it has for the code (`isInFont`), and
   * shows nothing at all at a font size of 0, where other viewers clip to
   * whatever the font program gives the code, an empty outline included.
   */
  private readText(objs: CommonObjs, state: TextState, shown: unknown[], pending: PendingClip): boolean {
    const name = state.font;
    const value = name !== null && objs.has(name) ? objs.get(name) : null;
    const font = value !== null && typeof value === 'object' ? value as PdfjsFont : null;
    const hasOutlines = font !== null && !font.isType3Font && !font.missingFile && font.data instanceof Uint8Array && font.data.length > 0;
    // Any mode but fill, stroke, both or neither adds the text to the clip in pdf.js.
    const { mode } = state;
    // A font pdf.js could not make of its dictionary at all (a predefined
    // CMap it has no file for, a composite font whose characters it
    // cannot tell without one, a font with no name): the worker hands the
    // page the error's text in the font's place, and no glyph for any
    // code, so nothing is drawn and nothing clipped to, where PDFium
    // draws the program's glyphs, or a font of its own. Invisible text
    // (mode 3, a scan's text layer) no viewer draws.
    if (typeof value === 'string' && mode !== 3) {
      this.find('font_glyph_differs', `text shown in a font pdf.js could not load, and draws nothing for, where other viewers draw its glyphs [${value.slice(0, 120)}]`);
      return false;
    }
    // And a composite font whose CMap the two cut a string into codes by
    // in ways of their own (`codespaceFault`), where a viewer draws the text.
    if (font !== null && mode !== 3 && codespaceFault(font)) {
      this.find('font_glyph_differs', 'text shown in a composite font whose CMap cuts a string into codes otherwise than by one range of every one-byte or every two-byte code, which pdf.js and PDFium read differently');
      return false;
    }
    const clips = !(mode === 0 || mode === 1 || mode === 2 || mode === 3);
    if (clips && font?.isType3Font) {
      this.find('clip_text_without_outlines', `text shown in clipping mode ${String(mode)} in a Type3 font`);
      return false;
    }
    // The size the text is shown at, in points on the page; where it
    // cannot be followed, the largest there is.
    const through = largestScale(concatenated(state.textMatrix, state.ctm)) * Math.max(1, state.stretch);
    const followed = Math.abs(state.size) * through;
    // A size that is followed is the size, however large: a glyph shown
    // millions of points high is held to what a difference comes to
    // there, and so to none. Only one that cannot be followed is taken
    // for the largest a page holds.
    const size = Number.isNaN(followed) ? MAX_SHOWN_SIZE : followed;
    if (font?.isType3Font && name !== null) {
      // Its glyphs' own lists are read at the scale their space is drawn at.
      const matrix = matrixOf((font as { fontMatrix?: unknown }).fontMatrix) ?? [0.001, 0, 0, 0.001, 0, 0];
      const glyphSpace = followed * largestScale(matrix);
      this.glyphSpaceScale.set(name, Math.max(this.glyphSpaceScale.get(name) ?? 0, Number.isNaN(glyphSpace) ? Infinity : glyphSpace));
    }
    if (font !== null && !font.isType3Font && !hasOutlines && name !== null) {
      // Text in a font pdf.js draws from the system: noted, for the case
      // that the font dictionary embeds a program after all (`compare`).
      let shownIn = this.unloaded.get(name);
      if (!shownIn) this.unloaded.set(name, (shownIn = { font, codes: new Set(), drawn: false, unnoted: false }));
      for (const item of shown) {
        if (item === null || typeof item !== 'object') continue;
        if (mode !== 3) shownIn.drawn = true;
        const code = (item as PdfjsGlyph).originalCharCode;
        // Every code, in whatever order and mode it is shown: a set cut
        // off at its first codes is one the author chooses the contents of.
        if (shownIn.codes.size < MAX_FALLBACK_CODES || shownIn.codes.has(code)) shownIn.codes.add(code);
        else shownIn.unnoted = true;
      }
    }
    if (!hasOutlines || name === null) return clips;
    const asPath = clips || state.patternFill || state.patternStroke;
    let use = this.used.get(name);
    if (!use) this.used.set(name, (use = { font: font!, glyphs: new Map() }));
    for (const item of shown) {
      if (item === null || typeof item !== 'object') continue;
      const glyph = item as PdfjsGlyph;
      // A composed glyph is told apart by its code: two may share a base and an accent.
      const key = !glyph.isInFont ? `-${glyph.originalCharCode}`
        : glyph.accent ? `*${glyph.originalCharCode}` : `+${glyph.fontChar}`;
      let noted = use.glyphs.get(key);
      if (!noted) {
        const outline = (char: string) => {
          const id = `${name}_path_${char}`;
          const path = objs.has(id) ? objs.get(id) : undefined;
          return typeof path === 'string' ? path : undefined;
        };
        noted = {
          glyph, path: outline(glyph.fontChar), accentPath: glyph.accent ? outline(glyph.accent.fontChar) : undefined,
          asText: false, asPath: false, size: 0,
        };
        use.glyphs.set(key, noted);
      }
      if (size > noted.size) noted.size = size;
      if (asPath) noted.asPath = true;
      else noted.asText = true;
      if (clips) {
        pending.shown = true;
        if (glyph.isInFont && state.size !== 0) pending.added = true;
      }
    }
    return false;
  }

  // ----- comparing -----

  /**
   * After the last real page: ask pdf.js, through the probe page, which
   * font dictionary each of its fonts came from, and compare every glyph
   * noted with the program that dictionary embeds. `getPage` loads a page
   * of the document pdf.js was given.
   */
  async compare(getPage: (pageNumber: number) => Promise<PdfjsPage>): Promise<void> {
    if (this.finding || (this.used.size === 0 && this.unloaded.size === 0)) return;
    const programs = new Map<string, Set<PDFRawStream>>();
    const dictionaries = new Map<string, Set<PDFDict>>();
    // The fonts of a descriptor that names more than one font file.
    const several = new Set<string>();
    if (this.realPages !== null) {
      const page = await getPage(this.realPages + 1);
      const list = await page.getOperatorList();
      const names = list.fnArray.flatMap((fn, i) => (fn === this.ops.setFont ? [(list.argsArray[i] as unknown[])[0]] : []));
      page.cleanup();
      // One `Tf` per probe, in order; anything else and no font can be traced.
      if (names.length === this.probes.length) {
        names.forEach((name, i) => {
          if (typeof name !== 'string') return;
          let set = programs.get(name);
          if (!set) programs.set(name, (set = new Set()));
          for (const program of this.probes[i]!.programs) set.add(program);
          if (this.probes[i]!.several) several.add(name);
          let dicts = dictionaries.get(name);
          if (!dicts) dictionaries.set(name, (dicts = new Set()));
          dicts.add(this.probes[i]!.font);
        });
      }
    }
    const originals = new Map<PDFRawStream, Original | FontProgramError>();
    await withPdfDecodeBudget(async () => {
      // A font pdf.js fell back from: its dictionary embeds a program, and
      // pdf.js, which could not make a font of it, shows the text in a
      // system font by its characters, where PDFium and every viewer
      // built on FreeType draw the program's glyphs, whatever they are.
      // One byte does it (`indexToLocFormat` 2 in a TrueType `head`, which
      // FreeType reads as 1): the signer then reads `1 X 1 X` in a
      // sans-serif and Chrome shows what the program draws for those
      // codes. So text may be shown in such a font only where the
      // program draws nothing for it either. That has to be worked out:
      // where it cannot be (a program the readers here do not read as
      // FreeType does, a glyph PDFium's own lookup is not followed to, the
      // readers' work spent), text a viewer draws is refused like a glyph
      // of a loaded font that cannot be compared. Leaving it as it was
      // let any such fault, added to a program, carry text past the rule.
      // A descriptor that names several font files is asked about each:
      // PDFium loads the first of /FontFile, /FontFile2 and /FontFile3
      // that is a stream, whatever pdf.js made of the first that is
      // there, and other viewers need not choose as it does.
      for (const [name, { font, codes, drawn, unnoted }] of this.unloaded) {
        const traced = programs.get(name);
        // A font the probe page did not set embeds no program: every viewer draws its text from a font of its own.
        if (!traced) continue;
        const dicts = [...(dictionaries.get(name) ?? [])];
        for (const stream of traced) {
          try {
            let original = originals.get(stream);
            if (!original) {
              const data = viewerBytes(this.doc, stream);
              // No bytes are no font program to FreeType either: every
              // viewer then draws from a font of its own. Nothing else
              // is taken for none: FreeType asks every driver it was
              // built with, and bytes the readers here know no font by
              // (the sfnt tags 0xA5 `kbd` and 0xA5 `lst`, which its
              // TrueType driver opens) are a program that is not read.
              if (data.length === 0) continue;
              // The two programs real tools embed that pdf.js makes no
              // font of and the readers here do not read are left as
              // they were: see the module comment for what that leaves open.
              if (embeddedByRealTools(data)) continue;
              try {
                original = readOriginal(data);
              } catch (err) {
                if (!(err instanceof FontProgramError)) throw err;
                original = err;
              }
              originals.set(stream, original);
            }
            if (original instanceof FontProgramError) throw original;
            const program = original;
            if (unnoted) {
              this.find('font_glyph_unreadable', 'text shown in a font pdf.js fell back from in more distinct codes than a font of two-byte codes has, which are not all asked about');
              return;
            }
            const mapped = dicts.map((dict) => compositeMapFault(this.doc, dict)).find((fault) => fault !== null);
            if (mapped && codes.size > 0) {
              this.find('font_glyph_differs', mapped);
              return;
            }
            if ([...codes].some((code) => dicts.some((dict) => fallbackCodeDrawn(this.doc, dict, dicts, font, program, code, this.budget)))) {
              this.find('font_glyph_differs', 'text shown in a font pdf.js fell back from to a system font, where other viewers draw the glyphs of its embedded program');
              return;
            }
          } catch (err) {
            if (!(err instanceof FontProgramError)) throw err;
            // What the program gives a shown code is not worked out.
            // Invisible text (mode 3, a scan's text layer) no viewer
            // draws, whatever the program holds.
            if (!drawn) continue;
            this.find('font_glyph_unreadable', `text shown in a font pdf.js fell back from, whose embedded program is not shown to draw nothing for it [${err.message}]`);
            return;
          }
        }
      }
      for (const [name, use] of this.used) {
        const traced = programs.get(name);
        if (!traced || traced.size !== 1 || several.has(name)) {
          this.find('font_glyph_unreadable', 'a font pdf.js draws from cannot be traced to one embedded program');
          return;
        }
        const [stream] = traced as unknown as [PDFRawStream];
        let original = originals.get(stream);
        if (!original) {
          try {
            original = readOriginal(viewerBytes(this.doc, stream));
          } catch (err) {
            if (!(err instanceof FontProgramError)) throw err;
            original = err;
          }
          originals.set(stream, original);
        }
        // Several dictionaries under one name: pdf.js draws them all as the
        // one it loaded first.
        const dicts = [...(dictionaries.get(name) ?? [])];
        if (dicts.some((dict) => !sameFontDictionary(this.doc, dicts[0]!, dict))) {
          this.find('font_glyph_differs', 'two font dictionaries that differ, which pdf.js draws as one font and other viewers as two');
          return;
        }
        try {
          const mapped = dicts.map((dict) => compositeMapFault(this.doc, dict)).find((fault) => fault !== null);
          if (mapped && use.glyphs.size > 0) {
            this.find('font_glyph_differs', mapped);
            return;
          }
          if (original instanceof FontProgramError) throw original;
          this.compareFont(use, original, dicts);
        } catch (err) {
          if (!(err instanceof FontProgramError)) throw err;
          this.find('font_glyph_unreadable', err.message);
        }
        if (this.finding) return;
      }
    });
  }

  /** Every noted glyph of one pdf.js font against the program it came from, which the font dictionaries `dicts` embed. */
  private compareFont(use: FontUse, original: Original, dicts: PDFDict[]): void {
    const data = use.font.data!;
    const rewrittenFlavour = sfntFlavour(data);
    if ((original.kind === 'truetype') !== (rewrittenFlavour === 'truetype') || rewrittenFlavour === null) {
      throw new FontProgramError('a font program pdf.js read as another kind of font than FreeType does');
    }
    const glyphIdOf = rewrittenGlyphIds(data);
    const source = glyphSource(original, data, this.budget);
    this.compared.fonts++;

    // pdf.js's TrueType repair unmaps the codes of the glyphs it emptied,
    // which is asked of the font it wrote only for a code that needs it.
    let written: TrueTypeProgram | undefined;
    let emptiedAny: boolean | undefined;
    const repair: Repair | undefined = original.kind !== 'truetype' ? undefined : {
      emptied: (gid) => (written ??= new TrueTypeProgram(data)).glyphOutline(gid, this.budget).path.length === 0,
      emptiedAny: () => (emptiedAny ??= repairEmptiedGlyphs(original.program, (written ??= new TrueTypeProgram(data)), this.budget)),
    };
    // In a simple TrueType font PDFium finds a code's glyph by rules of its
    // own (font-pdfium-glyph.ts): the glyph it draws must be the one pdf.js
    // draws, or one of the same outline.
    const pdfiumGlyph = original.kind === 'truetype' ? pdfiumGlyphs(this.doc, dicts, use.font, original.program) : undefined;
    const sameOutline = (first: number, second: number): boolean => {
      if (original.kind !== 'truetype' || first === second) return true;
      const [a, b] = [original.program.glyphPath(first, this.budget), original.program.glyphPath(second, this.budget)];
      return a.length === b.length && a.every((value, i) => value === b[i]);
    };
    // A simple Type 1 or CFF font finds a glyph by the name its encoding
    // gives the code, in both viewers, but not always the same name:
    // PDFium reads /Encoding /MacExpertEncoding, given as a name, as
    // /WinAnsiEncoding, so `1` is the old-style figure to pdf.js and the
    // lining one to PDFium.
    const simple = dicts.length > 0 && dicts.every((dict) => this.doc.context.lookup(dict.get(N('Subtype'))) !== N('Type0'));
    const expertByName = original.kind !== 'truetype' && simple && dicts.some((dict) => namesMacExpert(this.doc, dict));
    // And /PDFDocEncoding, as a name or as a dictionary's /BaseEncoding,
    // it reads as that, where pdf.js, which has no such encoding for a
    // font, goes by the program's own or by /StandardEncoding: the glyph
    // of the name PDFium's table has for a code must be the one pdf.js
    // draws (`pdfDocFault`).
    const pdfDoc = original.kind !== 'truetype' && simple ? { program: original.program, dict: dicts[0]! } : undefined;
    for (const { glyph, path, accentPath, asText, asPath, size } of use.glyphs.values()) {
      // How many times larger than GLYPH_TOLERANCE_SIZE the glyph is shown:
      // lengths are held to their tolerance divided by it, areas by its square.
      const enlarged = Math.max(1, size / GLYPH_TOLERANCE_SIZE);
      const pointTolerance = GLYPH_POINT_TOLERANCE / enlarged;
      if (expertByName && glyphNameOf(use.font, glyph.originalCharCode) !== winAnsiName(glyph.originalCharCode)) {
        this.find('font_glyph_differs', 'a shown code of a font that names /MacExpertEncoding, which PDFium reads as /WinAnsiEncoding and so as another glyph name');
        return;
      }
      if (pdfDoc && !glyph.isInFont) {
        const fault = pdfDocFault(this.doc, pdfDoc.dict, pdfDoc.program, glyph.originalCharCode, undefined, this.budget);
        if (fault) {
          this.find('font_glyph_differs', fault);
          return;
        }
      }
      if (!glyph.isInFont) {
        // pdf.js draws nothing for a code it has no glyph for: a code no
        // viewer has a glyph for, only when the glyph the program gives the
        // code in the other viewers, glyph 0 where it gives none, is one
        // they draw nothing for.
        const drawnElsewhere = dicts.length === 0 ? 'a font dictionary that cannot be traced'
          : dicts.map((dict) => unmappedCodeDrawn(this.doc, dict, use.font, original, glyph.originalCharCode, this.budget, repair)).find((what) => what !== null);
        if (drawnElsewhere) {
          this.find('font_glyph_differs', `pdf.js has no glyph for a shown code of a ${original.kind} font, where other viewers draw ${drawnElsewhere}`);
          return;
        }
        // And the glyph PDFium finds for the code by its own rules must be one it draws nothing for, glyph 0 too.
        if (pdfiumGlyph && !sameOutline(pdfiumGlyph(glyph.originalCharCode), -1)) {
          this.find('font_glyph_differs', 'pdf.js has no glyph for a shown code of a truetype font, where PDFium draws the glyph its own lookup finds');
          return;
        }
        continue;
      }
      // A Type 1 program with no `.notdef`: pdf.js draws its first glyph
      // for a code that names none, FreeType an empty one of its own.
      if (original.kind === 'type1' && !original.program.hasNotdef) {
        const name = glyphNameOf(use.font, glyph.originalCharCode);
        if (name === undefined || original.program.glyphIndex(name) < 0) {
          this.find('font_glyph_differs', 'pdf.js draws a glyph for a shown code that names none in a Type 1 font with no .notdef, where other viewers draw nothing');
          return;
        }
      }
      if (path === undefined || (glyph.accent && accentPath === undefined)) {
        throw new FontProgramError('pdf.js built no outline for a glyph it shows');
      }
      let drawn = pdfjsGlyphPath(path);
      // A glyph pdf.js composes of two (`seac`) is drawn as its base, then its accent moved into place.
      let glyphId = glyphIdOf(glyph.fontChar);
      if (glyph.accent) {
        const accent = pdfjsGlyphPath(accentPath!);
        const { x, y } = glyph.accent.offset;
        drawn = drawn && accent && [...drawn, ...translated(accent, x, y)];
        const composed = use.font.toFontChar?.[glyph.originalCharCode];
        if (typeof composed !== 'number') throw new FontProgramError('a composed glyph pdf.js does not name');
        glyphId = glyphIdOf(String.fromCodePoint(composed));
      }
      if (drawn === undefined) throw new FontProgramError('pdf.js built an outline that is not a path');
      const { path: outline, matrix, browserShift, flex1AsPdfjs: variant, index } = source(glyphId);
      if (pdfDoc) {
        const fault = pdfDocFault(this.doc, pdfDoc.dict, pdfDoc.program, glyph.originalCharCode, index ?? 0, this.budget);
        if (fault) {
          this.find('font_glyph_differs', fault);
          return;
        }
      }
      // A code for which pdf.js draws glyph 0, in a simple Type 1 or CFF
      // font: the program has no glyph of the code's name, FreeType
      // gives glyph 0 as well, and PDFium goes on to look for the name's
      // character among the glyph names. (Where pdf.js found a glyph,
      // by the name or by the program's own encoding, as LibreOffice's
      // Type 1 subsets are read, the name is one the program has.)
      if (original.kind !== 'truetype' && simple && !index) {
        const name = glyphNameOf(use.font, glyph.originalCharCode);
        if (name === undefined || !namedIn(original.program).names.has(name)) {
          const found = dicts.map((dict) => glyphByCharacter(this.doc, dict, use.font, original.program, glyph.originalCharCode, this.budget, index)).find((what) => what !== null);
          if (found) {
            this.find('font_glyph_differs', `a shown code of a ${original.kind} font whose name the program has no glyph of: PDFium draws ${found}, pdf.js another glyph or none`);
            return;
          }
        }
      }
      if (pdfiumGlyph && index !== undefined && !sameOutline(pdfiumGlyph(glyph.originalCharCode), index)) {
        this.find('font_glyph_differs', `glyph ${index} of a truetype font: pdf.js draws it for a shown code for which PDFium's own lookup finds another glyph`);
        return;
      }
      const expected = bounded(pathBox(outline, matrix));
      const drawnBox = pathBox(drawn, IDENTITY);
      this.compared.glyphs++;
      // The browser moves a glyph of the font pdf.js rewrote as FreeType
      // moves one of the original; pdf.js's own outline stays where it is.
      // Where pdf.js draws its own outline, unmoved, a bearing within the
      // point tolerance moves the whole glyph by that and nothing in it:
      // it is compared as moved (Ghostscript's subsets are a unit off),
      // while what it moves the glyph by on the page stays under
      // GLYPH_BEARING_SHIFT: a unit of 1000 to the em is nothing at 12
      // points, two thirds of a point in a heading of 675, and 50 points
      // of the page at 50000, where pdf.js clips or fills the glyph that
      // far from where PDFium does. A larger bearing is compared unmoved,
      // and so refused.
      const slight = Math.abs(browserShift) <= GLYPH_POINT_TOLERANCE && !(Math.abs(browserShift) * size > GLYPH_BEARING_SHIFT);
      const shifts: number[] = [];
      if (asText) shifts.push(browserShift);
      if (asPath && !(asText && slight)) shifts.push(slight ? browserShift : 0);
      for (const shift of shifts) {
        const view = moved(drawnBox, shift);
        // The boxes tell a glyph from another at any size; what is held
        // to the size it is shown at is how the two outlines fill them.
        if (boxesDiffer(view, expected)) {
          this.find(
            'font_glyph_differs',
            `glyph ${glyphId} of a ${original.kind} font: pdf.js draws ${boxText(view)}, the font program ${boxText(expected)}`,
          );
          return;
        }
        // The boxes agree; what the outlines fill must too. Nearly always
        // they are the same segments, each point within a font unit of its
        // twin; when they are not, the area between them is measured.
        if (samePath(drawn, shift, outline, matrix, pointTolerance)) continue;
        const edges = outlineEdges(outline, matrix);
        const drawnEdges = outlineEdges(drawn, IDENTITY, shift);
        if (sameEdges(drawnEdges, edges, pointTolerance)) continue;
        const sliverWidth = GLYPH_SLIVER_WIDTH / enlarged;
        const areaTolerance = GLYPH_AREA_TOLERANCE / enlarged ** 2;
        const { area: difference, wide } = coverageDifference(drawnEdges, edges, this.budget, sliverWidth);
        if (difference > this.compared.largestDifference) this.compared.largestDifference = difference;
        // Past the plain allowance, only a sliver passes: thin across, one way or the other, and small in all.
        const sliver = difference <= GLYPH_SLIVER_AREA / enlarged ** 2 && Math.min(
          wide, wide <= areaTolerance ? 0 : coverageDifference(transposed(drawnEdges), transposed(edges), this.budget, sliverWidth).wide,
        ) <= areaTolerance;
        // Or pdf.js's reading of `flex1`, proven to be that and no more:
        // the browser draws the font pdf.js rewrote, and reads the curve
        // as FreeType does, so this difference is on no page at any size.
        const flexed = !sliver && !asPath && difference <= GLYPH_FLEX1_AREA && variant !== undefined
          && readsFlex1AsPdfjs(drawnEdges, variant(), outline, matrix, pointTolerance);
        if (difference > areaTolerance && !sliver && !flexed) {
          this.find(
            'font_glyph_differs',
            `glyph ${glyphId} of a ${original.kind} font: pdf.js and the font program fill different shapes, ${difference.toFixed(4)} of an em square apart`,
          );
          return;
        }
      }
    }
  }
}

/** How deep `sameFontDictionary` follows two font dictionaries (a Type0 font's descendant, its descriptor, a CMap's own entries). */
const MAX_FONT_DICTIONARY_DEPTH = 12;

/**
 * Whether two font dictionaries are one font: the same entries, each the
 * same value by its type, references followed (the same widths in two
 * arrays are the same widths), the obsolete /Name aside, which no viewer
 * draws by.
 *
 * pdf.js keeps one translated font for every font dictionary over one
 * /FontDescriptor whose digest is the same (`preEvaluateFont`, `loadFont`),
 * and draws all of them with the encoding of the first it loaded. The
 * digest reads less than a viewer does: a number and a name in
 * /Differences are the same text to it and the entries are joined with
 * commas, so `[65 /A 65 /B]` and `[65 /A /65 /B]` are one font to pdf.js,
 * as are `[65 /B /A]` and `[65 /B,A]`; it does not read /Subtype, a
 * descendant's /DW or which key of an /Encoding dictionary a name stands
 * under. PDFium and poppler read each dictionary for itself. So the
 * dictionaries pdf.js gives one name (the probe page says which) must be
 * equal in everything.
 */
function sameFontDictionary(doc: PDFDocument, first: PDFDict, second: PDFDict): boolean {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const bytesOf = (value: PDFString | PDFHexString) => Buffer.from(value.asBytes());
  const same = (left: PDFObject | undefined, right: PDFObject | undefined, depth: number): boolean => {
    const [a, b] = [resolve(left), resolve(right)];
    if (a === b) return true;
    if (a === undefined || b === undefined || depth > MAX_FONT_DICTIONARY_DEPTH) return false;
    if (a instanceof PDFName) return b instanceof PDFName && a.decodeText() === b.decodeText();
    if (a instanceof PDFNumber) return b instanceof PDFNumber && a.asNumber() === b.asNumber();
    if (a instanceof PDFString || a instanceof PDFHexString) {
      return (b instanceof PDFString || b instanceof PDFHexString) && bytesOf(a).equals(bytesOf(b));
    }
    if (a instanceof PDFArray) {
      return b instanceof PDFArray && a.size() === b.size() && a.asArray().every((value, i) => same(value, b.get(i), depth + 1));
    }
    const sameEntries = (x: PDFDict, y: PDFDict, skip?: PDFName): boolean => {
      const keys = x.keys().filter((key) => key !== skip);
      return keys.length === y.keys().filter((key) => key !== skip).length && keys.every((key) => same(x.get(key), y.get(key), depth + 1));
    };
    if (a instanceof PDFStream) {
      return b instanceof PDFRawStream && a instanceof PDFRawStream && sameEntries(a.dict, b.dict) && Buffer.from(a.contents).equals(Buffer.from(b.contents));
    }
    // Booleans and null are one object each, told by identity above.
    return a instanceof PDFDict && b instanceof PDFDict && !(b instanceof PDFStream) && sameEntries(a, b, depth === 0 ? N('Name') : undefined);
  };
  return same(first, second, 0);
}

/**
 * Whether pdf.js's outline of a glyph (`drawnEdges`) is the program's own,
 * read with pdf.js's rule for `flex1` (`variant`), and that reading leaves
 * every point within GLYPH_SLIVER_WIDTH of where FreeType's (`outline`)
 * puts it. The two readings are compared operator for operator, which a
 * line that closes a contour may break (the curve's end is where pdf.js
 * and FreeType part, so one contour ends short of its start); pdf.js's own
 * outline may also hold a line of no length, so it is compared as edges.
 */
function readsFlex1AsPdfjs(drawnEdges: number[], variant: GlyphPath, outline: GlyphPath, matrix: Matrix, pointTolerance: number): boolean {
  if (!sameEdges(drawnEdges, outlineEdges(variant, matrix), pointTolerance)) return false;
  const [a, b, c, d, e, f] = matrix;
  const inEms = variant.slice();
  for (let i = 0; i < inEms.length;) {
    const count = inEms[i] === OP_QUAD ? 4 : inEms[i] === OP_CUBIC ? 6 : 2;
    for (let k = 1; k <= count; k += 2) {
      const x = variant[i + k]!;
      const y = variant[i + k + 1]!;
      inEms[i + k] = a * x + c * y + e;
      inEms[i + k + 1] = b * x + d * y + f;
    }
    i += count + 1;
  }
  return samePath(inEms, 0, outline, matrix, GLYPH_SLIVER_WIDTH);
}

// The characters a Type 1 or CFF program's glyph names stand for, and the names themselves, worked out once for a program.
interface NamedGlyphs {
  characters: Map<number, number[]>;
  names: Set<string>;
  /** The first glyph of each name, which is the one FreeType finds by it. */
  first: Map<string, number>;
}
const NAMED_CHARACTERS = new WeakMap<object, NamedGlyphs>();
function namedIn(program: CffProgram | Type1Program): NamedGlyphs {
  let named = NAMED_CHARACTERS.get(program);
  if (!named) {
    const names = program.glyphNames();
    const first = new Map<string, number>();
    for (const [gid, name] of names) if (!first.has(name)) first.set(name, gid);
    NAMED_CHARACTERS.set(program, (named = { characters: namedCharacters(names), names: new Set(names.map(([, name]) => name)), first }));
  }
  return named;
}

/**
 * What is wrong with `code` of the simple Type 1 or CFF font `dict`, shown
 * under /PDFDocEncoding, or `null`. PDFium draws the glyph of the name its
 * table has for the code (font-pdfium-glyph.ts, `pdfDocName`); pdf.js drew
 * glyph `drawn` of the program (0 for the empty glyph it draws for a name
 * the program lacks), or, with `drawn` undefined, has no glyph for the
 * code and draws nothing. The two must be one glyph, or two of one
 * outline; and where pdf.js draws nothing, PDFium's glyph must be one with
 * no outline. A code PDFium's table has no name for, and a name the
 * program has no glyph of, send PDFium looking by ways that are not
 * followed here, and are refused. `null` too for a code /Differences
 * names, and in a font that does not go by /PDFDocEncoding.
 */
function pdfDocFault(
  doc: PDFDocument, dict: PDFDict, program: CffProgram | Type1Program, code: number, drawn: number | undefined, budget: FontReadBudget,
): string | null {
  const name = pdfDocName(doc, dict, code);
  if (name === undefined) return null;
  if (name === '') return 'a shown code of a font under /PDFDocEncoding that the encoding has no name for, where PDFium looks for a glyph by other ways';
  const theirs = namedIn(program).first.get(name);
  if (theirs === undefined) return `a shown code of a font under /PDFDocEncoding whose name there, ${name}, the program has no glyph of, where PDFium looks for one by other ways`;
  if (theirs === drawn) return null;
  const found = program.glyphPath(theirs, budget);
  const outline = drawn === undefined ? [] : program.glyphPath(drawn, budget);
  const same = drawn === undefined ? pathBox(found, IDENTITY) === null : found.length === outline.length && found.every((value, i) => value === outline[i]);
  return same ? null : `a shown code of a font under /PDFDocEncoding: PDFium draws the glyph ${name}, pdf.js ${drawn === undefined ? 'nothing' : 'another glyph'}`;
}

/**
 * What is wrong with the /CIDToGIDMap of the composite font `dict`, or
 * `null`: for a font text is shown in, whose program pdf.js or PDFium
 * draws from.
 *
 *   - A stream on a descendant that is not /CIDFontType2. The map belongs
 *     to TrueType outlines. Over a CFF program pdf.js ignores it (a
 *     name-keyed one) or reads it the other way round, glyph to
 *     identifier (a CID-keyed one); PDFium takes each identifier's glyph
 *     from it. /Identity, a name, neither reads there.
 *   - A stream of an odd number of bytes. pdf.js makes a glyph index of
 *     the last byte alone (`byte << 8`, for want of a second); PDFium
 *     takes the identifier it stands for as one past the map, and draws
 *     nothing. Tools write two bytes for every identifier.
 */
function compositeMapFault(doc: PDFDocument, dict: PDFDict): string | null {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  if (resolve(dict.get(N('Subtype'))) !== N('Type0')) return null;
  const descendants = resolve(dict.get(N('DescendantFonts')));
  const descendant = descendants instanceof PDFArray ? resolve(descendants.size() > 0 ? descendants.get(0) : undefined) : descendants;
  if (!(descendant instanceof PDFDict)) return null;
  const map = resolve(descendant.get(N('CIDToGIDMap')));
  if (!(map instanceof PDFStream)) return null;
  if (resolve(descendant.get(N('Subtype'))) !== N('CIDFontType2')) {
    return 'text shown in a composite font with a /CIDToGIDMap stream on a font that is not /CIDFontType2, which pdf.js and PDFium read differently';
  }
  if (!(map instanceof PDFRawStream)) return 'text shown in a composite font whose /CIDToGIDMap cannot be read';
  return decodedMap(doc, map).length % 2 === 1
    ? 'text shown in a composite font with a /CIDToGIDMap of an odd number of bytes, whose last pdf.js alone makes a glyph of' : null;
}

/**
 * What PDFium draws for `code` of the simple Type 1 or CFF font `dict`
 * when the program has no glyph of the name the code stands for, where
 * pdf.js draws nothing, or the empty glyph 0: `null` when PDFium draws
 * nothing more either. FreeType gives glyph 0 for a name a program lacks,
 * and PDFium then looks the name's character up in the Unicode charmap
 * FreeType makes of the program's glyph names, where `uni0041`, or
 * `A.alt`, is the letter A: digits named `uni0030` to `uni0039` under
 * /WinAnsiEncoding are blank on the signing page and plain in Chrome. So
 * no glyph with an outline may be named for a character the code can
 * stand for (font-pdfium-glyph.ts, `fallbackCharacters`), but the glyph
 * pdf.js itself drew for the code (`drawn`, its index in the program),
 * or one of the same outline: pdf.js finds `B` for the name `uni0042`
 * as well.
 */
function glyphByCharacter(
  doc: PDFDocument, dict: PDFDict, font: PdfjsFont, program: CffProgram | Type1Program, code: number, budget: FontReadBudget, drawn?: number,
): string | null {
  const { characters } = namedIn(program);
  const outline = drawn === undefined ? undefined : program.glyphPath(drawn, budget);
  for (const character of fallbackCharacters(doc, dict, code, glyphNameOf(font, code))) {
    for (const gid of characters.get(character) ?? []) {
      if (gid === 0 || gid === drawn) continue;
      const found = program.glyphPath(gid, budget);
      if (pathBox(found, IDENTITY) === null) continue;
      // The glyph pdf.js drew, under another name, is no difference.
      if (outline && found.length === outline.length && found.every((value, i) => value === outline[i])) continue;
      return 'a glyph PDFium finds by the character its name stands for';
    }
  }
  return null;
}

// Read once for a font, however many of its codes are asked about.
const SUBTABLES = new WeakMap<Uint8Array, ReturnType<typeof cmapSubtables>>();
function subtablesOf(data: Uint8Array): ReturnType<typeof cmapSubtables> {
  if (!SUBTABLES.has(data)) SUBTABLES.set(data, cmapSubtables(data));
  return SUBTABLES.get(data);
}
const DECODED_MAPS = new WeakMap<PDFRawStream, Uint8Array>();
function decodedMap(doc: PDFDocument, map: PDFRawStream): Uint8Array {
  let bytes = DECODED_MAPS.get(map);
  if (!bytes) DECODED_MAPS.set(map, (bytes = viewerBytes(doc, map)));
  return bytes;
}

const NO_BREAK_SPACE = 0xa0;
/** Where Mac OS Roman, the encoding of a Macintosh `cmap` subtable, has the no-break space: its one blank past ASCII. */
const MAC_NO_BREAK_SPACE = 0xca;

/** The glyph name pdf.js gives `code` in a simple font: by /Differences, else by the encoding under them. */
function glyphNameOf(font: PdfjsFont, code: number): string | undefined {
  const name = font.differences?.[code] ?? font.defaultEncoding?.[code];
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/**
 * What the viewers built on FreeType draw for `code`, a code the font
 * dictionary `dict` shows and pdf.js has no glyph for (and so draws
 * nothing): `null` when they draw nothing either, else what they draw, for
 * the refusal.
 *
 * pdf.js leaves a code without a glyph in two cases that look alike from
 * outside. The font program maps the code to a glyph with no outline: a
 * space, in nearly every file with a TrueType font, which pdf.js unmaps
 * and every viewer draws as nothing. Or the program does not map the code
 * at all: FreeType then gives glyph 0, `.notdef`, which PDFium and poppler
 * draw, a box in most TrueType fonts and whatever its author drew in a
 * crafted one. So the glyph is looked up in the original program as the
 * other viewers would, and its outline must be empty:
 *
 * - a composite font: the glyph of the code's character identifier, through
 *   /CIDToGIDMap for TrueType outlines and the charset for CFF ones. One
 *   past the last glyph, or outside the charset, is not loaded at all;
 * - a simple TrueType font: the glyph its `cmap` gives the code. Viewers
 *   pick a subtable and a key by rules of their own (the code; in a symbol
 *   subtable the code in the range F000 to F2FF; in a Unicode or Macintosh
 *   one what the code's glyph name stands for), so every subtable is asked,
 *   under each key a viewer reads it by. Where every one has a glyph with
 *   no outline for the code, that is what any viewer draws. Where one has
 *   none, a viewer reading that subtable draws glyph 0, which must then be
 *   empty too. (A glyph with an outline is one pdf.js would have found,
 *   unless its repair emptied it: see below.);
 * - any other simple font: glyph 0, which FreeType gives a name the
 *   program lacks.
 *
 * There is a third case, in a TrueType font: pdf.js found the code's glyph
 * and its repair emptied it, where FreeType draws it. pdf.js unmaps the
 * code then as it does a space's. `repair` says what the repair emptied.
 * In a composite font the code's glyph is the one glyph any viewer has for
 * it, so the answer above already covers it: the glyph has an outline in
 * the original, whatever pdf.js made of it. In a simple font a glyph with
 * an outline that some subtable gives the code is refused when the repair
 * emptied that glyph. And pdf.js, like PDFium, may find a simple font's
 * glyph without the `cmap`, by its name in `post`, which is not read here:
 * so in a font where the repair emptied any glyph FreeType draws, a code
 * passes only on the first footing, a glyph with no outline in every
 * subtable, which a viewer takes before it looks further. Glyph 0 being
 * empty is not enough there.
 */
function unmappedCodeDrawn(
  doc: PDFDocument, dict: PDFDict, font: PdfjsFont, original: Original, code: number, budget: FontReadBudget, repair?: Repair,
): string | null {
  const inked = (gid: number): boolean => {
    if (original.kind === 'truetype') return original.program.glyphOutline(gid, budget).path.length > 0;
    return pathBox(original.program.glyphPath(gid, budget), IDENTITY) !== null;
  };
  const notdef = () => (inked(0) ? 'the font\'s glyph 0' : null);
  // Glyph 0, in a simple TrueType font: or a glyph found by a way not followed here, which the repair may have emptied.
  const notdefOrUnknown = () => notdef() ?? (repair?.emptiedAny() ? 'a glyph that may be one pdf.js\'s repair emptied' : null);
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  if (resolve(dict.get(N('Subtype'))) !== N('Type0')) {
    if (original.kind !== 'truetype') return glyphByCharacter(doc, dict, font, original.program, code, budget) ?? notdef();
    const { program } = original;
    const subtables = subtablesOf(program.data);
    if (!subtables) throw new FontProgramError('a TrueType font program with a cmap this reader does not follow');
    // With no cmap at all PDFium takes the code for the glyph index.
    if (subtables.length === 0) return inked(code) ? 'the glyph whose index is the code' : notdefOrUnknown();
    const mapped = font.toUnicode?._map?.[code];
    const unicode = typeof mapped === 'string' && mapped !== '' ? mapped.codePointAt(0)! : code;
    for (const subtable of subtables) {
      let keys: number[];
      if (subtable.platform === 3 && subtable.encoding === 0) keys = [code, 0xf000 + code, 0xf100 + code, 0xf200 + code];
      else if (subtable.platform === 1) keys = [code, unicode === NO_BREAK_SPACE ? MAC_NO_BREAK_SPACE : unicode < 128 ? unicode : code];
      else if (subtable.platform === 0 || (subtable.platform === 3 && (subtable.encoding === 1 || subtable.encoding === 10))) keys = [code, unicode];
      else keys = [code];
      let blank = false;
      for (const key of keys) {
        const gid = subtable.glyph(key);
        if (gid === undefined) throw new FontProgramError('a TrueType font program with a cmap this reader does not follow');
        // FreeType takes an index past the last glyph for none.
        if (gid <= 0 || gid >= program.glyphCount) continue;
        if (!inked(gid)) blank = true;
        else if (repair?.emptied(gid)) return 'a glyph pdf.js\'s repair emptied';
      }
      // A viewer that reads this subtable finds no glyph for the code, and draws glyph 0.
      if (!blank) return notdefOrUnknown();
    }
    return null;
  }
  // A composite font: the code's character identifier, then its glyph.
  const encoding = resolve(dict.get(N('Encoding')));
  const identity = encoding === N('Identity-H') || encoding === N('Identity-V');
  const cid = identity ? code : font.cMap?._map?.[code];
  if (typeof cid !== 'number' || !Number.isInteger(cid) || cid < 0) {
    throw new FontProgramError('a shown code the font\'s CMap gives no character identifier');
  }
  const descendants = resolve(dict.get(N('DescendantFonts')));
  const descendant = descendants instanceof PDFArray ? resolve(descendants.size() > 0 ? descendants.get(0) : undefined) : descendants;
  if (!(descendant instanceof PDFDict)) throw new FontProgramError('a composite font without a descendant');
  let gid: number;
  if (resolve(descendant.get(N('Subtype'))) === N('CIDFontType2')) {
    const map = resolve(descendant.get(N('CIDToGIDMap')));
    if (map === undefined || map === N('Identity')) {
      gid = cid;
    } else if (map instanceof PDFRawStream) {
      const bytes = decodedMap(doc, map);
      // Past the end of the map viewers need not agree.
      if (2 * cid + 1 >= bytes.length) throw new FontProgramError('a shown code past the end of the font\'s /CIDToGIDMap');
      gid = (bytes[2 * cid]! << 8) | bytes[2 * cid + 1]!;
    } else {
      throw new FontProgramError('a /CIDToGIDMap that is neither /Identity nor a stream');
    }
  } else if (original.kind === 'cff') {
    gid = original.program.glyphOfCid(cid);
  } else {
    throw new FontProgramError('a composite font whose glyphs this reader cannot find by character identifier');
  }
  return gid >= 0 && inked(gid) ? 'the glyph of the code\'s character identifier' : null;
}

/**
 * Whether `data` is one of the two font programs that real tools embed,
 * pdf.js makes no font of and the readers here do not read. A TrueType
 * collection: WeasyPrint embeds one whole for some families (Noto Sans
 * CJK), and pdf.js finds no font of the dictionary's name in it. And a
 * TrueType program with no `glyf` table, which holds bitmaps and no
 * outline for FreeType to draw: Chrome and Firefox embed Noto Color Emoji
 * so, as `CBDT` and `CBLC`. Text in a font pdf.js fell back from with such
 * a program is accepted unread, since every document of those tools that
 * shows a CJK character or an emoji would be refused otherwise; any other
 * program that cannot be read refuses it.
 */
function embeddedByRealTools(data: Uint8Array): boolean {
  if (data.length >= 4 && String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!) === 'ttcf') return true;
  if (sfntFlavour(data) !== 'truetype') return false;
  try {
    return sfntTable(data, 'glyf') === undefined;
  } catch (err) {
    if (err instanceof FontProgramError) return false;
    throw err;
  }
}

/**
 * Whether the viewers built on FreeType draw something for `code` of the
 * font dictionary `dict` from the embedded program `original`, in a font
 * pdf.js fell back from (and so draws from the system): the glyph of the
 * code's character identifier in a composite font; in a simple TrueType
 * font the glyph PDFium's own lookup finds, glyph 0 when it finds none;
 * in a simple Type 1 or CFF font the glyph of the name pdf.js gives the
 * code, else what PDFium finds by the name's character, else glyph 0.
 */
function fallbackCodeDrawn(
  doc: PDFDocument, dict: PDFDict, dicts: PDFDict[], font: PdfjsFont, original: Original, code: number, budget: FontReadBudget,
): boolean {
  const subtype = dict.get(N('Subtype'));
  if ((subtype instanceof PDFRef ? doc.context.lookup(subtype) : subtype) === N('Type0')) {
    return unmappedCodeDrawn(doc, dict, font, original, code, budget) !== null;
  }
  if (original.kind === 'truetype') {
    const gid = pdfiumGlyphs(doc, dicts, font, original.program)!(code);
    return gid >= 0 && gid < original.program.glyphCount && original.program.glyphOutline(gid, budget).path.length > 0;
  }
  const { program } = original;
  const inked = (gid: number) => pathBox(program.glyphPath(gid, budget), IDENTITY) !== null;
  const name = glyphNameOf(font, code);
  const named = name === undefined ? [] : program.glyphNames().filter(([, glyph]) => glyph === name).map(([gid]) => gid);
  if (named.length > 0) return named.some(inked);
  return glyphByCharacter(doc, dict, font, program, code, budget) !== null || inked(0);
}

/**
 * For a simple TrueType font, the glyph PDFium draws for each code
 * (font-pdfium-glyph.ts); undefined for a composite font, where the code's
 * character identifier names the glyph in every viewer. `dicts` are the
 * font dictionaries pdf.js draws as the font `font`, which are one font in
 * everything a viewer reads.
 */
function pdfiumGlyphs(doc: PDFDocument, dicts: PDFDict[], font: PdfjsFont, program: TrueTypeProgram): ((code: number) => number) | undefined {
  const dict = dicts[0];
  if (!dict) throw new FontProgramError('a font dictionary that cannot be traced');
  const subtype = dict.get(N('Subtype'));
  const resolved = subtype instanceof PDFRef ? doc.context.lookup(subtype) : subtype;
  if (resolved === N('Type0')) return undefined;
  // PDFium reads a TrueType program under any other /Subtype by the rules of that kind of font, which are not worked out here.
  if (resolved !== N('TrueType')) throw new FontProgramError('a TrueType font program in a font dictionary that is not /TrueType');
  const subtables = subtablesOf(program.data);
  if (!subtables) throw new FontProgramError('a TrueType font program with a cmap this reader does not follow');
  const mapped = (code: number): number | undefined => {
    const value = font.toUnicode?._map?.[code];
    return typeof value === 'string' && value !== '' ? value.codePointAt(0) : undefined;
  };
  // Asked only of a font with a /ToUnicode, where pdf.js's map is the dictionary's own.
  return pdfiumSimpleTrueTypeGlyphs(doc, dict, program.data, { subtables, glyphCount: program.glyphCount, toUnicode: mapped });
}

/** What pdf.js's repair of a TrueType program emptied, of the glyphs FreeType draws from the original. */
interface Repair {
  /** Whether glyph `gid`, one with an outline in the original, has none in the font pdf.js wrote. */
  emptied(gid: number): boolean;
  /** Whether any glyph is so. */
  emptiedAny(): boolean;
}

/** A glyph of the original program: its outline, the matrix that takes it to ems, and how far (in ems) the browser moves pdf.js's copy of it. */
interface SourceGlyph {
  path: GlyphPath;
  matrix: Matrix;
  browserShift: number;
  /** The glyph's index in the original program; none for the empty glyph pdf.js puts first in a Type 1 program it rewrites. */
  index?: number;
  /** A CFF glyph's outline with `flex1` read as pdf.js's outline builder reads it. */
  flex1AsPdfjs?: () => GlyphPath;
}

/**
 * For a glyph index of the font pdf.js rewrote, the glyph it stands for in
 * the original program. pdf.js keeps the glyphs of a TrueType or CFF
 * program in order and appends a copy of the first; it rebuilds a Type 1
 * program glyph by glyph.
 */
function glyphSource(original: Original, rewritten: Uint8Array, budget: FontReadBudget): (glyphId: number) => SourceGlyph {
  // Glyphs in the font pdf.js wrote: those it counted in the original, and the copy of the first.
  const rewrittenCount = sfntGlyphCount(rewritten);
  const sameGlyphs = (count: number) => {
    if (rewrittenCount !== count && rewrittenCount !== count + 1) {
      throw new FontProgramError('a font program pdf.js counts the glyphs of otherwise than FreeType does');
    }
    return (glyphId: number) => (glyphId === count && rewrittenCount === count + 1 ? 0 : glyphId);
  };
  if (original.kind === 'truetype') {
    const { program } = original;
    const originalGlyph = sameGlyphs(program.declaredGlyphCount);
    const written = new TrueTypeProgram(rewritten);
    const em = program.unitsPerEm;
    const matrix: Matrix = [1 / em, 0, 0, 1 / em, 0, 0];
    return (glyphId) => ({
      path: program.glyphPath(originalGlyph(glyphId), budget),
      matrix,
      browserShift: -written.glyphOutline(glyphId, budget).origin / written.unitsPerEm,
      index: originalGlyph(glyphId),
    });
  }
  if (original.kind === 'cff') {
    const { program } = original;
    const originalGlyph = sameGlyphs(program.glyphCount);
    return (glyphId) => {
      const gid = originalGlyph(glyphId);
      return {
        path: program.glyphPath(gid, budget),
        matrix: program.glyphMatrix(gid),
        browserShift: 0,
        index: gid,
        flex1AsPdfjs: () => program.glyphPath(gid, budget, true),
      };
    };
  }
  // A Type 1 program becomes a CFF one: an empty `.notdef`, then the
  // program's charstrings in the order pdf.js read them, with every one
  // called `.notdef` moved to the front. pdf.js and FreeType find the
  // charstrings by different rules, so the order is checked against the
  // names pdf.js wrote. Its charset lags its glyphs by one (glyph g carries
  // the name of glyph g - 1, and the last name is not written), which the
  // tests pin.
  const { program } = original;
  const order: Array<{ name: string; index: number }> = [];
  for (const entry of program.entries) {
    if (entry.name === '.notdef') order.unshift(entry);
    else order.push(entry);
  }
  const table = sfntTable(rewritten, 'CFF ');
  if (!table) throw new FontProgramError('a font pdf.js rewrote without a CFF table');
  const written = new CffProgram(rewritten, table.offset, sfntUnitsPerEm(rewritten) || undefined);
  const sameOrder = rewrittenCount === order.length + 1
    && written.glyphName(1) === '.notdef'
    && order.every((entry, i) => i + 2 > order.length || written.glyphName(i + 2) === entry.name);
  if (!sameOrder) throw new FontProgramError('a Type 1 font program pdf.js finds other charstrings in than FreeType does');
  return (glyphId) => {
    if (glyphId === 0) return { path: [], matrix: program.matrix, browserShift: 0 };
    const entry = order[glyphId - 1];
    if (!entry) throw new FontProgramError('a glyph past the last of a Type 1 font program');
    return { path: program.glyphPath(entry.index, budget), matrix: program.matrix, browserShift: 0, index: entry.index };
  };
}

/** Ems past which a glyph's box is beyond what FreeType's fixed-point coordinates hold alike in every viewer. */
const MAX_GLYPH_EXTENT = 100;

function bounded(box: GlyphBox | null): GlyphBox | null {
  if (box && box.some((value) => Math.abs(value) > MAX_GLYPH_EXTENT)) {
    throw new FontProgramError('a glyph larger than a hundred ems');
  }
  return box;
}

/**
 * Whether pdf.js's rewriting left empty a glyph FreeType draws from the
 * original. Every glyph of the program is asked, and a program embedded
 * whole has tens of thousands, so a glyph is loaded only when it has to
 * be: pdf.js copies the bytes of a glyph it keeps, and one whose bytes are
 * the same in both programs is the same in both (a composite whose
 * component was emptied is found at the component, a glyph of its own).
 * For the rest the rewritten glyph is loaded first, since it is the rare
 * one that is empty.
 */
function repairEmptiedGlyphs(original: TrueTypeProgram, rewritten: TrueTypeProgram, budget: FontReadBudget): boolean {
  for (let gid = 0; gid < original.glyphCount; gid++) {
    const before = original.glyphBytes(gid);
    const after = rewritten.glyphBytes(gid);
    if (before.length === after.length && before.every((byte, i) => byte === after[i])) continue;
    if (rewritten.glyphOutline(gid, budget).path.length === 0 && original.glyphOutline(gid, budget).path.length > 0) return true;
  }
  return false;
}

/**
 * Every font dictionary of `doc` that a viewer reads an embedded program
 * for: the value of a name in any `/Font` dictionary, or the font of any
 * `/Font [font size]` array (an ExtGState's). One whose descriptor names
 * more than one font file is listed with each that is a stream, since
 * viewers need not agree on which to read: a font pdf.js draws from then
 * traces to no one program, and one it fell back from is asked about
 * every file.
 */
function embeddedFonts(doc: PDFDocument): Probe[] {
  const { context } = doc;
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? context.lookup(value) : value);
  const probes: Probe[] = [];
  const seenRefs = new Set<PDFRef>();
  const seenDicts = new Set<PDFDict>();
  const consider = (value: PDFObject | undefined) => {
    const font = resolve(value);
    if (!(font instanceof PDFDict)) return;
    if (value instanceof PDFRef ? seenRefs.has(value) : seenDicts.has(font)) return;
    if (value instanceof PDFRef) seenRefs.add(value);
    else seenDicts.add(font);
    const embedded = embeddedPrograms(font, resolve);
    if (embedded.programs.length === 0) return;
    probes.push(value instanceof PDFRef ? { ref: value, ...embedded, font } : { ref: PDFRef.of(0), copy: font, ...embedded, font });
  };
  const visited = new Set<PDFObject>();
  const pending: PDFObject[] = [];
  for (const [, object] of context.enumerateIndirectObjects()) pending.push(object instanceof PDFRawStream ? object.dict : object);
  while (pending.length > 0) {
    const object = pending.pop()!;
    if (visited.has(object)) continue;
    visited.add(object);
    if (object instanceof PDFDict) {
      for (const [key, value] of object.entries()) {
        if (key === N('Font')) {
          const fonts = resolve(value);
          if (fonts instanceof PDFDict) for (const [, font] of fonts.entries()) consider(font);
          else if (fonts instanceof PDFArray && fonts.size() > 0) consider(fonts.get(0));
        }
        if (value instanceof PDFDict || value instanceof PDFArray) pending.push(value);
      }
    } else if (object instanceof PDFArray) {
      for (const value of object.asArray()) if (value instanceof PDFDict || value instanceof PDFArray) pending.push(value);
    }
  }
  return probes;
}

/**
 * The font files `font`'s descriptor names (its descendant's, for a Type0
 * font) that are streams, in the order PDFium looks for one: /FontFile,
 * /FontFile2, /FontFile3, of which it loads the first that is a stream
 * and steps over anything else (seen in PDFium 151). `several` when the
 * descriptor names more than one file, a stream or not.
 */
function embeddedPrograms(
  font: PDFDict, resolve: (value: PDFObject | undefined) => PDFObject | undefined,
): { programs: PDFRawStream[]; several: boolean } {
  const none = { programs: [], several: false };
  let holder: PDFObject | undefined = font;
  if (resolve(font.get(N('Subtype'))) === N('Type0')) {
    const descendants = resolve(font.get(N('DescendantFonts')));
    holder = descendants instanceof PDFArray ? resolve(descendants.size() > 0 ? descendants.get(0) : undefined) : descendants;
  }
  if (!(holder instanceof PDFDict)) return none;
  const descriptor = resolve(holder.get(N('FontDescriptor')));
  if (!(descriptor instanceof PDFDict)) return none;
  const files = FONT_FILE_KEYS.filter((key) => descriptor.get(N(key)) !== undefined);
  const programs = files.map((key) => resolve(descriptor.get(N(key)))).filter((file): file is PDFRawStream => file instanceof PDFRawStream);
  return { programs, several: files.length > 1 };
}
