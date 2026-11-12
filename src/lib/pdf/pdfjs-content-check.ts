/**
 * The check that pdf.js draws all of a canonical copy: its evaluator run on
 * every page, refused when it stops partway through content.
 *
 * pdf.js 4.10 builds each page's operator list with `ignoreErrors` on (the
 * signer's viewer, document-view.tsx, keeps the default), so an operator its
 * evaluator throws on (`/Pattern cs /X scn` naming no pattern, `0 TJ`, `EI`
 * without an inline image, ...) does not fail the page: the stream's catch
 * warns "getOperatorList - ignoring errors during ..." and drops everything
 * after that operator, while poppler, Ghostscript and PDFium skip it and
 * draw on. A Type3 glyph is built with `ignoreErrors` off, so any such error
 * in its procedure drops the whole glyph ("Type3 font resource ... is not
 * available") where other viewers draw what it has. Either way a signer
 * would sign a page missing content that the sealed file shows. The
 * content-lexer.ts rules model where pdf.js's tokenizer stops; this models
 * the evaluator by running it, on the bytes signers are served.
 *
 * What pdf.js says is refused in two cases. Where it stops drawing: those
 * two warnings, and one thing it builds without a warning but its canvas
 * throws on, an uncoloured tiling pattern set with no colour
 * (`setsUncolouredWithoutColour`, read from the operator lists). And where
 * it goes on with something other than the file says, which other viewers
 * use as written: a tiling pattern it cannot build, painting with the
 * colour set before it (PDFJS_TILING_PATTERN_DROPPED; resource-check.ts
 * refuses the dictionaries known to cause it, the warning catches any
 * other), a colour space it replaced with gray
 * (PDFJS_COLOUR_SPACE_REPLACED), an ExtGState it dropped whole
 * (PDFJS_EXT_GSTATE_DROPPED), an image painted larger than one pixel whose
 * data it could not decode (PDFJS_INLINE_IMAGE_DROPPED,
 * PDFJS_IMAGE_DROPPED), and a charstring it cut short (fonts, below).
 * `PdfjsContentError.stopsDrawing` tells the two cases apart, for the
 * seal's message. pdf.js warns about many things honest files do
 * (unsupported shading types, font tables it repairs, missing standard font
 * data) without dropping content after them, so the rest are ignored.
 *
 * Fonts are judged by what is drawn, not by warnings. pdf.js rewrites every
 * embedded font program before it draws from it, and that a font was
 * repaired says nothing about whether a glyph on the page changed: most
 * repairs change none, and the ones that empty a glyph FreeType draws are
 * silent. So the check compares each glyph a page shows, as pdf.js outlines
 * it, with the same glyph of the original program as FreeType reads it, and
 * refuses a copy where they differ, as it refuses text that clips in a font
 * pdf.js has no outlines for (pdfjs-font-check.ts, which also says how each
 * pdf.js font is traced to its program). The same walk over the operator
 * lists refuses a dash pattern, a tiling pattern's cell and a soft mask's
 * box that the two draw differently for their size on the page
 * (pdfjs-paint-check.ts). The one font warning refused is
 * `PDFJS_CHARSTRING_OPERANDS_SHORT`, for a change the comparison of control
 * boxes can miss.
 *
 * `stopAtErrors` (ignoreErrors off) is no help: it
 * turns those benign warnings into failures too, and stops at the first one,
 * so it neither reads as the viewer does nor sees what follows. pdf.js has no
 * other hook for them (`onUnsupportedFeature` is gone since 3.x): its
 * `warn()` is `console.log("Warning: " + msg)` when the verbosity is at least
 * WARNINGS, in both the API and the worker module. So the warnings are taken
 * from `console.log` (installWarningFilter) while one check runs, with the
 * verbosity set to WARNINGS on the document (which sets it in the worker
 * module too); the checks in one process run one at a time, each waits for
 * pdf.js's asynchronous work on its pages, and pdf.js's warnings outside a
 * check are dropped. The tests pin both messages on
 * the cases that produce them: a pdf.js that rewords them fails CI rather
 * than passing everything.
 *
 * Cost. The check runs in the PDF worker child, within its wall-clock limit
 * (PDF_JOB_TIMEOUT_*_MS) and heap cap, one page at a time, each page's
 * objects released after it. pdf.js parses in pure JS (no canvas: an
 * operator list needs none, and the worker module is loaded in-process as
 * pdf.js's "fake worker"). Its own decoders are not under the decode budget
 * (decode-limits.ts), and the heap cap does not bound the typed arrays they
 * fill, so every stream pdf.js may decode in full (fonts, CMaps, functions,
 * shadings, content) is first decoded by pdf-lib under a fresh budget, which
 * refuses a bomb as too complex before pdf.js inflates it; font parsing
 * after that is bounded by the decoded size and the job's time limit.
 * Image XObjects are what pdf.js would spend the most on (about 150 ms a
 * page for a 300 dpi scan), and decoding one cannot drop other content: it
 * runs apart from the operator list, and a failure loses only that image.
 * They are stubbed (`stubImageXObjects`). `maxImageSize` would skip them
 * too, but it skips inline images and image masks alike, before the steps
 * that can cut a stream short (an inline image's /OC, a mask's decode, both
 * run inside the operator list), and in a Type3 glyph a removed image throws
 * and drops a glyph the viewer draws; so it stays -1, as in the viewer.
 * The font rules add little: pdf.js already outlines every shown glyph, and
 * reading the same glyphs from the original programs and comparing them
 * took at most 35 ms a file over 378 files from real tools (about 11,000
 * glyphs in 415 fonts; the whole check went from 2.7 s to 3.4 s over them),
 * and 0.8 s for a font of 60,000 glyphs with every one shown. A budget on
 * the work the readers do across one document (`FONT_READ_STEP_BUDGET`)
 * bounds what a hostile font can make them spend, at about 0.3 s.
 *
 * Worker-side, like page-content.ts: pdf-lib, decode-limits.ts,
 * pdf-update.ts, pdfjs-font-check.ts and pdfjs-dist (loaded on first use,
 * so the Next.js server, which imports the job table, never loads it). No
 * prisma, env, crypto, audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFBool, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, decodePDFRawStream, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { PdfDecodeLimitError, withPdfDecodeBudget } from './decode-limits';
import { PdfjsFontCheck, type FontFinding, type OperatorListIR } from './pdfjs-font-check';
import { latin1, withIncrementalUpdate, type UpdateObject } from './pdf-update';

/** pdf.js 4.10's warning when a content stream's evaluation throws and the rest of the stream is dropped. */
export const PDFJS_STREAM_CUT_SHORT = /^getOperatorList - ignoring errors during "/;
/** pdf.js 4.10's warning when a Type3 glyph's procedure throws and the whole glyph is drawn empty. */
export const PDFJS_TYPE3_GLYPH_DROPPED = /^Type3 font resource "[^]*" is not available\.$/;
/**
 * pdf.js 4.10's warning when it cannot build a tiling pattern (a /BBox,
 * /XStep, /YStep, /PaintType or /TilingType it refuses) and paints with the
 * colour set before it, where other viewers paint the pattern they read.
 */
export const PDFJS_TILING_PATTERN_DROPPED = /^handleTilingType - ignoring pattern: "/;

/**
 * pdf.js 4.10's warnings when an image's data fails to decode and the image
 * is not drawn: a small inline image (its width and height together under
 * 200, no mask) is decoded inside the operator list, any other apart from
 * it, by the name the operator list paints it under.
 */
export const PDFJS_INLINE_IMAGE_DROPPED = /^Unable to decode inline image: "/;
export const PDFJS_IMAGE_DROPPED = /^Unable to decode image "([^"]*)": "/;

/**
 * pdf.js 4.10's warnings when it cannot build a colour space and uses
 * /DeviceGray in its place: a `cs` naming no space of the resources
 * ("Unrecognized ColorSpace: Name"), an array of an unknown family
 * ("Unimplemented ColorSpace object: Family"), an /ICCBased space whose /N
 * is not 1, 3 or 4 or any other object ("Unrecognized ColorSpace object:
 * ..."), or a space whose parsing throws ("parseColorSpace - ignoring
 * ColorSpace"). PDFium keeps the colour space it had, or builds the space,
 * so the colour operators that follow paint another colour.
 */
export const PDFJS_COLOUR_SPACE_REPLACED =
  /^(?:Unrecognized ColorSpace: |Unrecognized ColorSpace object: |Unimplemented ColorSpace object: |parseColorSpace - ignoring ColorSpace: ")/;
/**
 * The one such warning that is no difference: `cs` or `CS` given a whole
 * number where a name belongs, in /DeviceGray, where PDFium's keeping the
 * space it had and pdf.js's going on in /DeviceGray come to the same
 * (content-lexer.ts, `colourOperandFault`, which refuses such an operand
 * in any other space before pdf.js is run, and with it a name the
 * resources hold a number under; colour-check.ts refuses a number where a
 * shading, or a space built on another, names its colour space).
 */
export const PDFJS_COLOUR_SPACE_NUMBER = /^Unrecognized ColorSpace object: \d+$/;
/**
 * pdf.js 4.10's warning when setting an ExtGState throws (a /TR that is
 * not a function it can build or evaluate, a soft mask it cannot read): it
 * drops the whole dictionary, its opacity, blend mode and soft mask with
 * it, where PDFium ignores only the entry it cannot read. A `gs` whose name
 * the resources do not hold as a dictionary gives the same warning, with
 * one of the two "should be a dictionary" reasons; there is then nothing
 * for any viewer to apply, PDFium skips it too, and it is left alone.
 */
export const PDFJS_EXT_GSTATE_DROPPED =
  /^getOperatorList - ignoring ExtGState: "(?!FormatError: (?:ExtGState|GState) should be a dictionary\."\.$)/;
/**
 * pdf.js 4.10's warning when a CFF charstring gives an operator fewer
 * operands than its table asks for. It then ends the glyph at that operator
 * (given none) or empties the glyph (given some), where FreeType draws what
 * the operands allow and goes on; a glyph cut short can keep its control
 * box, so the box comparison of pdfjs-font-check.ts would not see it.
 */
export const PDFJS_CHARSTRING_OPERANDS_SHORT = /^Not enough parameters for /;

/** The seal's text for a canonical copy pdf.js stops drawing (`PdfjsContentError.stopsDrawing`). */
export const PDFJS_CONTENT_SEAL_MESSAGE =
  "A document's canonical copy has content that the signing page stops drawing partway, so it cannot be sealed.";

/** The kinds of `PdfjsContentError` for content pdf.js stops drawing, or cannot draw; with the others it draws on, but not what other viewers draw. */
const STOPS_DRAWING: ReadonlySet<string> = new Set(['stream_cut_short', 'type3_glyph_dropped', 'uncoloured_pattern_without_colour']);

/** A copy pdf.js stops drawing partway, or draws otherwise than other viewers (`stopsDrawing`). */
export class PdfjsContentError extends Error {
  readonly code = 'pdf_pdfjs_content';
  constructor(
    readonly kind:
      | 'stream_cut_short' | 'type3_glyph_dropped' | 'uncoloured_pattern_without_colour'
      | 'inline_image_dropped' | 'tiling_pattern_dropped' | 'colour_space_replaced' | 'ext_gstate_dropped'
      | 'font_operands_short' | FontFinding['kind'],
    /**
     * pdf.js's own warning, without its "Warning: " prefix, or what was
     * found in its operator list. For logs and tests; never shown to users.
     */
    readonly warning: string,
  ) {
    super(PDFJS_CONTENT_ERRORS[kind]);
    this.name = 'PdfjsContentError';
  }

  /**
   * Whether pdf.js stops drawing here (the rest of a content stream, a
   * whole glyph, a page its canvas throws on), rather than drawing on with
   * something else than other viewers use (a colour space, an ExtGState, a
   * pattern, an image or a glyph outline). The seal words the two apart.
   */
  get stopsDrawing(): boolean {
    return STOPS_DRAWING.has(this.kind);
  }
}

const PDFJS_CONTENT_ERRORS: Record<PdfjsContentError['kind'], string> = {
  stream_cut_short: 'pdf.js stops drawing a content stream partway',
  type3_glyph_dropped: 'pdf.js draws a Type3 glyph empty',
  uncoloured_pattern_without_colour: 'pdf.js cannot paint an uncoloured tiling pattern given no colour',
  inline_image_dropped: 'pdf.js drops an inline image it cannot decode',
  tiling_pattern_dropped: 'pdf.js drops a tiling pattern it cannot build',
  colour_space_replaced: 'pdf.js cannot build a colour space and paints in gray',
  ext_gstate_dropped: 'pdf.js drops an ExtGState it cannot set',
  font_operands_short: 'pdf.js cuts short or empties a glyph whose charstring other viewers draw',
  font_glyph_differs: 'pdf.js draws a glyph otherwise than its font program does in other viewers',
  font_glyph_unreadable: 'a glyph pdf.js draws cannot be compared with its font program',
  clip_text_without_outlines: 'pdf.js clips to text it has no outlines for otherwise than other viewers do',
  dash_drawn_differently: 'pdf.js draws a dash pattern otherwise than other viewers do',
  tiling_pattern_out_of_reach: 'pdf.js paints a tiling pattern at a size other viewers do not',
  soft_mask_missed: 'pdf.js leaves unmasked what a soft mask hides in other viewers',
  float_precision_lost: 'pdf.js draws at a place or a size that other viewers lose to a float\'s rounding',
};

/** What `assertPdfjsDrawsAllContent` reports for an uncoloured pattern painted with no colour. */
export const PDFJS_UNCOLOURED_PATTERN_WITHOUT_COLOUR = 'an uncoloured (/PaintType 2) tiling pattern set with no colour';

/**
 * Throws PdfjsContentError when pdf.js, reading `bytes` as the signer's
 * viewer does, drops the rest of a content stream or a whole Type3 glyph on
 * any page, or builds an operator list its canvas cannot paint: an
 * uncoloured tiling pattern set as a colour with no colour of its own
 * (`/Pattern cs /P0 scn`, no base colour space), which pdf.js accepts while
 * evaluating and then throws on when it paints (makeHexColor of null), so
 * the signing page shows nothing and PDFium draws nothing either. It also
 * throws when pdf.js drops an inline image whose data it cannot decode,
 * which PDFium draws as far as it decoded (stream-data-check.ts refuses
 * such data first; this is the viewer's own word on it). An Image XObject
 * raises the same warning here for no fault of its own: it is checked
 * through a one-pixel stub with a few bytes of its data
 * (`stubImageXObjects`). So a dropped image counts only when the operator
 * list paints it larger than one pixel, which no stub is; an Image XObject's
 * data has its own check (resource-check.ts). `doc` is
 * `bytes` as pdf-lib loaded them (the caller has it already); it is read,
 * never changed. A PdfDecodeLimitError means a stream pdf.js would decode is
 * over the decode limits.
 *
 * It throws as well for a font pdf.js and the viewers built on FreeType
 * draw from differently (pdfjs-font-check.ts): a shown glyph whose outline
 * in pdf.js is not the embedded program's, or cannot be compared with it;
 * a CFF charstring pdf.js cuts short for want of operands; text shown in a
 * clipping mode in a font pdf.js has no outlines for, or of codes it has
 * no glyph for.
 */
export async function assertPdfjsDrawsAllContent(bytes: Uint8Array, doc: PDFDocument): Promise<void> {
  const { warnings, uncolouredWithoutColour, sizedImages, fontFinding } = await runPdfjs(bytes, doc);
  for (const warning of warnings) {
    const dropped = PDFJS_IMAGE_DROPPED.exec(warning);
    if (PDFJS_INLINE_IMAGE_DROPPED.test(warning) || (dropped && sizedImages.has(dropped[1]!))) {
      throw new PdfjsContentError('inline_image_dropped', warning);
    }
    if (PDFJS_STREAM_CUT_SHORT.test(warning)) throw new PdfjsContentError('stream_cut_short', warning);
    if (PDFJS_TYPE3_GLYPH_DROPPED.test(warning)) throw new PdfjsContentError('type3_glyph_dropped', warning);
    if (PDFJS_TILING_PATTERN_DROPPED.test(warning)) throw new PdfjsContentError('tiling_pattern_dropped', warning);
    if (PDFJS_COLOUR_SPACE_REPLACED.test(warning) && !PDFJS_COLOUR_SPACE_NUMBER.test(warning)) throw new PdfjsContentError('colour_space_replaced', warning);
    if (PDFJS_EXT_GSTATE_DROPPED.test(warning)) throw new PdfjsContentError('ext_gstate_dropped', warning);
  }
  if (uncolouredWithoutColour) {
    throw new PdfjsContentError('uncoloured_pattern_without_colour', PDFJS_UNCOLOURED_PATTERN_WITHOUT_COLOUR);
  }
  const short = warnings.find((warning) => PDFJS_CHARSTRING_OPERANDS_SHORT.test(warning));
  if (short !== undefined) throw new PdfjsContentError('font_operands_short', short);
  if (fontFinding) throw new PdfjsContentError(fontFinding.kind, fontFinding.detail);
}

/**
 * Every warning pdf.js gives while building the operator list of each page
 * of `bytes`, in order, without the "Warning: " prefix. A document pdf.js
 * cannot open, or a page it cannot load, rejects: the viewer shows signers
 * nothing for it either.
 */
export async function pdfjsEvaluatorWarnings(bytes: Uint8Array, doc: PDFDocument): Promise<string[]> {
  return (await runPdfjs(bytes, doc)).warnings;
}

/**
 * pdf.js's operator lists for every page of `bytes`: the warnings it gave,
 * whether any list, a form's, a pattern cell's or a Type3 glyph's
 * included, sets an uncoloured tiling pattern with no colour, and what the
 * font rules found in them (pdfjs-font-check.ts).
 */
async function runPdfjs(
  bytes: Uint8Array,
  doc: PDFDocument,
): Promise<{ warnings: string[]; uncolouredWithoutColour: boolean; sizedImages: Set<string>; fontFinding: FontFinding | null }> {
  const stubs = stubImageXObjects(doc);
  await boundPdfjsDecodes(doc, new Set(stubs.map((stub) => stub.stream)));
  const pdfjs = await loadPdfjs();
  const fontCheck = new PdfjsFontCheck(pdfjs.OPS, doc);
  // The font rules add a page of their own after the document's, which
  // names every embedded font (pdfjs-font-check.ts).
  const checked = fontCheck.withProbePage(withStubs(bytes, doc, stubs));
  const colourOps = new Set([pdfjs.OPS.setFillColorN, pdfjs.OPS.setStrokeColorN]);
  let uncolouredWithoutColour = false;
  // The names of the images painted larger than one pixel: none of them a stub.
  const sizedImages = new Set<string>();
  const warnings = await oneAtATime(() => capturingWarnings(async (heard) => {
    const task = pdfjs.getDocument({
      // pdf.js may transfer (detach) the buffer it is given.
      data: checked.slice(),
      verbosity: pdfjs.VerbosityLevel.WARNINGS,
      // As the viewer reads it: errors are skipped (and warned about), images kept.
      stopAtErrors: false,
      maxImageSize: -1,
      // What Node needs: no eval, no FontFace or OffscreenCanvas, no system fonts.
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
      // Neither is set by the viewer, and the worker child may not read files.
      cMapUrl: undefined,
      standardFontDataUrl: undefined,
      // The viewer does not set this either. It changes nothing pdf.js
      // draws: its fonts keep the program pdf.js rewrote and the map from
      // codes to its characters, which the font rules compare.
      fontExtraProperties: true,
    });
    try {
      const pdf = await task.promise;
      const pageCount = fontCheck.pageCount(pdf.numPages);
      for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
        const page = await pdf.getPage(pageNumber);
        const list = await page.getOperatorList();
        const lists = [list, ...await settleDependencies(page, list, pdfjs.OPS.dependency)];
        if (!uncolouredWithoutColour) uncolouredWithoutColour = lists.some((l) => setsUncolouredWithoutColour(l, colourOps));
        for (const l of lists) collectSizedImages(l, pdfjs.OPS.paintImageXObject, colourOps, sizedImages);
        fontCheck.readPage(page, lists);
        page.cleanup();
      }
      // What pdf.js says while it reads the fonts' own page is about fonts
      // no page of the document may use, and is dropped.
      const heardOnPages = heard.length;
      await fontCheck.compare((pageNumber) => pdf.getPage(pageNumber));
      heard.length = heardOnPages;
    } finally {
      await task.destroy();
    }
  }));
  return { warnings, uncolouredWithoutColour, sizedImages, fontFinding: fontCheck.finding };
}

/** pdf.js's PaintType for an uncoloured tiling pattern. */
const UNCOLOURED_PAINT_TYPE = 2;

/**
 * Whether `list` sets, as a fill or stroke colour, an uncoloured tiling
 * pattern whose colour is null: pdf.js's IR for a tiling pattern is
 * `['TilingPattern', color, cellOperatorList, matrix, bbox, xstep, ystep,
 * paintType, tilingType]` (getTilingPatternIR), `color` null when the
 * colour space has no base. A coloured pattern's cell is searched too.
 */
function setsUncolouredWithoutColour(list: OperatorListIR, colourOps: Set<number>): boolean {
  for (let i = 0; i < list.fnArray.length; i++) {
    if (!colourOps.has(list.fnArray[i]!)) continue;
    const args = list.argsArray[i];
    if (!Array.isArray(args) || args[0] !== 'TilingPattern') continue;
    if (args[7] === UNCOLOURED_PAINT_TYPE && args[1] == null) return true;
    const cell = args[2] as OperatorListIR | undefined;
    if (cell && Array.isArray(cell.fnArray) && setsUncolouredWithoutColour(cell, colourOps)) return true;
  }
  return false;
}

/**
 * Add to `into` the name of every image `list` paints with a width or
 * height other than one pixel (`paintImageXObject`'s operands are the
 * image's name, width and height), a tiling pattern's cell searched too, as
 * `setsUncolouredWithoutColour` searches it. An image pdf.js paints through
 * another operator (the same one many times in a row) is not listed: its
 * size is not among that operator's operands.
 */
function collectSizedImages(list: OperatorListIR, paintImage: number, colourOps: Set<number>, into: Set<string>): void {
  for (let i = 0; i < list.fnArray.length; i++) {
    const args = list.argsArray[i];
    if (!Array.isArray(args)) continue;
    if (list.fnArray[i] === paintImage) {
      if (typeof args[0] === 'string' && !(args[1] === 1 && args[2] === 1)) into.add(args[0]);
    } else if (colourOps.has(list.fnArray[i]!) && args[0] === 'TilingPattern') {
      const cell = args[2] as OperatorListIR | undefined;
      if (cell && Array.isArray(cell.fnArray)) collectSizedImages(cell, paintImage, colourOps, into);
    }
  }
}

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjsModule: Promise<Pdfjs> | undefined;

/**
 * pdf.js, with its worker module installed as `globalThis.pdfjsWorker`, so
 * the API runs the worker in this thread instead of importing it from a
 * path (which the bundled, sandboxed child could not read). Both are loaded
 * with `webpackIgnore`: the Next.js server reaches this module through the
 * job table (for inline mode, which production refuses) and must not bundle
 * pdf.js; esbuild, which bundles the worker child, ignores the comment.
 */
function loadPdfjs(): Promise<Pdfjs> {
  pdfjsModule ??= (async () => {
    const worker = await import(/* webpackIgnore: true */ 'pdfjs-dist/legacy/build/pdf.worker.mjs');
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker ??= worker;
    const pdfjs = await import(/* webpackIgnore: true */ 'pdfjs-dist/legacy/build/pdf.mjs');
    installWarningFilter();
    return pdfjs;
  })();
  return pdfjsModule;
}

let last: Promise<unknown> = Promise.resolve();

/** Run `fn` after every check already started in this process has finished. */
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = last.then(fn, fn);
  last = run.catch(() => {});
  return run;
}

const WARNING_PREFIX = 'Warning: ';

/** Where pdf.js's warnings go while a check runs; none between checks. */
let collector: string[] | undefined;

/**
 * Route pdf.js's warnings (one string, "Warning: ...", the shape of its
 * `warn()`) to the running check's collector, and drop them when no check
 * runs; anything else logged goes through untouched. Installed once, with
 * pdf.js, and never removed: the verbosity a check sets stays process-wide,
 * and pdf.js's own asynchronous work (an image's decode, which runs apart
 * from the operator list) can warn after a check has returned, so a filter
 * restored at the end of each check would let those lines reach stdout,
 * where in the worker child they are noise on every upload with images.
 * (`console.log` is replaced, not called: pdf.js writes its warnings there
 * and nowhere else.)
 */
function installWarningFilter(): void {
  /* eslint-disable no-console */
  const log = console.log;
  console.log = (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === 'string' && args[0].startsWith(WARNING_PREFIX)) {
      collector?.push(args[0].slice(WARNING_PREFIX.length));
      return;
    }
    log.apply(console, args);
  };
  /* eslint-enable no-console */
}

/** Run `fn` with the warnings pdf.js gives meanwhile collected and returned; `fn` is handed the list as it grows. */
async function capturingWarnings(fn: (heard: string[]) => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  collector = warnings;
  try {
    await fn(warnings);
  } finally {
    collector = undefined;
  }
  return warnings;
}

/**
 * Wait until every object the page's operator list depends on (its fonts
 * and images) has reached the API, as the viewer waits before drawing past
 * each one (canvas.js, `OPS.dependency`). An image XObject's decode runs
 * apart from the operator list and sends its image, or null when it fails,
 * only once it is done, so its warnings land in this check, not the next.
 * Returns the operator lists of the glyphs of each Type3 font among them,
 * which the page's own list only names.
 */
async function settleDependencies(
  page: Awaited<ReturnType<Awaited<ReturnType<Pdfjs['getDocument']>['promise']>['getPage']>>,
  list: OperatorListIR,
  dependency: number,
): Promise<Array<OperatorListIR & { type3Font: string }>> {
  const ids: string[] = [];
  const settled: Promise<unknown>[] = [];
  list.fnArray.forEach((fn, i) => {
    if (fn !== dependency) return;
    for (const id of list.argsArray[i] as string[]) {
      const pool = id.startsWith('g_') ? page.commonObjs : page.objs;
      ids.push(id);
      settled.push(pool.has(id) ? Promise.resolve(pool.get(id)) : new Promise((resolve) => pool.get(id, resolve)));
    }
  });
  // Each glyph's list with the name of its font, by which the font rules
  // find how large the page shows it.
  const glyphLists: Array<OperatorListIR & { type3Font: string }> = [];
  (await Promise.all(settled)).forEach((object, i) => {
    const glyphs = (object as { charProcOperatorList?: Record<string, OperatorListIR> } | null)?.charProcOperatorList;
    for (const glyph of glyphs ? Object.values(glyphs) : []) {
      glyphLists.push({ fnArray: glyph.fnArray, argsArray: glyph.argsArray, type3Font: ids[i]! });
    }
  });
  return glyphLists;
}

/** `bytes` as the check gives them to pdf.js: with its image XObjects stubbed (exported for tests). */
export function stubbedForPdfjs(bytes: Uint8Array, doc: PDFDocument): Uint8Array {
  return withStubs(bytes, doc, stubImageXObjects(doc));
}

/** An image XObject to stub, and the dictionary its stub gets. */
interface ImageStub {
  ref: PDFRef;
  stream: PDFRawStream;
  dict: PDFDict;
}

/**
 * Bytes of an image's data a stub keeps: enough for every filter in a chain
 * to read the header bytes its constructor checks (FlateDecode's two), which
 * pdf.js reads before the image itself, and too few for a decoder to reach
 * the image data.
 */
const STUB_DATA_BYTES = 64;

const SUBTYPE = PDFName.of('Subtype');
const IMAGE = PDFName.of('Image');
const XOBJECT = PDFName.of('XObject');
/** The keys an image's own dictionary may reference another image under. */
const IMAGE_MASK_KEYS = new Set(['/SMask', '/Mask']);

/**
 * The image XObjects whose decoding is replaced by a stub's: the same
 * dictionary, but 1 by 1, with no /SMask, /Mask or /SMaskInData, and only
 * the first STUB_DATA_BYTES of its data. pdf.js then takes the same path
 * through each one up to its decode (the name and reference caches, the
 * fetch that builds its filters, the /W and /H test, its /OC), which is all
 * of it that runs inside the operator list, so its warnings are the same,
 * and the decode, which runs apart and only warns, fails or draws a pixel at
 * once.
 *
 * Only an image pdf.js decodes apart is stubbed: one whose /IM (else
 * /ImageMask) is absent or `false` (an image mask is decoded inside the
 * operator list), whose /W (else /Width) and /H (else /Height) are non-zero
 * numbers (pdf.js returns before anything else otherwise), and that nothing
 * references except an /XObject resource dictionary, or an image's /SMask
 * or /Mask. A stream that is also a glyph procedure, a pattern cell, a font
 * file or anything else pdf.js reads whatever its /Subtype says keeps its
 * data, as does every stream when the walk below cannot vouch for that.
 */
function stubImageXObjects(doc: PDFDocument): ImageStub[] {
  const candidates = new Map<PDFRawStream, PDFRef>();
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream && object.dict.lookup(SUBTYPE) === IMAGE && decodedApart(doc, object.dict)) {
      candidates.set(object, ref);
    }
  }
  if (candidates.size === 0) return [];
  const usedOnlyAsImage = imagesUsedOnlyAsImages(doc, candidates);
  const stubs: ImageStub[] = [];
  for (const [stream, ref] of candidates) {
    if (!usedOnlyAsImage.has(stream)) continue;
    const dict = stream.dict.clone(doc.context);
    for (const key of ['W', 'Width', 'H', 'Height', 'SMask', 'Mask', 'SMaskInData', 'Length']) dict.delete(PDFName.of(key));
    dict.set(PDFName.of('Width'), PDFNumber.of(1));
    dict.set(PDFName.of('Height'), PDFNumber.of(1));
    stubs.push({ ref, stream, dict });
  }
  return stubs;
}

/** Whether pdf.js decodes this image apart from the operator list (see stubImageXObjects). */
function decodedApart(doc: PDFDocument, dict: PDFDict): boolean {
  const entry = (key: string, alias: string): PDFObject | undefined => {
    const own = dict.get(PDFName.of(key), true);
    const value = own !== undefined ? own : dict.get(PDFName.of(alias), true);
    return value instanceof PDFRef ? doc.context.lookup(value) : value;
  };
  const mask = entry('IM', 'ImageMask');
  if (mask !== undefined && mask !== PDFBool.False) return false;
  const nonZero = (value: PDFObject | undefined) => value instanceof PDFNumber && value.asNumber() !== 0;
  return nonZero(entry('W', 'Width')) && nonZero(entry('H', 'Height'));
}

/**
 * The candidates that every reference in the file reaches only as an image:
 * from a dictionary held only under /XObject keys, or under /SMask or /Mask
 * in another candidate's dictionary. Walks every object once.
 */
export function imagesUsedOnlyAsImages(doc: PDFDocument, candidates: Map<PDFRawStream, PDFRef>): Set<PDFRawStream> {
  const lookup = (ref: PDFRef) => doc.context.lookup(ref);
  // For each container, the keys it is held under ('[]' for an array element, '' for the trailer).
  const heldUnder = new Map<PDFObject, Set<string>>();
  // For each candidate, every container and key it is referenced from.
  const references = new Map<PDFRawStream, Array<{ container: PDFObject; key: string }>>();
  const hold = (object: PDFObject, key: string) => {
    let keys = heldUnder.get(object);
    if (!keys) heldUnder.set(object, (keys = new Set()));
    keys.add(key);
  };
  const pending: PDFObject[] = [];
  const visit = (container: PDFObject, key: string, value: PDFObject) => {
    if (value instanceof PDFRef) {
      const target = lookup(value);
      if (target === undefined) return;
      if (target instanceof PDFRawStream && candidates.has(target)) {
        let list = references.get(target);
        if (!list) references.set(target, (list = []));
        list.push({ container, key });
      }
      hold(target instanceof PDFRawStream ? target.dict : target, key);
    } else if (value instanceof PDFDict || value instanceof PDFArray) {
      hold(value, key);
      pending.push(value);
    }
  };
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    pending.push(object instanceof PDFRawStream ? object.dict : object);
  }
  for (const value of Object.values(doc.context.trailerInfo)) {
    if (value instanceof PDFRef) hold(lookup(value) ?? value, '');
  }
  const seen = new Set<PDFObject>();
  while (pending.length > 0) {
    const object = pending.pop()!;
    if (seen.has(object)) continue;
    seen.add(object);
    if (object instanceof PDFDict) {
      for (const [key, value] of object.entries()) visit(object, key.asString(), value);
    } else if (object instanceof PDFArray) {
      for (const value of object.asArray()) visit(object, '[]', value);
    }
  }
  const candidateDicts = new Set([...candidates.keys()].map((stream) => stream.dict));
  const only = new Set<PDFRawStream>();
  for (const stream of candidates.keys()) {
    const uses = references.get(stream) ?? [];
    const asImage = uses.every(({ container, key }) => {
      if (candidateDicts.has(container as PDFDict)) return IMAGE_MASK_KEYS.has(key);
      const keys = heldUnder.get(container);
      return container instanceof PDFDict && keys !== undefined && [...keys].every((k) => k === XOBJECT.asString());
    });
    if (asImage) only.add(stream);
  }
  return only;
}

/**
 * Decode, under a fresh budget (decode-limits.ts), every stream pdf.js may
 * decode in full: all but the stubbed images. Only the limits matter here
 * (a PdfDecodeLimitError is thrown); a stream pdf-lib cannot decode (an
 * image filter, a corrupt one) is left for pdf.js to fail on as the viewer
 * does.
 */
async function boundPdfjsDecodes(doc: PDFDocument, stubbed: Set<PDFRawStream>): Promise<void> {
  await withPdfDecodeBudget(async () => {
    for (const [, object] of doc.context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream) || stubbed.has(object)) continue;
      try {
        decodePDFRawStream(object).decode();
      } catch (err) {
        if (err instanceof PdfDecodeLimitError) throw err;
      }
    }
  });
}

/**
 * `bytes` with the stubs appended as an incremental update (pdf-update.ts):
 * each stub redefines its image's object, and every other object is read
 * from the file as it is. A file no update can be appended to is checked
 * unstubbed (slower, never less exact).
 */
function withStubs(bytes: Uint8Array, doc: PDFDocument, stubs: ImageStub[]): Uint8Array {
  const root = doc.context.trailerInfo.Root;
  if (stubs.length === 0 || !(root instanceof PDFRef)) return bytes;
  const objects = stubs.map((stub): UpdateObject => {
    const data = stub.stream.contents.subarray(0, STUB_DATA_BYTES);
    stub.dict.set(PDFName.of('Length'), PDFNumber.of(data.length));
    return { ref: stub.ref, body: [latin1(`${stub.dict.toString()}\nstream\n`), data, latin1('\nendstream')] };
  });
  const size = Math.max(doc.context.largestObjectNumber, ...stubs.map((stub) => stub.ref.objectNumber)) + 1;
  return withIncrementalUpdate(bytes, objects, { size, root }) ?? bytes;
}
