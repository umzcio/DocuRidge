/**
 * Colour spaces, functions, shadings and transfer functions that pdf.js
 * (the signer's view) and PDFium (Chrome and Edge) turn into different
 * colours: the rules `assertResourcesDrawAlike` (resource-check.ts) holds
 * every canonical copy to, when it is made and again at every seal, and the
 * two rewrites canonicalization makes so that most of them never arise.
 *
 * pdf.js 4.10 ignores ICC profiles: an /ICCBased space is its /Alternate
 * when that has /N components, else the device space of /N. PDFium converts
 * through the profile, and a profile can map any colour to any other (a
 * reversed tone curve turns black to white). So a new canonical copy holds
 * no /ICCBased space: `rewriteIccBasedColourSpaces` replaces each with what
 * pdf.js uses, and the signer's view is unchanged. A file whose profile was
 * honest (Adobe RGB, a press CMYK profile) then shows in Chrome the colours
 * pdf.js showed the signer, rather than the profile's. A copy stored before
 * that rewrite keeps its profiles, and seals only when each can shift
 * colours but neither show nor hide (icc-profile.ts).
 *
 * What a copy may hold (`assertColourResourcesDrawAlike`):
 *
 *   - no /CalGray space: pdf.js and PDFium convert one differently at every
 *     gamma (0.2 is mid gray in one and near black in the other);
 *   - a /CalRGB space only when it is sRGB by its numbers
 *     (`calRgbDictionaryFault`, calrgb-space.ts): PDFium draws an image in
 *     one as if it were /DeviceRGB and converts a colour by a rule of its
 *     own, pdf.js converts both through the gammas and the matrix, and
 *     only pdf.js compensates for a /BlackPoint;
 *   - a /Lab space only with a D50 or D65 /WhitePoint and a /Range of two
 *     pairs in order (`labDictionaryFault`): PDFium converts from one fixed
 *     white, pdf.js from the one given. Under either the two still convert
 *     differently (see the end of this comment for what is done about a
 *     colour content sets);
 *   - a /Separation or /DeviceN space only over an alternate that is not
 *     itself one, nor an /Indexed space (`colourSpaceShape`), with a tint
 *     transform that takes a number for each colorant and gives at least
 *     one for each component of the alternate; and an axial or radial
 *     shading only with a function, or as many functions as its space has
 *     components, that do the same for its one input (geometry-check.ts,
 *     `functionCounts`): PDFium sets no colour from a function of other
 *     counts, pdf.js paints with what it gets. A sampled tint transform of
 *     several inks must also be one both interpolate alike between its
 *     samples (`sampledReadingsFault`). And a tint transform may not jump
 *     between two tints a float cannot tell apart, as a stitching function
 *     does at a bound whose two sides differ (`functionJumps`): pdf.js
 *     computes with the tint as a double, PDFium as a float. A shading may
 *     run such a function, a gradient with hard stops, between ends that
 *     lie clear of its jumps, or on one at an end of the function's own
 *     /Domain (`stitchedEndsFault`);
 *   - an /ICCBased space only with /N 1, 3 or 4, an /Alternate that is
 *     absent or the device space of /N, and a profile icc-profile.ts
 *     passes;
 *   - /DefaultGray, /DefaultRGB and /DefaultCMYK (which PDFium applies to
 *     the device spaces content names and pdf.js ignores) only as the
 *     device space itself, or such an /ICCBased space, of that many
 *     components;
 *   - a /Lab image only with no /Decode, or its default (pdf.js ignores
 *     the map of a Lab image, PDFium applies it);
 *   - an image in a /Separation, /DeviceN or /CalRGB space, or a profile's,
 *     only with a /Decode whose values lie within 0 to 1 (pdf.js bounds a
 *     decoded sample to that before the space computes with it, PDFium
 *     leaves the bounding to a tint transform's /Domain);
 *   - no /Separation space for the colorant /None, which PDFium does not
 *     paint and pdf.js paints through the tint transform;
 *   - an /Indexed space only as both build it (`colourSpaceShape`), with a
 *     lookup table that holds a colour for every index up to its highest:
 *     pdf.js reads the entries a short table lacks as zeros (black, or in
 *     CMYK white), PDFium paints nothing for such an index or black for an
 *     image's;
 *   - a PostScript calculator function (/FunctionType 4) only when both
 *     viewers provably compute the same values from it (ps-function.ts),
 *     with as many inputs and outputs as its use gives and takes, and a
 *     /Domain holding every input (pdf.js does not clamp to it; PDFium
 *     does). The function of a function-based shading (/ShadingType 1) is
 *     exempt: pdf.js never evaluates one (it paints a placeholder), and
 *     Chrome writes such functions for gradients it cannot write otherwise.
 *     The placeholder is a difference in itself, and is not held: one pink
 *     where PDFium paints the function's colours (SECURITY.md says what a
 *     crafted file makes of that, and why the shading is not refused);
 *   - an axial or radial shading (/ShadingType 2, 3) only with a /Domain
 *     that is absent or two direct numbers, the first below the second
 *     (pdf.js paints nothing for a reversed or empty one, PDFium paints the
 *     shading), inside the /Domain of its function (pdf.js evaluates an
 *     exponential function past its domain, PDFium clamps); an axial
 *     shading only along an axis the canvas keeps a length for (between
 *     two points that are one point to a float pdf.js paints nothing, and
 *     between points nearer than Skia tells apart one colour, where PDFium
 *     paints a colour on each side: MIN_SHADING_EXTENT); a radial
 *     shading only between two circles the viewers paint alike between,
 *     neither radius negative (pdf.js paints nothing for one, PDFium the
 *     shading): one wholly inside the other, as nearly every producer
 *     writes a radial gradient; or a cone, circles that stand apart or
 *     overlap, when it is extended past its second circle (cairo writes
 *     these) and is not one between two points (pdf.js paints nothing
 *     there, PDFium a line). A cone that stops at its second circle is painted on by
 *     PDFium over ground pdf.js leaves bare (154 levels apart, for one
 *     cairo writes), and circles that touch from inside, or are one and
 *     the same, part the viewers wherever the end at the touching point
 *     is extended: refused. A /Background is held to where both paint it
 *     alike: a pattern paints it wherever its gradient does not reach, in
 *     both, for an axial shading and for a radial one whose circles are
 *     nested (Ghostscript keeps the /Background of a PostScript shading
 *     pattern); beside a cone pdf.js leaves the page bare where PDFium
 *     paints the background. `sh` is another matter:
 *     PDFium never shows a /Background for it and pdf.js paints it past an
 *     unextended end, so content may paint a shading that has one with
 *     `sh` only when it is axial and extended both ways, where nothing
 *     shows it (`backgroundShownBySh`, held by page-content.ts, which reads
 *     the content). A /ShadingType that is not an integer is refused
 *     (PDFium truncates it), as is one outside 1 to 7 (pdf.js paints a
 *     placeholder, a hot pink, for a kind it does not know, and PDFium
 *     nothing) and the key /CS, which pdf.js alone reads ahead of
 *     /ColorSpace;
 *   - a mesh shading (/ShadingType 4 to 7) only with the /Decode, the bit
 *     sizes and the function PDFium checks and pdf.js only reads, no
 *     /Background, and no /BBox but one that holds the whole mesh
 *     (`checkMesh`); a lattice only with vertices that fill whole bytes;
 *     a function, and without one a /Decode, that gives no colour outside
 *     0 to 1, which pdf.js bounds at the vertices and PDFium at every
 *     pixel; and a function only as a straight line between the inputs of
 *     each figure, since pdf.js runs it at the vertices and PDFium at
 *     every pixel (`assertMeshFunctionsDrawAlike`, mesh-function.ts: a
 *     check of the mesh's data, run with the other checks of a copy's
 *     data, not at every seal);
 *   - no ExtGState transfer function: /TR2 only /Default or /Identity, and
 *     then no /TR function (PDFium reads /TR2 and ignores /TR beside it,
 *     pdf.js reads only /TR); /TR only /Identity, /Default or an array of
 *     one or four /Identity. pdf.js applies a function only as a canvas
 *     filter, which its node build (the upload check's) lacks, as would a
 *     browser whose canvas has no `filter`, so it draws unchanged what
 *     PDFium and Chrome's pdf.js draw through the function; and on one it
 *     cannot build pdf.js drops the whole ExtGState, with its opacity and
 *     soft mask, where PDFium ignores just the /TR. A new copy holds none:
 *     `removeTransferFunctions` takes out the ones a real tool writes, and
 *     the rest are refused.
 *
 * Every indirect object, and the dictionaries and arrays nested in it, is
 * visited, so a colour space in a form's, a pattern's or a glyph's
 * resources, an image's, a shading's or another space's is checked as well
 * as a page's. A space written out in an inline image is in content, where
 * this does not reach: content-lexer.ts refuses there every kind held to
 * its parameters here. The numbers a colour operator gives a /CalRGB space
 * are held to the space's bounds, and those it gives a /Lab space to a
 * colour the two viewers paint no more than a shade apart, where content
 * is followed (`ColourSpaceShape`; page-content.ts,
 * `assertColourOperandsAgree`). A /Lab colour that does not come from an
 * operand is held to the same here, wherever it can be read
 * (`labResultsFar`, `labBoxFar`): every result a tint transform or a
 * shading's function can give the space (pdf.js brings a* and b* within
 * the /Range and PDFium does not, so results past it are one colour on
 * the signing page and many in Chrome), every entry of an /Indexed table
 * over it, and every colour a mesh's /Decode can name. Not held: the
 * samples of a /Lab image. A real picture in /Lab has colours the two
 * paint further apart than that (31 of the 24,250 in one tiff2pdf made
 * of a photograph, up to 22 levels), and a JPEG's samples, or those
 * written with a /Predictor, are not decoded here at all.
 * Decodes ICC profiles and Type 4 programs, which are small: run under a
 * decode budget.
 *
 * Worker-side: pdf-lib, pdf-values.ts, geometry-check.ts and the pure
 * readers (icc-profile.ts, calrgb-space.ts, ps-function.ts,
 * mesh-function.ts, content-lexer.ts's /Lab conversion). No prisma, env,
 * crypto, audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFBool, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, PDFString, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { calRgbFault } from './calrgb-space';
import { LAB_VIEWERS_APART, labViewersApart } from './content-lexer';
import {
  functionCounts, functionJumps, functionKnots, functionOutputs, functionResults, outputBounds, sampledReadingsFault, stitchedEndsFault,
} from './geometry-check';
import { iccProfileFault, type SpendSteps } from './icc-profile';
import { bendOver, meshFigureStretches } from './mesh-function';
import { ResourceDrawError, decodedAsPdfjs, dictionaryOf, directNumbers, everyContainer, isPlainDict } from './pdf-values';
import { PdfComplexityError } from './seal-limits';
import { postScriptFunctionFault, postScriptFunctionSpan } from './ps-function';

const N = (name: string) => PDFName.of(name);
const DEVICE_COMPONENTS = new Map([['DeviceGray', 1], ['DeviceRGB', 3], ['DeviceCMYK', 4]]);
const DEVICE_BY_COMPONENTS: Record<number, string> = { 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' };
const DEFAULT_SPACES: ReadonlyArray<readonly [string, number]> = [['DefaultGray', 1], ['DefaultRGB', 3], ['DefaultCMYK', 4]];
/** Nesting of colour spaces (an /Indexed over a /Separation over ...) and of stitched functions this check follows. */
const MAX_SPACE_DEPTH = 8;
/** Functions followed in the transfer functions of one document, the parts of stitched ones counted each time they are named. */
const MAX_TRANSFER_PARTS = 4096;

const nameOf = (value: unknown): string | undefined => (value instanceof PDFName ? value.decodeText() : undefined);

/**
 * A colour space as both viewers build it: how many operands a colour in it
 * takes, whether they feed a tint transform (/Separation, /DeviceN), the
 * highest index of an /Indexed space, for a /CalRGB space the `bounds` its
 * operands must keep to, a low and a high end for each (0 to 1), and for a
 * /Lab space its white point and /Range (`lab`), by which a colour's
 * operands are held to what both viewers paint nearly alike; or
 * `'pattern'`.
 */
export type ColourSpaceShape = {
  components: number; tint: boolean; high?: number; bounds?: readonly number[]; lab?: readonly number[];
  /** An /ICCBased space: one a copy of an earlier version still holds (a new copy's is rewritten to the device space). */
  profile?: boolean;
} | 'pattern';

const UNIT_BOUNDS: readonly number[] = [0, 1, 0, 1, 0, 1];

/**
 * The /Range of a /Lab space's dictionary, four numbers, a pair in order
 * for a* and for b*; the default when there is none; undefined for anything
 * else (pdf.js falls back to the default from a pair out of order and reads
 * a short array as no bound at all; PDFium reads what is written).
 */
function labRange(parameters: PDFDict, resolve: (value: PDFObject | undefined) => PDFObject | undefined): number[] | undefined {
  if (parameters.get(N('Range')) === undefined) return [-100, 100, -100, 100];
  const range = directNumbers(resolve(parameters.get(N('Range'))));
  return range?.length === 4 && range[0]! <= range[1]! && range[2]! <= range[3]! ? range : undefined;
}

/**
 * The shape of the colour space `value` (a name, an array, or a reference
 * to one), or undefined when pdf.js and PDFium would not both build that
 * space from it: a name other than a device space or /Pattern (pdf.js
 * resolves any other against the resources of whatever content is running,
 * PDFium does not), an abbreviation, a device space with parameters, an
 * /Indexed space over another (pdf.js looks a colour up twice, PDFium
 * paints black), a /Separation or /DeviceN space whose alternate is itself
 * one, or an /Indexed space (pdf.js builds it; PDFium does not, and keeps
 * the space and the colour it had), an unknown family, anything malformed.
 */
export function colourSpaceShape(doc: PDFDocument, value: PDFObject | undefined, depth = 0): ColourSpaceShape | undefined {
  if (depth > MAX_SPACE_DEPTH) return undefined;
  const resolve = (v: PDFObject | undefined) => (v instanceof PDFRef ? doc.context.lookup(v) : v);
  const space = resolve(value);
  const plain = (components: number | undefined): ColourSpaceShape | undefined =>
    (components === undefined ? undefined : { components, tint: false });
  if (space instanceof PDFName) {
    return space === N('Pattern') ? 'pattern' : plain(DEVICE_COMPONENTS.get(space.decodeText()));
  }
  if (!(space instanceof PDFArray) || space.size() === 0) return undefined;
  const family = nameOf(resolve(space.get(0)));
  const base = (index: number) => {
    const shape = colourSpaceShape(doc, space.get(index), depth + 1);
    return shape === 'pattern' ? undefined : shape;
  };
  switch (family) {
    case 'DeviceGray':
    case 'DeviceRGB':
    case 'DeviceCMYK':
      return space.size() === 1 ? plain(DEVICE_COMPONENTS.get(family)) : undefined;
    case 'CalGray':
      return isPlainDict(resolve(space.get(1))) ? plain(1) : undefined;
    case 'CalRGB':
      return isPlainDict(resolve(space.get(1))) ? { components: 3, tint: false, bounds: UNIT_BOUNDS } : undefined;
    case 'Lab': {
      const parameters = resolve(space.get(1));
      const range = isPlainDict(parameters) ? labRange(parameters, resolve) : undefined;
      const white = isPlainDict(parameters) ? directNumbers(resolve(parameters.get(N('WhitePoint')))) : undefined;
      // What a colour's operands are worked out against, in each viewer (content-lexer.ts, `labViewersApart`).
      return range && white?.length === 3 ? { components: 3, tint: false, lab: [white[0]!, white[2]!, ...range] } : undefined;
    }
    case 'ICCBased': {
      const profile = space.size() > 1 ? resolve(space.get(1)) : undefined;
      const n = profile instanceof PDFStream ? resolve(profile.dict.get(N('N'))) : undefined;
      return n instanceof PDFNumber && DEVICE_BY_COMPONENTS[n.asNumber()] ? { components: n.asNumber(), tint: false, profile: true } : undefined;
    }
    case 'Indexed': {
      // An /Indexed base under an /Indexed space: pdf.js builds it, PDFium does not.
      const under = space.size() < 4 ? undefined : base(1);
      if (!under || under.high !== undefined) return undefined;
      const high = resolve(space.get(2));
      const lookup = resolve(space.get(3));
      const sized = high instanceof PDFNumber && Number.isInteger(high.asNumber()) && high.asNumber() >= 0 && high.asNumber() <= 255;
      return sized && (lookup instanceof PDFString || lookup instanceof PDFHexString || lookup instanceof PDFStream)
        ? { components: 1, tint: false, high: (high as PDFNumber).asNumber() } : undefined;
    }
    case 'Separation':
    case 'DeviceN': {
      const alternate = space.size() < 4 ? undefined : base(2);
      // An alternate that takes tints or an index: what PDFium calls a special space, and does not build under another.
      if (!alternate || alternate.tint || alternate.high !== undefined || !dictionaryOf(resolve(space.get(3)))) return undefined;
      const names = resolve(space.get(1));
      if (family === 'Separation') return names instanceof PDFName ? { components: 1, tint: true } : undefined;
      const inks = names instanceof PDFArray ? names.asArray().map(resolve) : [];
      return inks.length > 0 && inks.every((ink) => ink instanceof PDFName) ? { components: inks.length, tint: true } : undefined;
    }
    case 'Pattern':
      return space.size() === 1 || base(1) ? 'pattern' : undefined;
    default:
      return undefined;
  }
}

/**
 * The shape of the space under the /Pattern space `value` (`[/Pattern
 * /DeviceRGB]`), in which an uncoloured tiling pattern is given its
 * colour; undefined for any other space, and for one with none under it.
 */
export function patternBaseShape(doc: PDFDocument, value: PDFObject | undefined): Exclude<ColourSpaceShape, 'pattern'> | undefined {
  const space = value instanceof PDFRef ? doc.context.lookup(value) : value;
  if (!(space instanceof PDFArray) || space.size() < 2 || colourSpaceShape(doc, space) !== 'pattern') return undefined;
  const base = colourSpaceShape(doc, space.get(1), 1);
  return base === 'pattern' ? undefined : base;
}

/** The component count of a device colour space given as a name or a one-element array, or undefined. */
function deviceComponents(doc: PDFDocument, value: PDFObject | undefined): number | undefined {
  const shape = colourSpaceShape(doc, value);
  if (!shape || shape === 'pattern') return undefined;
  const space = value instanceof PDFRef ? doc.context.lookup(value) : value;
  const family = space instanceof PDFArray ? space.lookup(0) : space;
  return family instanceof PDFName && DEVICE_COMPONENTS.has(family.decodeText()) ? shape.components : undefined;
}

/**
 * Whether painting the shading `dict` with `sh` shows its /Background in
 * pdf.js, which PDFium never does for `sh`: it has one, and is not an axial
 * shading extended both ways (see the module comment).
 */
export function backgroundShownBySh(doc: PDFDocument, dict: PDFDict): boolean {
  if (dict.get(N('Background'), true) === undefined) return false;
  const resolve = (v: PDFObject | undefined) => (v instanceof PDFRef ? doc.context.lookup(v) : v);
  const type = resolve(dict.get(N('ShadingType')));
  const extend = resolve(dict.get(N('Extend')));
  const both = extend instanceof PDFArray && extend.size() === 2 && extend.asArray().every((value) => value === PDFBool.True);
  return !(type instanceof PDFNumber && type.asNumber() === 2 && both);
}

/** How near, for each unit of the larger radius, a radial shading's smaller circle may come to the larger from inside or out before the two count as touching. */
const RADIAL_TOUCHING = 1e-6;
/**
 * The least an axial shading's axis may be long, and a cone's wider circle
 * across, in the shading's own units: three times what Skia, which draws
 * the signing page's canvas, takes for no length at all (2^-15), and twice
 * the length from which the two viewers were seen to paint alike
 * (0.00005; at 0.00002 pdf.js paints one colour all over). Chrome writes
 * an SVG's gradient in the SVG's own units, with the scale in the
 * pattern's /Matrix: an axis of 0.0002 for a drawing in metres, three
 * points long on the page.
 */
const MIN_SHADING_EXTENT = 1e-4;
/** And the least for each unit of its largest coordinate: 32 steps of the float the canvas keeps a coordinate in. */
const MIN_SHADING_EXTENT_SHARE = 2 ** -18;
/** How far above 0 a /CalRGB space's /BlackPoint may be: pdf.js then moves no colour by half a step of 255 for it, and PDFium never reads it. */
const BLACK_POINT_MAX = 0.1;
/** How far from 1 pdf.js may bring a component of a /Lab space's white, in linear light: a step of 255 and a half, at white. */
const LAB_WHITE_TOLERANCE = 0.02;

/**
 * Why a /CalRGB space's dictionary is one the viewers convert differently,
 * or undefined (calrgb-space.ts). Its entries must be what both read: a
 * /WhitePoint of three numbers, the second 1; a /Gamma, if present, of
 * three numbers above 0 (pdf.js reads a negative one as 1, PDFium raises
 * to it); a /Matrix, if present, of nine (pdf.js reads the entries a short
 * one lacks as no number, PDFium as 0); and a /BlackPoint, which pdf.js
 * alone compensates for, of nothing or next to it.
 */
function calRgbDictionaryFault(
  parameters: PDFDict, resolve: (value: PDFObject | undefined) => PDFObject | undefined, measured: Map<string, boolean>, spend: SpendSteps,
): string | undefined {
  const numbers = (key: string, count: number, fallback: number[]): number[] | undefined => {
    if (parameters.get(N(key)) === undefined) return fallback;
    const values = directNumbers(resolve(parameters.get(N(key))));
    return values?.length === count ? values : undefined;
  };
  const white = numbers('WhitePoint', 3, []);
  if (!white?.length || !(white[0]! > 0 && white[1] === 1 && white[2]! > 0)) return 'has a /WhitePoint that is not three numbers, the second 1';
  const black = numbers('BlackPoint', 3, [0, 0, 0]);
  if (!black?.every((value) => value >= 0 && value <= BLACK_POINT_MAX)) return 'has a /BlackPoint, which only pdf.js compensates for';
  const gamma = numbers('Gamma', 3, [1, 1, 1]);
  const matrix = numbers('Matrix', 9, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  if (!gamma?.every((value) => value > 0) || !matrix) return 'has a /Gamma that is not three numbers above 0, or a /Matrix that is not nine';
  // The measurement is by the numbers, and costs some 20 ms: a file that
  // writes the same space out for every image (tiff2pdf does, for each
  // strip and tile of a scan) has it measured once. Each set of numbers
  // measured counts against COLOUR_STEPS_A_COPY.
  const written = [...white, ...gamma, ...matrix].join(' ');
  let far = measured.get(written);
  if (far === undefined) measured.set(written, far = calRgbFault(white, gamma, matrix, spend) !== undefined);
  return far ? 'is far from the device colours PDFium draws its images in' : undefined;
}

/**
 * Why a /Lab space's dictionary is one the viewers convert differently, or
 * undefined. PDFium converts every /Lab colour from one fixed white, close
 * to D65, whatever /WhitePoint says; pdf.js scales by the /WhitePoint
 * given, with a matrix for D50 when its Z is below 1 and for D65
 * otherwise. Under the white points producers write (D50, D65) white is
 * white and gray is gray in both; under any other pdf.js tints every
 * colour (white is magenta under [5 1 5]) and PDFium none. So the white
 * pdf.js makes of the /WhitePoint must be white: each component within
 * LAB_WHITE_TOLERANCE of 1. And /Range must be two pairs in order
 * (`labRange`).
 */
function labDictionaryFault(parameters: PDFDict, resolve: (value: PDFObject | undefined) => PDFObject | undefined): string | undefined {
  const white = directNumbers(resolve(parameters.get(N('WhitePoint'))));
  if (white?.length !== 3 || white[1] !== 1) return 'has a /WhitePoint that is not three numbers, the second 1';
  const [x, , z] = white as [number, number, number];
  // pdf.js's two matrices (`LabCS`), applied to the white point.
  const made = z < 1
    ? [3.1339 * x - 1.617 - 0.4906 * z, -0.9785 * x + 1.916 + 0.0333 * z, 0.072 * x - 0.229 + 1.4057 * z]
    : [3.2406 * x - 1.5372 - 0.4986 * z, -0.9689 * x + 1.8758 + 0.0415 * z, 0.0557 * x - 0.204 + 1.057 * z];
  if (!made.every((value) => Math.abs(value - 1) <= LAB_WHITE_TOLERANCE)) return 'has a /WhitePoint that is neither D50 nor D65, which only pdf.js applies';
  return labRange(parameters, resolve) ? undefined : 'has a /Range that is not two pairs of numbers, each in order';
}

/**
 * How far a mesh's function may be from a straight line between the inputs
 * of one figure, on any result, each from 0 to 1: 16 levels of 255. pdf.js
 * shades between the function's results at the vertices and PDFium runs it
 * for every pixel, so the two paint that far apart where the function
 * bends one way (a colour map of straight parts, at the cell a joint falls
 * in), and up to twice that where it bends both ways. pgfplots' `surf,
 * shader=interp` of 15 samples a row comes to 14 levels (0.053) with its
 * default colour map and 12 with viridis; a single triangle across a
 * colour map of three parts, as its `patch` plot writes one, to 255.
 */
const MESH_FUNCTION_BEND = 16 / 255;

/** How far past a bound a colour may be and still be the bound to both: less than a step of a 16-bit sample. */
const COLOUR_BOUND_SLACK = 1e-6;

/** How many values along each of L*, a* and b* stand for a box of /Lab colours that cannot be followed more closely. */
const LAB_GRID = 9;
/** How many stretches the inputs of a calculator function are cut into at the most, in all, to follow its results into a /Lab space. */
const LAB_CALCULATOR_STRETCHES = 4096;
/**
 * How many stretches the calculator functions of one copy may be followed
 * over in all, into /Lab spaces. These rules run on every copy of an
 * envelope at every seal, in one job with one time limit: a swatch book of
 * sixty spot inks, as Ghostscript writes one, takes some 2300 stretches
 * and a sixteenth of a second, and this many take about a second, so that
 * the 25 documents an envelope may hold cannot between them run the seal
 * out of its time on this rule. Past it the copy is too complex.
 */
export const LAB_CALCULATOR_STRETCHES_A_COPY = 8 * LAB_CALCULATOR_STRETCHES;

/**
 * How many steps the colour rules below may take on one copy, in all, for
 * the work whose amount nothing else bounds: a file of a few hundred
 * bytes more asks for another 20 ms of it. A step is what
 * `matrixShaperFault` counts in (icc-profile.ts, SHAPER_WALK_STEPS), and
 * takes 0.65 µs. What is counted, each as measured:
 *
 *   - measuring a /CalRGB space, by its numbers, as pdf.js and as PDFium
 *     convert it, and a matrix profile of a copy that keeps its /ICCBased
 *     spaces, by its bytes: the steps `matrixShaperFault` reports. sRGB as
 *     /CalRGB is 32,000 steps and 20 ms; the dearest space found that
 *     still passes, of primaries 0.9% wider, 219,289 and 141 ms. Three
 *     hundred spaces a gamma of 0.0001 apart, all of which pass, took 7 s
 *     a copy before this was counted;
 *   - a stretch of a calculator function followed into /Lab:
 *     LAB_STRETCH_STEPS, 31.7 µs;
 *   - a point of the results of a function that is followed
 *     (geometry-check.ts, `functionOutputs`), into /Lab or a space that
 *     bounds its colours: FUNCTION_POINT_STEPS, 3.3 µs at the most. A
 *     sampled tint transform of 256 samples is 765 points, and 2,000 of
 *     them into /Lab took 4.3 s a copy;
 *   - a /Lab colour tried otherwise (an entry of an /Indexed table, a
 *     value of the grid a box of colours is tried by): LAB_COLOUR_STEPS,
 *     1.05 µs at the most;
 *   - a corner at which the two readings of a sampled tint transform of
 *     several inputs are compared (geometry-check.ts,
 *     `sampledReadingsFault`): SAMPLED_COMPARISONS_A_STEP of them a step,
 *     10.5 ns each at the most. A table of four inks, 17 samples each, is
 *     3.1 million of them and 33 ms, in a few hundred bytes once deflated.
 *
 * The bound is what the stretches a copy may follow came to before the
 * rest was counted (LAB_CALCULATOR_STRETCHES_A_COPY of them: 1,605,632
 * steps, 1.04 s), now for all of it together. So no copy that passed for
 * its calculator functions is refused, and none takes longer over this
 * work than one could for them alone. These rules run on every copy of an
 * envelope at every seal, in one job with one time limit, of which the
 * least is the 40 s of the last attempt (lifecycle.ts,
 * FENCED_BUILD_TIMEOUT_MS; the others have 60 s), and an envelope may hold
 * 25 documents (seal-limits.ts, DEFAULT_PDF_MAX_ENVELOPE_ITEMS): 25 times
 * 1.04 s is 26 s between them at the most (the whole seal of 25 copies,
 * each with as many /CalRGB spaces as the bound allows, took 28 s), where
 * 25 documents of 300 /CalRGB spaces, at 7 s each, come to 175 s. An
 * upload has 30 s to itself, which was all that bounded the rest before.
 *
 * It is 50 /CalRGB spaces of sRGB's primaries, 100 such profiles, 349
 * sampled tint transforms into /Lab, 3,136 /Indexed tables of 256 /Lab
 * colours or 326 tables of four inks, nine samples each, where a real
 * document holds one or two /CalRGB spaces. Past it the copy is too
 * complex: an upload is refused when its copy is made, not found out at
 * the seal.
 */
const LAB_STRETCH_STEPS = 49;
const FUNCTION_POINT_STEPS = 6;
const LAB_COLOUR_STEPS = 2;
const SAMPLED_COMPARISONS_A_STEP = 40;
export const COLOUR_STEPS_A_COPY = LAB_CALCULATOR_STRETCHES_A_COPY * LAB_STRETCH_STEPS;

/** Whether the two viewers paint the /Lab colour `l a b` of the space `lab` more than a shade apart (content-lexer.ts, `labViewersApart`). */
const labFar = (l: number, a: number, b: number, lab: readonly number[]) => !(labViewersApart(l, a, b, lab) <= LAB_VIEWERS_APART);

/**
 * Whether any colour of the box `bounds` (a low and a high end for L*, a*
 * and b*) is one the viewers paint more than a shade apart, by a grid of
 * LAB_GRID values along each: for the colours a function gives that cannot
 * be followed (a calculator function, a function of several inputs, an
 * array of functions) and those a mesh's /Decode names. It is the whole
 * box that is held, so a wide one, as a /Range of all of Lab is, fails.
 */
function labBoxFar(bounds: readonly number[] | undefined, lab: readonly number[], grid = LAB_GRID): boolean {
  if (!bounds || bounds.length < 6) return true;
  for (let i = 0; i < 6; i++) if (!Number.isFinite(bounds[i])) return true;
  const along = (i: number) => Array.from({ length: grid }, (_unused, k) => bounds[2 * i]! + (k / (grid - 1)) * (bounds[2 * i + 1]! - bounds[2 * i]!));
  const [ls, as, bs] = [along(0), along(1), along(2)];
  for (const l of ls) for (const a of as) for (const b of bs) if (!(labViewersApart(l, a, b, lab) <= LAB_VIEWERS_APART)) return true;
  return false;
}

/**
 * How far below LAB_VIEWERS_APART every colour tried of a small box must
 * be for the box to be settled without following the function further
 * into it, for values tried a unit apart: between two such values the two
 * viewers move apart by a few levels at the most. Values tried closer
 * together need less, in proportion, and never less than the one level
 * the difference is counted in.
 */
const LAB_SETTLED_MARGIN = 4;

/**
 * Whether the box `bounds` of /Lab colours, no side of it longer than
 * LAB_GRID - 1, is one the viewers paint alike all through: every colour
 * tried lies below LAB_VIEWERS_APART by the margin its neighbours' distance
 * asks for (LAB_SETTLED_MARGIN). The colours tried are a unit apart at the
 * most along each side, and no more of them than that takes: the two ends
 * of a side shorter than a unit, one value for a side of no length. A tint
 * transform's results over a short stretch of tints are such a box, a
 * hundredth of a unit across, and trying nine values along each of its
 * sides, as a box of unknown size is tried, was most of what following a
 * swatch book's inks cost.
 */
function labBoxSettled(bounds: readonly number[], lab: readonly number[]): boolean {
  let gap = 0;
  const values = (i: number) => {
    const [low, side] = [bounds[2 * i]!, bounds[2 * i + 1]! - bounds[2 * i]!];
    if (!(side > 0)) return [low];
    const count = Math.max(2, Math.ceil(side) + 1);
    gap = Math.max(gap, side / (count - 1));
    return Array.from({ length: count }, (_unused, k) => low + (k / (count - 1)) * side);
  };
  for (let i = 0; i < 6; i++) if (!Number.isFinite(bounds[i])) return false;
  const [ls, as, bs] = [values(0), values(1), values(2)];
  const within = LAB_VIEWERS_APART - (gap > 0 ? Math.max(1, LAB_SETTLED_MARGIN * gap) : 0);
  for (const l of ls) for (const a of as) for (const b of bs) if (!(labViewersApart(l, a, b, lab) <= within)) return false;
  return true;
}

/** The transfer functions that set nothing in any viewer: the two names, not an array of them. */
const isNoTransfer = (value: PDFObject | undefined) => value === N('Identity') || value === N('Default');

/**
 * What the colour rules and the transfer-function rewrite both read of
 * `doc`: its Type 4 functions, each shown once to be one both viewers
 * compute alike, and which transfer functions pdf.js builds.
 */
function functionReaders(doc: PDFDocument) {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const refuse = (message: string): never => {
    throw new ResourceDrawError(message);
  };
  const isType4 = (value: unknown): value is PDFStream => {
    if (!(value instanceof PDFStream)) return false;
    const type = resolve(value.dict.get(N('FunctionType')));
    return type instanceof PDFNumber && type.asNumber() === 4;
  };

  // Each Type 4 function's inputs, outputs and /Domain, once it is shown to
  // be one both viewers compute alike.
  const calculators = new Map<PDFStream, { inputs: number; outputs: number; domain: number[] }>();
  const calculator = (fn: PDFStream) => {
    let shape = calculators.get(fn);
    if (shape) return shape;
    const domain = directNumbers(resolve(fn.dict.get(N('Domain'))));
    const range = directNumbers(resolve(fn.dict.get(N('Range'))));
    const program = decodedAsPdfjs(doc, fn);
    const fault = !domain || !range
      ? 'a /Domain or /Range that is not an array of direct numbers'
      : !program ? 'data that cannot be decoded as pdf.js decodes it' : postScriptFunctionFault(program, domain, range);
    if (fault !== undefined) refuse(`A PostScript calculator function (/FunctionType 4) has ${fault}`);
    shape = { inputs: domain!.length / 2, outputs: range!.length / 2, domain: domain! };
    calculators.set(fn, shape);
    return shape;
  };
  /** A Type 4 function where it is used: it must take `inputs` values, each anywhere in `from..to`, and give `outputs`. */
  const checkCalculatorUse = (fn: PDFObject | undefined, inputs: number, outputs: number | undefined, from: number, to: number) => {
    if (!isType4(fn)) return;
    const shape = calculator(fn);
    const holds = shape.domain.every((bound, i) => (i % 2 === 0 ? bound <= from : bound >= to));
    if (shape.inputs !== inputs || shape.outputs !== outputs || !holds) {
      refuse('A PostScript calculator function (/FunctionType 4) does not fit the inputs and outputs of its use');
    }
  };

  /**
   * Throws unless `value` is a transfer function pdf.js builds, of type 0, 2
   * or 3, or a calculator function both viewers compute alike. On any other
   * pdf.js throws, and drops the whole ExtGState with its opacity and soft
   * mask, where PDFium ignores just the /TR.
   */
  let transferParts = 0;
  const checkTransferFunction = (value: PDFObject | undefined, depth: number): void => {
    const unbuildable = (): never => refuse('An ExtGState has a transfer function (/TR) that is not a function pdf.js builds');
    const dict = dictionaryOf(value);
    const type = resolve(dict?.get(N('FunctionType')));
    const functionType = type instanceof PDFNumber ? type.asNumber() : NaN;
    if (!dict || ![0, 2, 3, 4].includes(functionType) || depth > MAX_SPACE_DEPTH) return unbuildable();
    // A stitching function can name the same parts over again at every level.
    if (++transferParts > MAX_TRANSFER_PARTS) return unbuildable();
    if (functionType === 4) {
      if (!isType4(value)) return unbuildable();
      if (depth === 0) checkCalculatorUse(value, 1, 1, 0, 1);
      else calculator(value);
    } else if (functionType === 3) {
      const parts = resolve(dict.get(N('Functions')));
      if (!(parts instanceof PDFArray)) return unbuildable();
      for (const part of parts.asArray()) checkTransferFunction(resolve(part), depth + 1);
    }
  };
  return { resolve, refuse, isType4, calculator, checkCalculatorUse, checkTransferFunction };
}

/**
 * Throws `ResourceDrawError` unless the function of every mesh shading
 * of `doc` (/ShadingType 4 to 7) is, between the inputs of each of the
 * mesh's figures (mesh-function.ts), something both viewers shade alike:
 * pdf.js runs it at the vertices and shades between the colours, PDFium
 * shades between the inputs and runs it at every pixel, so over each
 * figure it must be a straight line, to within MESH_FUNCTION_BEND; and in
 * a colour space other than gray and RGB (a device space, or a profile's
 * of one or three components), where a straight line of results is not
 * one of colours, as good as one colour. A calculator function is not
 * followed between its inputs, and must be as good as one colour over all
 * of them.
 *
 * This reads every vertex of every such mesh, which a document may hold
 * megabytes of: it is one of the checks of a copy's data, run when the
 * copy is written and at seal time only for a copy an earlier
 * canonicalizer wrote (copy-checks.ts), under a decode budget, and after
 * `assertColourResourcesDrawAlike`, which holds the dictionary it reads
 * to its shape (`checkMesh`).
 */
export function assertMeshFunctionsDrawAlike(doc: PDFDocument): void {
  const { resolve, refuse, isType4 } = functionReaders(doc);
  const check = (dict: PDFDict, shadingType: 4 | 5 | 6 | 7, stream: PDFStream, raw: PDFObject, decode: readonly number[]) => {
    const what = 'A mesh shading with a function';
    const data = decodedAsPdfjs(doc, stream);
    if (!data) return refuse(`${what} has data that cannot be decoded as pdf.js decodes it`);
    const number = (key: string) => (dict.get(N(key)) as PDFNumber | undefined)?.asNumber() ?? 0;
    const bitsPerComponent = number('BitsPerComponent');
    const stretches = meshFigureStretches(data, {
      type: shadingType, bitsPerCoordinate: number('BitsPerCoordinate'), bitsPerComponent, bitsPerFlag: number('BitsPerFlag'), verticesPerRow: number('VerticesPerRow'),
    });
    if (typeof stretches === 'string') return refuse(`${what} has ${stretches}, which the viewers read differently`);
    const functions = raw instanceof PDFArray ? raw.asArray() : [raw];
    const [low, high] = [decode[4]!, decode[5]!];
    const [from, to] = [Math.min(low, high), Math.max(low, high)];
    // Gray or RGB, by a device space or by a profile: a copy an earlier
    // canonicalizer wrote keeps its /ICCBased spaces, and a profile that
    // passes (icc-profile.ts) shifts every colour of a straight line a
    // little, as it does a flat fill's.
    const space = colourSpaceShape(doc, dict.get(N('ColorSpace')));
    const written = resolve(dict.get(N('ColorSpace')));
    const family = nameOf(written instanceof PDFArray ? resolve(written.get(0)) : written);
    const straight = space !== undefined && space !== 'pattern' && (space.components === 1 || space.components === 3)
      && (family === 'ICCBased' || DEVICE_COMPONENTS.has(family ?? ''));
    const bent = () => refuse(`${what} is one pdf.js runs at the vertices alone, where the function is no straight line between them`);
    // Each result's own span, by which its bend is measured: as wide as its /Range, or 1.
    const unit = (fn: PDFObject, j: number) => {
      const range = directNumbers(resolve(dictionaryOf(resolve(fn))?.get(N('Range'))));
      return range && range.length > 2 * j + 1 ? Math.max(1, range[2 * j + 1]! - range[2 * j]!) : 1;
    };
    const knots = new Set<number>([from, to]);
    for (const fn of functions) {
      const target = resolve(fn);
      if (isType4(target)) {
        const program = decodedAsPdfjs(doc, target);
        const range = directNumbers(resolve(target.dict.get(N('Range'))));
        const span = program && range ? postScriptFunctionSpan(program, [from, to], range.length / 2) : undefined;
        if (!span || span.some((end, i) => i % 2 === 1 && !(Math.min(end, range![i]!) - Math.max(span[i - 1]!, range![i - 1]!) <= MESH_FUNCTION_BEND * unit(fn, (i - 1) / 2)))) bent();
        continue;
      }
      const own = functionKnots(doc, fn, from, to);
      if (!own) return bent();
      for (const knot of own) knots.add(knot);
    }
    const followed = functions.filter((fn) => !isType4(resolve(fn)));
    if (followed.length === 0) return;
    const ordered = [...knots].sort((a, b) => a - b);
    const results = new Map<number, number[] | undefined>();
    const at = (input: number) => {
      if (!results.has(input)) {
        const all = followed.map((fn) => functionResults(doc, fn, input)?.map((result, j) => result / unit(fn, j)));
        results.set(input, all.every((one) => one !== undefined) ? all.flat() as number[] : undefined);
      }
      return results.get(input);
    };
    const top = 2 ** bitsPerComponent - 1;
    for (const stretch of stretches) {
      const [least, greatest] = [Math.floor(stretch / 65536), stretch % 65536].map((value) => low + (value / top) * (high - low)) as [number, number];
      if (!(bendOver(Math.min(least, greatest), Math.max(least, greatest), ordered, at, !straight) <= MESH_FUNCTION_BEND)) bent();
    }
  };
  for (const { dict, stream } of everyContainer(doc)) {
    if (!dict || !stream) continue;
    const type = resolve(dict.get(N('ShadingType')));
    const shadingType = type instanceof PDFNumber ? type.asNumber() : NaN;
    const raw = resolve(dict.get(N('Function')));
    const decode = directNumbers(resolve(dict.get(N('Decode'))));
    // Any other mesh, `assertColourResourcesDrawAlike` has refused or has no function to follow.
    if ((shadingType === 4 || shadingType === 5 || shadingType === 6 || shadingType === 7) && raw !== undefined && decode?.length === 6) {
      check(dict, shadingType, stream, raw, decode);
    }
  }
}

/**
 * Throws `ResourceDrawError` unless every colour space, function, shading
 * and transfer function of `doc` is one pdf.js and PDFium turn into the same
 * colours (see the module comment). Called by `assertResourcesDrawAlike`,
 * so on every canonical copy, when it is written and at every seal, under a
 * decode budget.
 */
export function assertColourResourcesDrawAlike(doc: PDFDocument): void {
  const { resolve, refuse, isType4, calculator, checkCalculatorUse } = functionReaders(doc);

  // What the work that is counted has taken on this copy, against COLOUR_STEPS_A_COPY.
  let spent = 0;
  const spend: SpendSteps = (steps) => {
    if ((spent += steps) > COLOUR_STEPS_A_COPY) {
      throw new PdfComplexityError('seal_objects', `PDF colour spaces and functions take more than ${COLOUR_STEPS_A_COPY} steps to check`);
    }
  };
  const spendPoints = (points: number) => spend(points * FUNCTION_POINT_STEPS);
  const spendComparisons = (comparisons: number) => spend(Math.ceil(comparisons / SAMPLED_COMPARISONS_A_STEP));
  /** `labBoxFar` by its whole grid, for a box that is no stretch of a calculator function's (those are counted by the stretch). */
  const labGridFar = (bounds: readonly number[] | undefined, lab: readonly number[]): boolean => {
    spend(LAB_GRID ** 3 * LAB_COLOUR_STEPS);
    return labBoxFar(bounds, lab);
  };

  /**
   * Whether the one-input function `fn`, run over `from` to `to`, gives a
   * /Lab colour the viewers paint more than a shade apart: each result it
   * can give is worked out (`functionOutputs`), or, for a function that
   * cannot be followed, the whole box its results lie in.
   */
  const labResultsFar = (fn: PDFObject | undefined, from: number, to: number, lab: readonly number[]): boolean => {
    const target = resolve(fn);
    if (isType4(target)) return labCalculatorFar(target, [from, to], lab);
    const results = functionOutputs(doc, fn, from, to, 0, spendPoints);
    if (!results) return labGridFar(outputBounds(doc, fn), lab);
    return results.some((result) => result.length < 3 || labFar(result[0]!, result[1]!, result[2]!, lab));
  };
  /**
   * The same for a calculator function, of any number of inputs, each
   * anywhere in its pair of `over`. The box its results lie in over a
   * stretch of its inputs (ps-function.ts follows the program on ranges),
   * held to the function's /Range as both viewers hold a result, is tried
   * on a grid once it is small enough for the grid to be a fine one; a
   * larger box, or one that holds a colour the two paint nearly as far
   * apart as they may, is no verdict on the function, whose results are a thin part of it, so the
   * stretch is cut in two along each input and each part tried again,
   * down to stretches of which LAB_CALCULATOR_STRETCHES make up the
   * whole, where the box is worked out at its corners and between them
   * and stands for the results. Most of a transform from white to an ink
   * both paint alike is settled a few cuts in (`labBoxSettled`), some forty
   * stretches an ink. The stretches of every function of the copy count
   * against LAB_CALCULATOR_STRETCHES_A_COPY, and with the rest of what is
   * counted against COLOUR_STEPS_A_COPY.
   */
  let labStretches = 0;
  const labCalculatorFar = (fn: PDFStream, over: readonly number[], lab: readonly number[]): boolean => {
    const program = decodedAsPdfjs(doc, fn);
    const range = directNumbers(resolve(fn.dict.get(N('Range'))));
    const inputs = over.length / 2;
    if (!program || !range || range.length < 6) return true;
    // How often a stretch may be cut in two along every input.
    const depth = Math.floor(Math.log2(LAB_CALCULATOR_STRETCHES) / inputs);
    if (depth < 1) return labGridFar(range, lab);
    const far = (domain: readonly number[], cuts: number): boolean => {
      if (++labStretches > LAB_CALCULATOR_STRETCHES_A_COPY) {
        throw new PdfComplexityError('seal_objects', `PDF tint transforms take more than ${LAB_CALCULATOR_STRETCHES_A_COPY} stretches to follow into /Lab`);
      }
      spend(LAB_STRETCH_STEPS);
      const span = postScriptFunctionSpan(program, domain, range.length / 2);
      const held = span?.slice(0, 6).map((end, i) => Math.min(Math.max(end, range[i - (i % 2)]!), range[i - (i % 2) + 1]!));
      if (!held) return true;
      if (cuts === 0) return labBoxFar(held, lab, 3);
      // A box small enough that the grid's values lie a unit of L*, a* or b* apart at most.
      const small = [0, 2, 4].every((i) => held[i + 1]! - held[i]! <= LAB_GRID - 1);
      if (small && labBoxSettled(held, lab)) return false;
      // Each half of each input's stretch, in every combination.
      for (let part = 0; part < 2 ** inputs; part++) {
        const half = domain.map((end, i) => {
          const [low, high] = [domain[i - (i % 2)]!, domain[i - (i % 2) + 1]!];
          const upper = ((part >> (i >> 1)) & 1) === 1;
          const middle = low + (high - low) / 2;
          return i % 2 === 0 ? (upper ? middle : end) : (upper ? end : middle);
        });
        if (far(half, cuts - 1)) return true;
      }
      return false;
    };
    return far(over, depth);
  };

  /**
   * A low and a high end for each result the one-input function `fn` gives
   * over `from` to `to`, as both viewers hold them to its /Range; undefined
   * when they cannot be told.
   */
  const resultBox = (fn: PDFObject | undefined, from: number, to: number): number[] | undefined => {
    const target = resolve(fn);
    if (isType4(target)) {
      const program = decodedAsPdfjs(doc, target);
      const range = directNumbers(resolve(target.dict.get(N('Range'))));
      const span = program && range ? postScriptFunctionSpan(program, [from, to], range.length / 2) : undefined;
      return span?.map((end, i) => Math.min(Math.max(end, range![i - (i % 2)]!), range![i - (i % 2) + 1]!));
    }
    const results = functionOutputs(doc, fn, from, to, 0, spendPoints);
    if (!results) return outputBounds(doc, fn);
    const box: number[] = [];
    for (const result of results) {
      result.forEach((value, j) => {
        box[2 * j] = Math.min(box[2 * j] ?? Infinity, value);
        box[2 * j + 1] = Math.max(box[2 * j + 1] ?? -Infinity, value);
      });
    }
    return box;
  };

  /**
   * The colours a shading takes from somewhere other than an operand (its
   * function's results, a mesh's /Decode, its /Background), held to what
   * an operand in the same space is held to (content-lexer.ts,
   * `colourOperandFault`). `box` is a low and a high end for each
   * component. A tint outside 0 to 1 goes through the tint transform as
   * it is in pdf.js and is brought within the transform's /Domain by
   * PDFium (-1 through a transform that squares it is white on the
   * signing page and black in Chrome); a /CalRGB component past 0 to 1 is
   * brought back by pdf.js alone; a component past 0 to 1 in a profile's
   * space (/ICCBased, which only a copy of an earlier version holds) is
   * bounded by pdf.js, which paints in the device space, and run through
   * the profile as it is by PDFium (1.5 in an sRGB profile comes out a
   * mid-gray there, -1 yellow); in a device space, with `unit`, the two
   * bound a colour at different points of their work (a mesh's vertices
   * in pdf.js, its pixels in PDFium). An operand in a profile's space both
   * bound alike, and is not held to this.
   */
  const checkColourBox = (space: Exclude<ColourSpaceShape, 'pattern'>, box: readonly number[] | undefined, what: string, unit = false) => {
    const bounds = space.tint || space.profile || unit ? Array.from({ length: space.components }, () => [0, 1]).flat() : space.bounds;
    if (!bounds) return;
    const within = box !== undefined && box.length >= bounds.length
      && bounds.every((bound, i) => (i % 2 === 0 ? box[i]! >= bound - COLOUR_BOUND_SLACK : box[i]! <= bound + COLOUR_BOUND_SLACK));
    if (!within) refuse(`${what} outside what its colour space takes, which the viewers bound differently`);
  };

  // A profile is checked once, and one written out in many streams (a
  // scan's, for each of its pages; a merged file's, for each of its
  // parts) measured once, by its bytes.
  const profiles = new Map<PDFStream, string | undefined>();
  const profilesMeasured = new Map<string, string | undefined>();
  const checkIccBased = (space: PDFArray) => {
    const profile = space.size() > 1 ? resolve(space.get(1)) : undefined;
    const n = profile instanceof PDFStream ? resolve(profile.dict.get(N('N'))) : undefined;
    const components = n instanceof PDFNumber ? n.asNumber() : NaN;
    if (!(profile instanceof PDFStream) || !DEVICE_BY_COMPONENTS[components]) {
      return refuse('An /ICCBased colour space has no profile stream with /N 1, 3 or 4');
    }
    // `get`: a null is no /Alternate to either viewer.
    const alternate = profile.dict.get(N('Alternate'));
    if (alternate !== undefined && deviceComponents(doc, alternate) !== components) {
      refuse('An /ICCBased colour space has an /Alternate other than the device space of its /N');
    }
    if (!profiles.has(profile)) {
      const data = decodedAsPdfjs(doc, profile);
      let fault: string | undefined = 'cannot be decoded as pdf.js decodes it';
      if (data) {
        // A byte a character.
        const written = `${components} ${Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1')}`;
        if (!profilesMeasured.has(written)) profilesMeasured.set(written, iccProfileFault(data, components, spend));
        fault = profilesMeasured.get(written);
      }
      profiles.set(profile, fault);
    }
    const fault = profiles.get(profile);
    if (fault !== undefined) refuse(`An /ICCBased colour space has a profile that ${fault}`);
  };

  /**
   * The function, or array of functions, `raw` of a shading whose colour
   * space has `components` components, run over `t0` to `t1`: one function
   * of a result for each component, or an array of as many functions of
   * one, each taking one number; `t0` to `t1` inside the /Domain of each;
   * and none that jumps where its input can be named (`mesh`, whose
   * vertices name it) or at an end (`stitchedEndsFault`). pdf.js paints
   * with whatever numbers it is given (black, for the components a function
   * leaves out) and evaluates an exponential function past its /Domain;
   * PDFium paints nothing unless the results are as many as the space
   * takes, and clamps the input.
   */
  const checkShadingFunctions = (
    raw: PDFObject | undefined, components: number | undefined, t0: number, t1: number, mesh: boolean, lab?: readonly number[],
    space?: Exclude<ColourSpaceShape, 'pattern'>,
  ) => {
    const functions = raw instanceof PDFArray ? raw.asArray().map(resolve) : [raw];
    // In a space that bounds its colours: every colour the function can give, over what it is run over.
    if (space && raw !== undefined && (space.tint || space.bounds || space.profile)) {
      const box = raw instanceof PDFArray
        ? functions.flatMap((fn) => resultBox(fn, t0, t1)?.slice(0, 2) ?? [NaN, NaN])
        : resultBox(raw, t0, t1);
      checkColourBox(space, box, 'A shading\'s function gives a colour');
    }
    // In a /Lab space: every colour the function can give, over what it is run over.
    if (lab && raw !== undefined) {
      const far = raw instanceof PDFArray
        ? labGridFar(functions.flatMap((fn) => outputBounds(doc, fn)?.slice(0, 2) ?? [NaN, NaN]), lab)
        : labResultsFar(raw, t0, t1, lab);
      if (far) refuse('A shading\'s function gives its /Lab space a colour the two viewers paint more than a shade apart');
    }
    const outputs = raw instanceof PDFArray ? 1 : components;
    const unfit = (): never => refuse('A shading\'s function does not take one number and give one for each component of its colour space');
    for (const fn of functions) {
      const domain = directNumbers(resolve(dictionaryOf(fn)?.get(N('Domain'))));
      if (domain && domain.length >= 2 && !(domain[0]! <= t0 && t1 <= domain[1]!)) {
        refuse(mesh ? 'A mesh shading\'s /Decode runs past its function\'s /Domain' : 'A shading\'s /Domain runs past its function\'s');
      }
      if (isType4(fn)) {
        checkCalculatorUse(fn, 1, outputs, t0, t1);
      } else if (fn !== undefined && outputs !== undefined) {
        // Results past the last component are read by neither.
        const counts = functionCounts(doc, fn);
        if (counts?.inputs !== 1 || counts.outputs < outputs) unfit();
      } else if (mesh) {
        unfit();
      }
      if (mesh) {
        // A vertex names the input, as a tint names a tint transform's.
        if (functionJumps(doc, fn)) refuse('A mesh shading runs a function that jumps between inputs a float cannot tell apart');
      } else {
        // A gradient's hard stops: only between the ends, never at one.
        const jump = stitchedEndsFault(doc, fn, t0, t1);
        if (jump) refuse(jump);
      }
    }
    if (raw instanceof PDFArray && components !== undefined && functions.length !== components) unfit();
  };

  /**
   * A mesh shading (/ShadingType 4 to 7). PDFium checks what pdf.js only
   * reads, and paints nothing of a mesh that fails: it must be a stream; a
   * /Decode of two numbers for each coordinate and for each colour value
   * (one value with a function, else one for each component of the space);
   * a /BitsPerCoordinate, /BitsPerComponent and, where vertices carry a
   * flag (types 4, 6 and 7), /BitsPerFlag it reads, where pdf.js unpacks
   * any number of bits (and never ends on a mesh with no flag bits); a
   * lattice's /VerticesPerRow of 2 or more; no function with an /Indexed
   * space; and a function as `checkShadingFunctions` holds it, run over
   * the values /Decode gives (pdf.js evaluates an exponential function at
   * a value below its /Domain, PDFium brings the value inside first).
   *
   * Two entries the viewers apply differently. A /Background: through a
   * pattern PDFium paints it over all that is filled and pdf.js only
   * inside the mesh's own bounds, and for `sh` only pdf.js paints it. And
   * a /BBox: PDFium clips the mesh to it, and pdf.js 4.10 clips a mesh to
   * nothing (its canvas reads the box from the wrong place), so a white
   * mesh under `/BBox [0 0 1 1]` covers a clause for the signer alone. The
   * mesh lies inside the rectangle its /Decode maps coordinates to, so a
   * /BBox that holds that rectangle clips nothing in either.
   */
  const checkMesh = (dict: PDFDict, shadingType: number, stream: PDFStream | undefined) => {
    if (!stream) return refuse('A mesh shading (/ShadingType 4 to 7) is not a stream');
    const space = colourSpaceShape(doc, dict.get(N('ColorSpace')));
    if (!space || space === 'pattern') return refuse('A mesh shading\'s colour space is not one viewers build alike');
    const fn = resolve(dict.get(N('Function')));
    if (fn !== undefined && space.high !== undefined) refuse('A mesh shading has an /Indexed colour space and a function, with which PDFium paints nothing');
    const values = fn !== undefined ? 1 : space.components;
    const decode = directNumbers(resolve(dict.get(N('Decode'))));
    if (!decode || decode.length !== 4 + 2 * values) {
      return refuse('A mesh shading\'s /Decode is not two numbers for each coordinate and each colour value');
    }
    const bits = (key: string, allowed: readonly number[]) => {
      const value = dict.get(N(key));
      if (!(value instanceof PDFNumber) || !allowed.includes(value.asNumber())) {
        refuse(`A mesh shading\'s /${key} is not a size both viewers read`);
      }
    };
    bits('BitsPerCoordinate', [1, 2, 4, 8, 12, 16, 24, 32]);
    bits('BitsPerComponent', [1, 2, 4, 8, 12, 16]);
    if (shadingType !== 5) bits('BitsPerFlag', [2, 4, 8]);
    const perRow = dict.get(N('VerticesPerRow'));
    if (shadingType === 5 && !(perRow instanceof PDFNumber && Number.isInteger(perRow.asNumber()) && perRow.asNumber() >= 2)) {
      refuse('A lattice mesh shading\'s /VerticesPerRow is not a direct integer of 2 or more');
    }
    // PDFium starts each vertex of a lattice on a byte and pdf.js reads them
    // end to end: with 12 bits a coordinate and 4 a value each paints a
    // mesh of which the other paints nothing.
    const vertexBits = 2 * (dict.get(N('BitsPerCoordinate')) as PDFNumber).asNumber() + values * (dict.get(N('BitsPerComponent')) as PDFNumber).asNumber();
    if (shadingType === 5 && vertexBits % 8 !== 0) refuse('A lattice mesh shading\'s vertices do not fill whole bytes, which only PDFium starts each on');
    if (dict.get(N('Background'), true) !== undefined) refuse('A mesh shading has a /Background, which viewers paint differently');
    if (dict.get(N('BBox')) !== undefined) {
      const box = directNumbers(resolve(dict.get(N('BBox'))));
      const holds = box?.length === 4
        && Math.min(box[0]!, box[2]!) <= Math.min(decode[0]!, decode[1]!) && Math.max(decode[0]!, decode[1]!) <= Math.max(box[0]!, box[2]!)
        && Math.min(box[1]!, box[3]!) <= Math.min(decode[2]!, decode[3]!) && Math.max(decode[2]!, decode[3]!) <= Math.max(box[1]!, box[3]!);
      if (!holds) refuse('A mesh shading has a /BBox that does not hold the whole mesh, which only PDFium clips to');
    }
    // pdf.js bounds a colour to 0 to 1 at each vertex and shades between
    // what is left; PDFium shades between the colours as they are and
    // bounds each pixel. A ramp from 0 to 20 is black to white across the
    // figure in pdf.js and white after its first twentieth in PDFium. So
    // no colour a vertex can have may lie outside, in any space but /Lab,
    // which has bounds of its own.
    const [low, high] = [Math.min(decode[4]!, decode[5]!), Math.max(decode[4]!, decode[5]!)];
    if (fn !== undefined) {
      checkShadingFunctions(fn, space.components, low, high, true, space.lab, space);
      if (!space.lab) {
        const box = fn instanceof PDFArray ? fn.asArray().flatMap((one) => resultBox(one, low, high)?.slice(0, 2) ?? [NaN, NaN]) : resultBox(fn, low, high);
        checkColourBox(space, box, 'A mesh shading\'s function gives a colour', true);
      }
    } else if (space.high !== undefined) {
      // Both look each vertex up in the table and shade between the
      // colours, but not the same entry for an index that is no whole
      // number: 1.5 is the second entry to PDFium and the first to pdf.js.
      // So the vertices must hold indices as they are.
      if (decode[4] !== 0 || decode[5] !== 2 ** (dict.get(N('BitsPerComponent')) as PDFNumber).asNumber() - 1) {
        refuse('A mesh shading in an /Indexed colour space has a /Decode that makes fractions of its indices');
      }
    } else if (!space.lab) {
      const ends = decode.slice(4).map((end, i, all) => (i % 2 === 0 ? Math.min(end, all[i + 1]!) : Math.max(end, all[i - 1]!)));
      checkColourBox(space, ends, 'A mesh shading\'s /Decode gives a colour', true);
    }
    // A mesh in a /Lab space with no function: its vertices name the colours, anywhere in what /Decode gives.
    else if (space.lab && labGridFar(decode.slice(4).map((end, i, ends) => (i % 2 === 0 ? Math.min(end, ends[i + 1]!) : Math.max(end, ends[i - 1]!))), space.lab)) {
      refuse('A mesh shading\'s /Decode gives its /Lab space colours the two viewers paint more than a shade apart');
    }
  };

  const checkShading = (dict: PDFDict, stream: PDFStream | undefined) => {
    const type = resolve(dict.get(N('ShadingType')));
    if (!(type instanceof PDFNumber) || !Number.isInteger(type.asNumber())) refuse('A shading\'s /ShadingType is not an integer');
    // pdf.js reads /CS ahead of /ColorSpace in a shading; PDFium reads only /ColorSpace.
    if (dict.get(N('CS'), true) !== undefined) refuse('A shading has the key /CS, which only pdf.js reads');
    const shadingType = (type as PDFNumber).asNumber();
    // A kind there is none of: pdf.js paints its placeholder, a hot pink, over all that the shading would, and PDFium nothing.
    if (shadingType < 1 || shadingType > 7) refuse('A shading\'s /ShadingType is not one of the seven there are, for which only pdf.js paints');
    if (shadingType >= 4 && shadingType <= 7) return checkMesh(dict, shadingType, stream);
    if (shadingType !== 2 && shadingType !== 3) return;
    let [t0, t1] = [0, 1];
    const rawDomain = resolve(dict.get(N('Domain')));
    if (rawDomain !== undefined) {
      const domain = directNumbers(rawDomain);
      if (!domain || domain.length !== 2 || !(domain[0]! < domain[1]!)) {
        return refuse('A shading\'s /Domain is not two direct numbers, the first below the second');
      }
      [t0, t1] = domain as [number, number];
    }
    // An axial shading's axis must have a length the canvas keeps. pdf.js
    // hands the two points to the canvas as they are written: between
    // points a float reads as one it paints nothing, and between points
    // nearer than Skia tells apart its last colour all over, where PDFium
    // paints the first colour on one side of the axis and the last on the
    // other. A white shading on an axis of no length covers a clause in
    // Chrome that the signer reads.
    if (shadingType === 2) {
      const coords = directNumbers(resolve(dict.get(N('Coords'))));
      const length = coords?.length === 4 ? Math.hypot(coords[2]! - coords[0]!, coords[3]! - coords[1]!) : NaN;
      const reach = Math.max(1, ...(coords ?? []).map(Math.abs));
      if (!(length >= MIN_SHADING_EXTENT && length >= MIN_SHADING_EXTENT_SHARE * reach)) {
        refuse('An axial shading\'s axis is shorter than the canvas pdf.js paints with tells from none');
      }
    }
    // A radial shading's two circles (see the module comment). What `sh`
    // makes of a /Background is `backgroundShownBySh`'s.
    if (shadingType === 3) {
      const coords = directNumbers(resolve(dict.get(N('Coords'))));
      const [x0, y0, r0, x1, y1, r1] = coords?.length === 6 ? coords : [0, 0, 0, 0, 0, 0];
      const [small, large] = [Math.min(r0!, r1!), Math.max(r0!, r1!)];
      // How far the smaller circle reaches past the larger: below 0, it lies inside.
      const past = Math.hypot(x1! - x0!, y1! - y0!) + small - large;
      const touching = RADIAL_TOUCHING * Math.max(1, large);
      const nested = small >= 0 && past < -touching;
      const extend = resolve(dict.get(N('Extend')));
      const cone = small >= 0 && past > touching && extend instanceof PDFArray && extend.size() === 2 && extend.get(1) === PDFBool.True;
      // Between two points, or circles next to points, pdf.js paints nothing and PDFium a line through them.
      if (!nested && !(cone && large >= MIN_SHADING_EXTENT)) refuse('A radial shading\'s circles are ones between which viewers paint differently');
      // A pattern's /Background: pdf.js leaves the page bare beside a cone, where PDFium paints the background.
      if (!nested && dict.get(N('Background'), true) !== undefined) refuse('A shading has a /Background that viewers paint differently');
    }
    // A space both build from the shading alone. pdf.js looks a name that
    // is no device space's up in the /ColorSpace resources of the content
    // that paints with the shading; PDFium loads a shading's space with no
    // resources at all, finds no such space and paints nothing. A white
    // shading in `/CS0` covers a clause on the signing page alone.
    const space = colourSpaceShape(doc, dict.get(N('ColorSpace')));
    if (!space || space === 'pattern') return refuse('An axial or radial shading\'s colour space is not one viewers build alike');
    const plain = space;
    // PDFium paints nothing for an axial or radial shading in an /Indexed
    // space, whatever index its function gives; pdf.js looks the index up.
    if (plain.high !== undefined) refuse('An axial or radial shading is in an /Indexed colour space, in which PDFium paints none');
    checkShadingFunctions(resolve(dict.get(N('Function'))), plain.components, t0, t1, false, plain.lab, plain);
    // A /Background is a colour of the shading's space: a number for each
    // component (pdf.js reads the ones a short array lacks as 0 and paints,
    // PDFium paints no background), held to what the space takes.
    const background = dict.get(N('Background'), true);
    if (background !== undefined) {
      const colour = directNumbers(resolve(background));
      if (!colour || colour.length !== plain.components) {
        return refuse('A shading\'s /Background is not a number for each component of its colour space');
      }
      checkColourBox(plain, colour.flatMap((value) => [value, value]), 'A shading\'s /Background is a colour');
      if (plain.lab && labFar(colour[0]!, colour[1]!, colour[2]!, plain.lab)) {
        refuse('A shading\'s /Background is a /Lab colour the two viewers paint more than a shade apart');
      }
    }
  };

  // What `sampledReadingsFault` found for each tint transform of several inputs.
  const readings = new Map<PDFStream, string | undefined>();

  // A /CalRGB or a /Lab space, by its dictionary (each is checked once),
  // and what measuring a /CalRGB space's numbers found.
  const parameterFaults = new Map<PDFObject, string | undefined>();
  const calRgbMeasured = new Map<string, boolean>();
  const checkParameters = (space: PDFArray, family: 'CalRGB' | 'Lab') => {
    const parameters = space.size() > 1 ? resolve(space.get(1)) : undefined;
    if (!isPlainDict(parameters)) return refuse(`A /${family} colour space has no dictionary`);
    if (!parameterFaults.has(parameters)) {
      parameterFaults.set(parameters, family === 'Lab' ? labDictionaryFault(parameters, resolve) : calRgbDictionaryFault(parameters, resolve, calRgbMeasured, spend));
    }
    const fault = parameterFaults.get(parameters);
    if (fault !== undefined) refuse(`A /${family} colour space ${fault}`);
  };

  // An /Indexed space (see the module comment). Its lookup table is a
  // string, or a stream, which is decoded once.
  const lookupSizes = new Map<PDFStream, number | undefined>();
  const checkIndexed = (space: PDFArray) => {
    const shape = colourSpaceShape(doc, space);
    const base = colourSpaceShape(doc, space.get(1));
    if (!shape || shape === 'pattern' || shape.high === undefined || !base || base === 'pattern') {
      return refuse('An /Indexed colour space is not one viewers build alike');
    }
    const lookup = resolve(space.get(3));
    let size: number | undefined;
    if (lookup instanceof PDFStream) {
      if (!lookupSizes.has(lookup)) lookupSizes.set(lookup, decodedAsPdfjs(doc, lookup)?.length);
      size = lookupSizes.get(lookup);
    } else {
      size = (lookup as PDFString | PDFHexString).asBytes().length;
    }
    if (size === undefined) refuse('An /Indexed colour space has a lookup table that cannot be decoded as pdf.js decodes it');
    if (size! < (shape.high + 1) * base.components) refuse('An /Indexed colour space has a lookup table shorter than its highest index needs');
    // Over a /Lab space: each entry is a colour, its three bytes spread over 0 to 100 and the /Range by both viewers.
    if (base.lab) {
      const table = lookup instanceof PDFStream ? decodedAsPdfjs(doc, lookup)! : (lookup as PDFString | PDFHexString).asBytes();
      const [, , aMin, aMax, bMin, bMax] = base.lab as [number, number, number, number, number, number];
      spend((shape.high + 1) * LAB_COLOUR_STEPS);
      for (let i = 0; i <= shape.high; i++) {
        const [l, a, b] = [table[3 * i]! / 255, table[3 * i + 1]! / 255, table[3 * i + 2]! / 255];
        if (labFar(100 * l, aMin + a * (aMax - aMin), bMin + b * (bMax - bMin), base.lab)) {
          refuse('An /Indexed colour space over a /Lab space holds a colour the two viewers paint more than a shade apart');
        }
      }
    }
  };

  // No transfer function, even one both viewers build. pdf.js applies one
  // only as a canvas filter (`ctx.filter`, an SVG feComponentTransfer), which
  // its node build, the one the upload check runs, does not have, nor would
  // a browser whose canvas has no `filter`: there a box under an inverting
  // /TR is black, where PDFium and Chrome's pdf.js draw it white, and no
  // warning says so. The shapes part further: PDFium ignores an array of
  // fewer than three, pdf.js applies an array of one and, given a function
  // among /Identity entries, fails to draw the page in a browser. What is
  // left sets nothing in any viewer. Canonicalization takes the functions
  // real tools write out of the copy first (`removeTransferFunctions`), so
  // this refuses the ones it leaves and a copy made before it did.
  const transferStates = new Set<PDFDict>();
  const checkTransfer = (state: PDFDict) => {
    if (transferStates.has(state)) return;
    transferStates.add(state);
    const second = state.get(N('TR2'), true);
    const first = state.get(N('TR'), true);
    if (second !== undefined) {
      if (!isNoTransfer(resolve(second))) refuse('An ExtGState has a /TR2 other than /Default or /Identity, which pdf.js ignores');
      if (first !== undefined && !isNoTransfer(resolve(first))) refuse('An ExtGState has a /TR function beside /TR2, which PDFium ignores');
      return;
    }
    if (first === undefined) return;
    const value = resolve(first);
    if (isNoTransfer(value)) return;
    const entries = value instanceof PDFArray ? value.asArray().map(resolve) : undefined;
    const identities = entries !== undefined && (entries.length === 1 || entries.length === 4) && entries.every((entry) => entry === N('Identity'));
    if (!identities) refuse('An ExtGState has a transfer function (/TR) other than /Identity or /Default, which viewers apply differently');
  };

  const checkImage = (dict: PDFDict) => {
    const space = resolve(dict.get(N('ColorSpace')));
    const family = space instanceof PDFArray && space.size() > 0 ? nameOf(resolve(space.get(0))) : undefined;
    if (dict.get(N('Decode'), true) === undefined) return;
    // A decoded sample outside 0 to 1, in a space that computes with it.
    // pdf.js brings it back within 0 to 1 first; PDFium hands the decoded
    // value to the space, where a tint transform bounds it only by its
    // /Domain: under /Decode [0 2] and /Domain [0 2] every sample above
    // half is one tint to pdf.js and its own to PDFium. In a device space
    // both clip the result alike; /Indexed and /Lab have rules of their own.
    if (space instanceof PDFArray && family !== undefined && family !== 'Indexed' && family !== 'Lab' && !DEVICE_COMPONENTS.has(family)) {
      const decode = directNumbers(resolve(dict.get(N('Decode'))));
      if (!decode || decode.some((value) => !(value >= 0 && value <= 1))) {
        refuse(`A /${family} image has a /Decode outside 0 to 1, which viewers bound differently`);
      }
    }
    if (family === 'Lab') {
      const decode = directNumbers(resolve(dict.get(N('Decode'))));
      const parameters = dictionaryOf(resolve((space as PDFArray).get(1)));
      const range = parameters?.get(N('Range')) === undefined ? [-100, 100, -100, 100] : directNumbers(resolve(parameters.get(N('Range'))));
      const standard = range?.length === 4 ? [0, 100, ...range] : undefined;
      if (!decode || !standard || decode.length !== 6 || decode.some((value, i) => value !== standard[i])) {
        refuse('A /Lab image has a /Decode other than its default');
      }
    }
  };

  // Type 4 functions, and whether each is used anywhere but as the
  // /Function of a function-based shading.
  const evaluated = new Set<PDFStream>();
  const placeholderOnly = new Set<PDFStream>();
  const noteUse = (value: PDFObject, shadingOne: boolean) => {
    const target = value instanceof PDFRef ? doc.context.lookup(value) : undefined;
    if (isType4(target)) (shadingOne ? placeholderOnly : evaluated).add(target);
  };
  const calculatorStreams: PDFStream[] = [];

  for (const { dict, array, stream } of everyContainer(doc)) {
    if (array) {
      for (const value of array.asArray()) noteUse(value, false);
      const family = array.size() > 0 ? nameOf(resolve(array.get(0))) : undefined;
      if (family === 'CalGray') refuse('A /CalGray colour space, which viewers convert differently');
      if (family === 'CalRGB' || family === 'Lab') checkParameters(array, family);
      if (family === 'ICCBased') checkIccBased(array);
      if (family === 'Indexed') checkIndexed(array);
      if (family === 'Separation' && array.size() > 1 && resolve(array.get(1)) === N('None')) {
        refuse('A /Separation colour space for the colorant /None, which only pdf.js paints');
      }
      if ((family === 'Separation' || family === 'DeviceN') && array.size() >= 4) {
        const shape = colourSpaceShape(doc, array);
        const alternate = colourSpaceShape(doc, array.get(2));
        const outputs = alternate && alternate !== 'pattern' ? alternate.components : undefined;
        const inks = resolve(array.get(1));
        const inputs = shape && shape !== 'pattern' ? shape.components : inks instanceof PDFArray ? inks.size() : 1;
        const transform = resolve(array.get(3));
        if (isType4(transform)) {
          checkCalculatorUse(transform, inputs, outputs, 0, 1);
        } else {
          // A number in for each colorant and one out for each component of
          // the alternate: with other counts pdf.js paints all the same
          // (missing results are 0) and PDFium sets no colour. Results past
          // the last component are read by neither.
          const counts = functionCounts(doc, transform);
          if (counts?.inputs !== inputs || outputs === undefined || counts.outputs < outputs) {
            refuse('A tint transform does not take a number for each colorant and give one for each component of its alternate space');
          }
          // Content names the tint: one a float's rounding from a jump is
          // one colour to pdf.js's double and another to PDFium's float.
          if (functionJumps(doc, transform)) refuse('A tint transform jumps between tints a float cannot tell apart');
          // The one use in which both viewers evaluate a function of several
          // inputs: a sampled one must then read alike in both between its samples.
          if (inputs > 1 && transform instanceof PDFStream) {
            if (!readings.has(transform)) readings.set(transform, sampledReadingsFault(doc, transform, spendComparisons));
            const fault = readings.get(transform);
            if (fault !== undefined) refuse(fault);
          }
        }
        if (!shape) refuse(`A /${family} colour space is not one viewers build alike`);
        // Over a /Lab space: every colour the tint transform can give it. A
        // sampled transform of several inks is not followed tint by tint,
        // and is held to the whole box of its results.
        if (alternate && alternate !== 'pattern' && alternate.lab) {
          const far = isType4(transform) ? labCalculatorFar(transform, Array.from({ length: inputs }, () => [0, 1]).flat(), alternate.lab)
            : inputs === 1 ? labResultsFar(transform, 0, 1, alternate.lab) : labGridFar(outputBounds(doc, transform), alternate.lab);
          if (far) refuse('A tint transform gives its /Lab alternate space a colour the two viewers paint more than a shade apart');
        }
      }
      continue;
    }
    if (!dict) continue;
    if (stream && isType4(stream)) calculatorStreams.push(stream);
    const shadingType = resolve(dict.get(N('ShadingType')));
    const functionBased = shadingType instanceof PDFNumber && shadingType.asNumber() === 1;
    for (const [key, value] of dict.entries()) noteUse(value, functionBased && key === N('Function'));
    if (dict.get(N('ShadingType')) !== undefined) checkShading(dict, stream);
    // A shading with no /ShadingType, or a null for one, is none of the
    // above: pdf.js paints its placeholder, a hot pink, over all it would
    // cover, and PDFium nothing. A shading is what a shading pattern's
    // /Shading holds, and each entry of a /Shading resource dictionary.
    const held = resolve(dict.get(N('Shading')));
    const patternType = resolve(dict.get(N('PatternType')));
    const shadings = patternType instanceof PDFNumber && patternType.asNumber() === 2 ? [held]
      : isPlainDict(held) && held.get(N('ShadingType')) === undefined ? held.values().map(resolve) : [];
    for (const shading of shadings) {
      if (dictionaryOf(shading)?.get(N('ShadingType')) === undefined) refuse('A shading has no /ShadingType, for which only pdf.js paints');
    }
    if (stream && resolve(dict.get(N('Subtype'))) === N('Image')) checkImage(dict);
    const states = resolve(dict.get(N('ExtGState')));
    if (isPlainDict(states)) {
      for (const value of states.values()) {
        const state = resolve(value);
        if (isPlainDict(state)) checkTransfer(state);
      }
    }
    // An ExtGState listed nowhere is held to the same rule. A soft mask
    // dictionary's own /TR (it has a /G) is resource-check.ts's.
    if (!stream && dict.get(N('G')) === undefined && (dict.get(N('TR'), true) !== undefined || dict.get(N('TR2'), true) !== undefined)) {
      checkTransfer(dict);
    }
    const spaces = resolve(dict.get(N('ColorSpace')));
    if (isPlainDict(spaces)) {
      for (const [name, components] of DEFAULT_SPACES) {
        const value = spaces.get(N(name), true);
        if (value === undefined) continue;
        const shape = colourSpaceShape(doc, value);
        const space = resolve(value);
        const family = space instanceof PDFArray && space.size() > 0 ? nameOf(resolve(space.get(0))) : nameOf(space);
        const alike = shape && shape !== 'pattern' && shape.components === components &&
          (family === 'ICCBased' || DEVICE_COMPONENTS.has(family ?? ''));
        if (!alike) refuse(`A /${name} colour space is neither the device space nor a profile of ${components} components`);
      }
    }
  }
  // A Type 4 function pdf.js evaluates: any that is used other than as a
  // function-based shading's /Function, or that nothing names.
  for (const fn of calculatorStreams) {
    if (evaluated.has(fn) || !placeholderOnly.has(fn)) calculator(fn);
  }
}

/**
 * Take out of `doc` every ExtGState transfer function (/TR) that is one
 * function, or an array of one or four entries each /Identity or a function,
 * of the kinds pdf.js builds (`checkTransferFunction`): what a real tool
 * writes (Ghostscript, for PostScript that calls `settransfer` or
 * `setcolortransfer`, writes sampled functions so). The viewers apply such a
 * function differently or not at all (see `checkTransfer`), and the node
 * build of pdf.js that checks the copy never does, so the copy is drawn
 * without it everywhere, as that check sees it. The cost is the one the
 * /ICCBased rewrite has: such a file is sealed in the colours its content
 * names, not the ones its transfer function turned them into.
 *
 * Only the dictionaries a `gs` can name are changed, the entries of an
 * /ExtGState resource dictionary, and only a /TR with no /TR2 beside it.
 * Anything else (a /TR pdf.js cannot build, an array of another length, a
 * /TR2 function) is left as it is, for `assertColourResourcesDrawAlike` to
 * refuse in the copy if the pages still reach it. Run on the pages
 * canonicalization has drawn, before they are copied into the file that is
 * written: the functions are then unreachable and are not copied. Decodes
 * calculator functions: run under a decode budget.
 */
export function removeTransferFunctions(doc: PDFDocument): void {
  const { resolve, checkTransferFunction } = functionReaders(doc);
  const seen = new Set<PDFDict>();
  for (const { dict } of everyContainer(doc)) {
    const states = resolve(dict?.get(N('ExtGState')));
    if (!isPlainDict(states)) continue;
    for (const listed of states.values()) {
      const state = resolve(listed);
      if (!isPlainDict(state) || seen.has(state)) continue;
      seen.add(state);
      const first = state.get(N('TR'), true);
      if (first === undefined || state.get(N('TR2'), true) !== undefined) continue;
      const value = resolve(first);
      if (isNoTransfer(value)) continue;
      const entries = value instanceof PDFArray ? value.asArray().map(resolve) : [value];
      const functions = entries.filter((entry) => entry !== N('Identity'));
      if ((entries.length !== 1 && entries.length !== 4) || functions.length === 0) continue;
      try {
        for (const fn of functions) checkTransferFunction(fn, 0);
      } catch (err) {
        if (err instanceof ResourceDrawError) continue;
        throw err;
      }
      state.delete(N('TR'));
    }
  }
}

/**
 * Replace every `[/ICCBased profile]` array of `doc` with the colour space
 * pdf.js 4.10 reads it as (`ColorSpace._parse`): its /Alternate when that
 * builds a space of /N components (the alternate's own elements, with any
 * /ICCBased space inside it replaced in turn), else the one-element device
 * space of /N, which every viewer reads as the device space. The array
 * object is changed in place, so every use of it (a resource, an image's
 * /ColorSpace, the base of an /Indexed or the alternate of a /Separation, a
 * /DefaultRGB) follows. Run on the pages canonicalization has drawn, before
 * they are copied into the file that is written: the profiles are then
 * unreachable and are not copied.
 *
 * Throws `ResourceDrawError` (the upload is refused) for an /ICCBased space
 * with no profile stream, an /N other than 1, 3 or 4, or an /Alternate
 * pdf.js could read against the resources of whatever content is running
 * (a name, other than a device space's, that some /ColorSpace dictionary
 * of the file holds a space under) or cannot build. A name none holds is
 * no alternate to pdf.js anywhere: it reads the device space of /N.
 */
export function rewriteIccBasedColourSpaces(doc: PDFDocument): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const refuse = (message: string): never => {
    throw new ResourceDrawError(message);
  };
  const isIccBased = (value: unknown): value is PDFArray =>
    value instanceof PDFArray && value.size() > 0 && nameOf(resolve(value.get(0))) === 'ICCBased';
  // The names under which any /ColorSpace dictionary of the file holds a
  // space: what pdf.js could read a name as, against some content's resources.
  let named: Set<string> | undefined;
  const resourceNames = (): Set<string> => {
    if (named) return named;
    named = new Set();
    for (const { dict } of everyContainer(doc)) {
      const spaces = dictionaryOf(resolve(dict?.get(N('ColorSpace'))));
      for (const key of spaces ? spaces.keys() : []) named.add(key.decodeText());
    }
    return named;
  };
  const replacements = new Map<PDFArray, PDFObject[]>();
  const building = new Set<PDFArray>();
  const replacement = (space: PDFArray): PDFObject[] => {
    const known = replacements.get(space);
    if (known) return known;
    if (building.has(space)) return refuse('An /ICCBased colour space is its own /Alternate');
    building.add(space);
    const profile = space.size() > 1 ? resolve(space.get(1)) : undefined;
    const n = profile instanceof PDFStream ? resolve(profile.dict.get(N('N'))) : undefined;
    const components = n instanceof PDFNumber ? n.asNumber() : NaN;
    if (!(profile instanceof PDFStream) || !DEVICE_BY_COMPONENTS[components]) {
      return refuse('An /ICCBased colour space has no profile stream with /N 1, 3 or 4');
    }
    const device: PDFObject[] = [N(DEVICE_BY_COMPONENTS[components]!)];
    let elements = device;
    const alternate = resolve(profile.dict.get(N('Alternate')));
    const family = alternate instanceof PDFArray && alternate.size() > 0 ? nameOf(resolve(alternate.get(0))) : nameOf(alternate);
    if (alternate === undefined || ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'G', 'RGB', 'CMYK', 'Pattern'].includes(family ?? '')) {
      // None, or one pdf.js either reads as the device space of /N or
      // ignores for having another count (a /Pattern space has none).
    } else if (alternate instanceof PDFName && family !== 'DeviceRGBA' && !resourceNames().has(family!)) {
      // A name no /ColorSpace resources of the file give a space: pdf.js
      // finds none for it whatever content is running, and falls back to
      // the device space of /N (MuPDF writes /Alternate /Lab so).
    } else if (isIccBased(alternate)) {
      const inner = replacement(alternate);
      const shape = colourSpaceShape(doc, doc.context.obj(inner));
      if (shape && shape !== 'pattern' && shape.components === components) elements = inner;
    } else {
      const shape = alternate instanceof PDFArray ? colourSpaceShape(doc, alternate) : undefined;
      if (!shape || shape === 'pattern') return refuse('An /ICCBased colour space has an /Alternate viewers build differently');
      if (shape.components === components) elements = (alternate as PDFArray).asArray().slice();
    }
    building.delete(space);
    replacements.set(space, elements);
    return elements;
  };
  for (const { array } of everyContainer(doc)) if (isIccBased(array)) replacement(array);
  // Every replacement is worked out before any array changes, so that an
  // /Alternate is read as it was written.
  for (const [space, elements] of replacements) {
    while (space.size() > 0) space.remove(space.size() - 1);
    for (const element of elements) space.push(element);
  }
}
