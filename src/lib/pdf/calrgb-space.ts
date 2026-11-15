/**
 * What pdf.js (the signer's view) and PDFium (Chrome, Edge) make of a
 * /CalRGB colour space, for one question: can its parameters make one of
 * them show or hide something the other does not?
 *
 * A /CalRGB space is three gammas and a matrix to CIE XYZ, with the white
 * the XYZ values are relative to: a matrix profile written as numbers. It
 * is read three ways:
 *
 *   - pdf.js raises each component to its gamma, applies the matrix, adapts
 *     the white point to D65 (dividing its Bradford cone responses by the
 *     white point's X, Y and Z) and converts to sRGB;
 *   - PDFium does the same for a colour that content sets, but takes sRGB's
 *     primaries scaled to the white point for its conversion, with no
 *     adaptation;
 *   - PDFium draws an image in the space as if it were /DeviceRGB, its
 *     samples as they are written.
 *
 * So an image whose space has no /Gamma is mid gray in one and light gray
 * in the other, one whose /Matrix exchanges two primaries is green in one
 * and red in the other, and under a matrix of zeros a picture PDFium shows
 * is black on the signing page. A space passes only when both conversions
 * stay close to the components as written, by the measure a stored copy's
 * ICC profile is held to (icc-profile.ts, `matrixShaperFault`): tones
 * within a band of the device values, primaries that are sRGB's, and
 * nothing cut at the edge of sRGB that a signer could tell apart. What real
 * producers write passes: sRGB as /CalRGB, a gamma of 2.2 and sRGB's
 * primaries under a D65 white (Ghostscript, Distiller, pdfTeX for a PNG
 * with its chromaticities). A space of other primaries or of a linear
 * gamma does not, and neither does one with no /Gamma or no /Matrix, whose
 * defaults are far from any device colour.
 *
 * Worker-side and pure: icc-profile.ts only.
 */

import { inverse3, matrixShaperFault, type SpendSteps } from './icc-profile';

/** pdf.js's constants (`CalRGBCS`): its Bradford matrix and that matrix's inverse, XYZ to linear sRGB, and the D65 it adapts to. */
const BRADFORD = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
const BRADFORD_INVERSE = [[0.9869929, -0.1470543, 0.1599627], [0.4323053, 0.5183603, 0.0492912], [-0.0085287, 0.0400428, 0.9684867]];
const XYZ_TO_LINEAR_SRGB = [[3.2404542, -1.5371385, -0.4985314], [-0.969266, 1.8760108, 0.041556], [0.0556434, -0.2040259, 1.0572252]];
const PDFJS_D65 = [0.95047, 1, 1.08883];
/** PDFium's (`XYZ_to_sRGB_WhitePoint`): the chromaticities of sRGB's primaries, a column each. */
const SRGB_CHROMATICITIES = [[0.64, 0.3, 0.15], [0.33, 0.6, 0.06], [0.03, 0.1, 0.79]];

const product = (a: number[][], b: number[][]): number[][] =>
  a.map((row) => [0, 1, 2].map((j) => row[0]! * b[0]![j]! + row[1]! * b[1]![j]! + row[2]! * b[2]![j]!));
const diagonal = (d: number[]): number[][] => [[d[0]!, 0, 0], [0, d[1]!, 0], [0, 0, d[2]!]];

/**
 * Why the /CalRGB space of the white point, gammas and matrix given (the
 * matrix as the dictionary holds it, a column after another) is one a
 * viewer draws far from its components as written, or undefined when all
 * three readings stay close (see the module comment). `spend` is told
 * what the two measurements take (icc-profile.ts, SHAPER_WALK_STEPS).
 */
export function calRgbFault(
  whitePoint: readonly number[], gamma: readonly number[], matrix: readonly number[], spend?: SpendSteps,
): string | undefined {
  const toXyz = [0, 1, 2].map((i) => [0, 1, 2].map((j) => matrix[3 * j + i]!));
  const curves = gamma.map((power) => (x: number) => x ** power);
  const adapted = product(BRADFORD_INVERSE, product(diagonal(PDFJS_D65.map((value, i) => value / whitePoint[i]!)), BRADFORD));
  const pdfjs = product(XYZ_TO_LINEAR_SRGB, product(adapted, toXyz));
  const scale = inverse3(SRGB_CHROMATICITIES).map((row) => row[0]! * whitePoint[0]! + row[1]! * whitePoint[1]! + row[2]! * whitePoint[2]!);
  const pdfium = product(inverse3(product(SRGB_CHROMATICITIES, diagonal(scale))), toXyz);
  return matrixShaperFault(curves, pdfjs, spend) ?? matrixShaperFault(curves, pdfium, spend);
}
