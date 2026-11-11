/**
 * A small reader of ICC profiles, for one question: can this profile make
 * PDFium (which converts an /ICCBased colour through its profile) show or
 * hide something that pdf.js 4.10 (which ignores the profile and reads the
 * components as a device colour) does not?
 *
 * A new canonical copy holds no /ICCBased space at all: canonicalization
 * rewrites each to the device space pdf.js uses (colour-check.ts). Copies
 * stored before that rewrite keep their profiles, and rewriting them at the
 * seal would change the bytes their stored hash names. So such a copy seals
 * only when what PDFium makes of each profile stays close to what pdf.js
 * shows, colour by colour. That is worked out, not bounded by the profile's
 * parameters: PDFium hands lcms 8-bit components, so a tone curve is 256
 * values, each of which is computed here as lcms computes it and set
 * against the device value pdf.js shows.
 *
 *   - The profile is read as lcms reads it. lcms keeps only the bytes the
 *     header's own size field covers and drops a tag that reaches past
 *     them, so a tag listed first can be one lcms never sees; and it
 *     refuses a tag named twice. Either refuses the profile here.
 *   - A gray (/N 1) profile is a single tone curve (`kTRC`), an RGB (/N 3)
 *     profile three tone curves and a matrix (`rTRC gTRC bTRC`, `rXYZ gXYZ
 *     bXYZ`) to the XYZ connection space. A profile with a lookup-table
 *     tag (`A2B0` to `A2B2`, `D2B0` to `D2B3`), which lcms prefers and
 *     which can map any colour to any other, is refused.
 *   - Each tone curve, followed by the sRGB encoding PDFium ends with, is
 *     within a band of the device value (`toneBand`: 3 steps of 255 at
 *     black and white, where a signer tells paper from ink, up to 31 in
 *     the mid tones, where the gammas of real profiles part from sRGB's),
 *     never falls, rises by no more than TONE_MAX_STEP in one step (so
 *     two colours a signer sees as one stay within a few steps: the bound
 *     is per step and the band holds what steps add up to), and above the
 *     darkest tones rises by at least TONE_MIN_RISE over TONE_SPAN steps
 *     (so two colours a signer tells apart are not made one). Gammas 1.8
 *     to 2.6, the sRGB and L* curves pass; a reversed curve, a threshold,
 *     a curve that climbs steeply near white and a linear one fail.
 *   - The matrix keeps every colour of the profile inside sRGB
 *     (MATRIX_REACH): lcms cuts a component that falls outside off at 0
 *     or 1, and the colours it cuts to one place are one colour in PDFium
 *     and several in pdf.js. And it sends each primary mostly to itself
 *     and white to white: in linear sRGB a diagonal of at least
 *     MATRIX_DIAGONAL_MIN, the rest at most MATRIX_OFF_DIAGONAL_MAX, each
 *     row summing to 1 less at most WHITE_TOLERANCE. A diagonal that
 *     outweighs every other term of its row and column cannot bring two
 *     primaries to one colour. The profiles of sRGB's primaries pass (sRGB
 *     itself, Rec. 709); Adobe RGB, Display P3, ProPhoto, Wide Gamut RGB
 *     and Rec. 2020 do not, nor do exchanged, collapsed or pushed primaries.
 *   - A CMYK (/N 4) profile is refused. It is always lookup tables, and
 *     what lcms makes of one depends on more of them than the table a
 *     colour is read through: the black point it compensates for comes
 *     from a round trip through `B2A0` and `A2B1`, and any tone below that
 *     black becomes black. Two rounds of sampling such tables were got
 *     round (a grid node off the sampled lines, a floating-point `D2B0` tag
 *     lcms prefers). The file can be uploaded again: a new copy holds
 *     /DeviceCMYK.
 *
 * What passes can still shift tones (a gamma of 1.8 against sRGB's), as it
 * did before this check. Anything this reader cannot parse is refused: it
 * runs only on copies made before the rewrite, never on an upload.
 *
 * Worker-side and pure: no imports at all.
 */

/** The most a tone curve's result may rise over one 8-bit step of its input, in 8-bit steps. A gamma of 1.8 rises 1.8 at its steepest. */
const TONE_MAX_STEP = 3;
/** Above TONE_TOE, the result rises at least TONE_MIN_RISE over TONE_SPAN steps of input. A gamma of 1.8 rises 6 near white. */
const TONE_SPAN = 8;
const TONE_MIN_RISE = 3;
const TONE_TOE = 40;
/**
 * How far, in 8-bit steps, a tone curve's result may be from the device
 * value `i` that pdf.js shows. The gammas of real profiles agree with
 * sRGB at black and white and part from it between: 1.8 is 19 steps
 * lighter at mid gray, 2.6 is 18 darker in the shadows.
 */
const toneBand = (i: number): number => {
  const x = i / 255;
  return 3 + 28 * Math.min(1, x / 0.08, (1 - x) / 0.25);
};

/** In linear sRGB, the least of itself each primary keeps, and the most it may give another. */
const MATRIX_DIAGONAL_MIN = 0.6;
const MATRIX_OFF_DIAGONAL_MAX = 0.3;
/** How far below 1 a matrix profile may take each linear sRGB component of white: 10 steps of 255. */
const WHITE_TOLERANCE = 0.08;
/**
 * How far past sRGB a matrix profile's colours may reach, in linear sRGB:
 * the most any component may fall below 0 or rise above 1 over all the
 * colours of the profile's cube. lcms cuts such a component off at 0 or 1,
 * and every colour it cuts to the same place is one colour in PDFium, where
 * pdf.js, which shows the device values, keeps them apart: under Adobe RGB,
 * whose green lies 0.40 past sRGB's red, (140, 255, 0) on (0, 255, 0) is a
 * square the signer sees and Chrome does not. The profiles of sRGB's own
 * primaries reach 0.0006 at most (the sRGB profiles of HP, Skia, lcms and
 * Ghostscript, Rec. 709), which is what rounding their primaries to the
 * profile's fixed-point numbers leaves, and under which the colours cut
 * together are within 0.2% of each other in light. Every wider space is
 * past it: SMPTE-C 0.005, Apple RGB 0.08, Display P3 0.22, Adobe RGB 0.40,
 * ProPhoto 1.03.
 */
const MATRIX_REACH = 0.002;

const LOOKUP_TABLE_TAGS = ['A2B0', 'A2B1', 'A2B2', 'D2B0', 'D2B1', 'D2B2', 'D2B3'];
const SPACE_BY_COMPONENTS: Record<number, string> = { 1: 'GRAY', 3: 'RGB ', 4: 'CMYK' };

/** The sRGB primaries as an ICC profile holds them (adapted to D50), as columns. */
const SRGB_D50 = [
  [0.4360747, 0.3850649, 0.1430804],
  [0.2225045, 0.7168786, 0.0606169],
  [0.0139322, 0.0971045, 0.7141733],
];

function inverse3(m: number[][]): number[][] {
  const [a, b, c] = m[0]!;
  const [d, e, f] = m[1]!;
  const [g, h, i] = m[2]!;
  const det = a! * (e! * i! - f! * h!) - b! * (d! * i! - f! * g!) + c! * (d! * h! - e! * g!);
  return [
    [(e! * i! - f! * h!) / det, (c! * h! - b! * i!) / det, (b! * f! - c! * e!) / det],
    [(f! * g! - d! * i!) / det, (a! * i! - c! * g!) / det, (c! * d! - a! * f!) / det],
    [(d! * h! - e! * g!) / det, (b! * g! - a! * h!) / det, (a! * e! - b! * d!) / det],
  ];
}
const XYZ_D50_TO_LINEAR_SRGB = inverse3(SRGB_D50);

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** Linear light to an sRGB component. */
const srgbEncode = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
/** CIE lightness (0 to 100) to relative luminance. */
const luminance = (l: number) => (l > 8 ? ((l + 16) / 116) ** 3 : l / 903.3);

class Reader {
  private readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get length() {
    return this.bytes.length;
  }
  u8 = (at: number) => this.view.getUint8(at);
  u16 = (at: number) => this.view.getUint16(at);
  u32 = (at: number) => this.view.getUint32(at);
  fixed = (at: number) => this.view.getInt32(at) / 65536;
  text = (at: number) => String.fromCharCode(this.u8(at), this.u8(at + 1), this.u8(at + 2), this.u8(at + 3));
}

interface Tag {
  offset: number;
  size: number;
}

/** A tone curve as lcms evaluates it, from 0..1 to 0..1; undefined when the tag is not one. */
function toneCurve(r: Reader, tag: Tag | undefined): ((x: number) => number) | undefined {
  if (!tag || tag.size < 12) return undefined;
  const at = tag.offset;
  const type = r.text(at);
  if (type === 'curv') {
    const count = r.u32(at + 8);
    if (count === 0) return (x) => x;
    if (count > 65536 || 12 + 2 * count > tag.size) return undefined;
    if (count === 1) {
      const gamma = r.u16(at + 12) / 256;
      return gamma > 0 ? (x) => x ** gamma : undefined;
    }
    const table = Array.from({ length: count }, (_, i) => r.u16(at + 12 + 2 * i) / 65535);
    return (x) => {
      const position = clamp01(x) * (count - 1);
      const i = Math.min(Math.floor(position), count - 2);
      return table[i]! + (table[i + 1]! - table[i]!) * (position - i);
    };
  }
  if (type === 'para') {
    const kind = r.u16(at + 8);
    const counts = [1, 3, 4, 5, 7];
    const n = counts[kind];
    if (n === undefined || 12 + 4 * n > tag.size) return undefined;
    const [g, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = Array.from({ length: n }, (_, i) => r.fixed(at + 12 + 4 * i));
    if (!(g! > 0)) return undefined;
    const power = (x: number) => {
      const base = a * x + b;
      return base > 0 ? base ** g! : 0;
    };
    switch (kind) {
      case 0: return (x) => (x > 0 ? x ** g! : 0);
      case 1: return (x) => (a * x + b >= 0 ? power(x) : 0);
      case 2: return (x) => (a * x + b >= 0 ? power(x) + c : c);
      case 3: return (x) => (x >= d ? power(x) : c * x);
      default: return (x) => (x >= d ? power(x) + e : c * x + f);
    }
  }
  return undefined;
}

/**
 * Why a tone curve, read to an sRGB component through `toLinear` (the
 * curve's own result to linear light), could show or hide something, or
 * undefined. PDFium gives lcms each component as 8 bits, so these 256
 * values are every value the curve takes.
 */
function toneFault(curve: (x: number) => number, toLinear: (v: number) => number): string | undefined {
  const steps = Array.from({ length: 256 }, (_, i) => 255 * srgbEncode(clamp01(toLinear(clamp01(curve(i / 255))))));
  if (steps.some((v) => !Number.isFinite(v))) return 'has a tone curve that cannot be evaluated';
  for (let i = 0; i < 256; i++) {
    if (Math.abs(steps[i]! - i) > toneBand(i)) {
      return i === 0 || i === 255 || steps[0]! > steps[255]!
        ? 'has a tone curve that does not run from dark to light' : 'has a tone curve far from the tones pdf.js shows';
    }
    if (i === 0) continue;
    if (steps[i]! < steps[i - 1]! - 1e-6) return 'has a tone curve that falls';
    if (steps[i]! - steps[i - 1]! > TONE_MAX_STEP) return 'has a tone curve that jumps';
    if (i >= TONE_TOE && steps[i]! - steps[i - TONE_SPAN]! < TONE_MIN_RISE) return 'has a tone curve that goes flat';
  }
  return undefined;
}

/** An `XYZ ` tag's three numbers, or undefined. */
function xyz(r: Reader, tag: Tag | undefined): number[] | undefined {
  if (!tag || tag.size < 20 || r.text(tag.offset) !== 'XYZ ') return undefined;
  return [r.fixed(tag.offset + 8), r.fixed(tag.offset + 12), r.fixed(tag.offset + 16)];
}

/**
 * Why the ICC profile `bytes`, used for an /ICCBased space of `components`
 * components, could make PDFium show or hide what pdf.js does not (see the
 * module comment), or undefined when it can only shift colours.
 */
export function iccProfileFault(bytes: Uint8Array, components: number): string | undefined {
  const malformed = 'cannot be read';
  if (bytes.length < 132) return malformed;
  // lcms reads no further than the size the header declares.
  const declared = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (declared < 132) return malformed;
  const r = new Reader(declared < bytes.length ? bytes.subarray(0, declared) : bytes);
  if (r.text(36) !== 'acsp') return malformed;
  if (r.text(16) !== SPACE_BY_COMPONENTS[components]) return 'is for another colour space than its /N';
  const deviceClass = r.text(12);
  if (!['scnr', 'mntr', 'prtr', 'spac'].includes(deviceClass)) return 'is not a device profile';
  const pcs = r.text(20);
  if (pcs !== 'XYZ ' && pcs !== 'Lab ') return malformed;
  const count = r.u32(128);
  if (count > 1024 || 132 + 12 * count > r.length) return malformed;
  const tags = new Map<string, Tag>();
  for (let i = 0; i < count; i++) {
    const entry = 132 + 12 * i;
    const [name, offset, size] = [r.text(entry), r.u32(entry + 4), r.u32(entry + 8)];
    // lcms drops a tag that reaches past the declared size and reads the
    // profile without it, and refuses a profile that names a tag twice.
    if (offset + size > r.length) return 'holds a tag outside the size it declares';
    if (tags.has(name)) return 'names a tag twice';
    tags.set(name, { offset, size });
  }
  if (components === 4) return 'is a CMYK profile, whose tables this check does not follow';
  if (LOOKUP_TABLE_TAGS.some((name) => tags.has(name))) return 'converts through a lookup table';
  if (components === 1) {
    const curve = toneCurve(r, tags.get('kTRC'));
    if (!curve) return 'has no gray tone curve';
    // To an XYZ connection space the curve gives luminance; to Lab, lightness.
    return toneFault(curve, pcs === 'Lab ' ? (v) => luminance(100 * v) : (v) => v);
  }
  if (pcs !== 'XYZ ') return 'is not a matrix profile';
  const columns = ['rXYZ', 'gXYZ', 'bXYZ'].map((name) => xyz(r, tags.get(name)));
  const curves = ['rTRC', 'gTRC', 'bTRC'].map((name) => toneCurve(r, tags.get(name)));
  if (columns.some((c) => !c) || curves.some((c) => !c)) return 'is not a matrix profile';
  for (const curve of curves) {
    const fault = toneFault(curve!, (v) => v);
    if (fault) return fault;
  }
  // The profile's primaries in linear sRGB: row i, column j is how much of
  // sRGB component i the profile's primary j gives. Over the profile's cube
  // that component runs from the sum of the row's negative terms to the sum
  // of its positive ones.
  const rows: number[][] = [];
  for (let i = 0; i < 3; i++) {
    rows.push([0, 1, 2].map((j) => XYZ_D50_TO_LINEAR_SRGB[i]!.reduce((acc, m, k) => acc + m * columns[j]![k]!, 0)));
    if (rows[i]!.some((value) => !Number.isFinite(value))) return malformed;
    const lowest = rows[i]!.reduce((acc, value) => acc + Math.min(value, 0), 0);
    const highest = rows[i]!.reduce((acc, value) => acc + Math.max(value, 0), 0);
    if (lowest < -MATRIX_REACH || highest > 1 + MATRIX_REACH) return 'has primaries past sRGB\'s, where PDFium brings colours pdf.js shows apart to one';
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const value = rows[i]![j]!;
      if (i === j ? value < MATRIX_DIAGONAL_MIN : value > MATRIX_OFF_DIAGONAL_MAX) return 'has primaries far from red, green and blue';
    }
    if (!(rows[i]!.reduce((acc, value) => acc + value, 0) >= 1 - WHITE_TOLERANCE)) return 'does not keep white white';
  }
  return undefined;
}
