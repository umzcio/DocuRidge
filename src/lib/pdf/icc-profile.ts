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
 *   - The matrix keeps the profile's colours inside sRGB, or so nearly
 *     that what falls outside cannot be told. lcms cuts a component that
 *     falls outside off at 0 or 1, and the colours it cuts to one place
 *     are one colour in PDFium and several in pdf.js: under Adobe RGB,
 *     whose green lies 0.40 past sRGB's, (140, 255, 0) on (0, 255, 0) is a
 *     square the signer sees and Chrome does not. How far apart such
 *     colours are to the signer is worked out (`cutApart`): no colour may
 *     be cut to one that stands further than CUT_LIMIT from it on the
 *     signing page, in CIEDE2000. And the matrix sends each primary mostly
 *     to itself and white to white: in linear sRGB a diagonal of at least
 *     MATRIX_DIAGONAL_MIN, the rest at most MATRIX_OFF_DIAGONAL_MAX, each
 *     row summing to 1 less at most WHITE_TOLERANCE. A diagonal that
 *     outweighs every other term of its row and column cannot bring two
 *     primaries to one colour. The profiles of sRGB's primaries pass (sRGB
 *     itself, Rec. 709), and so do the ones whose primaries lie just
 *     outside them, where what is cut is less than an eye tells apart
 *     (Apple's Generic RGB, the Color LCD of an sRGB-sized panel); Adobe
 *     RGB, Display P3, ProPhoto, Wide Gamut RGB, Rec. 2020 and the
 *     profiles of wide-gamut displays do not, nor do exchanged, collapsed
 *     or pushed primaries.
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
 * The tone and matrix rules are also what a /CalRGB space is held to, in
 * every copy (`matrixShaperFault`; calrgb-space.ts): it is the same kind of
 * conversion, written as numbers in the file.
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
 * How far outside 0 to 1 a linear sRGB component may fall and not be looked
 * at by `cutApart`. The profiles of sRGB's own primaries reach 0.0006 at
 * most (the sRGB profiles of HP, Skia, lcms and Ghostscript, Rec. 709),
 * which is what rounding their primaries to the profile's fixed-point
 * numbers leaves, and colours cut together by this little are within 0.2%
 * of each other in light.
 */
const CUT_IGNORED = 0.002;
/**
 * The furthest, in CIEDE2000 between the two as the signing page shows
 * them, that cutting a colour's components off at 0 and 1 may move it
 * (`cutApart`). Two colours cut to one are then no further apart than
 * twice this, and in the common case, one component cut, no further than
 * this: about what tells two flat patches apart side by side, and nothing
 * text can be read by. Measured: Apple's Generic RGB 1.1, a Color LCD of
 * sRGB's size 0.7; then nothing until the profiles of wide displays at 3.2
 * and more (Display P3 6.7, Adobe RGB 8.6), which a signer does see.
 */
const CUT_LIMIT = 1.5;
/** `cutApart` looks at the colours whose 8-bit components are multiples of this, and 255. */
const CUT_LATTICE_STEP = 3;
/**
 * What one run of `matrixShaperFault` reports having spent, in steps, to
 * whoever bounds the work of many (colour-check.ts,
 * COLOUR_STEPS_A_COPY). A step is one colour `cutApart` takes back
 * through the matrix and the curves, which it does for each colour of its
 * lattice that is cut: 0.6 µs measured, and all 636,056 colours of the
 * lattice at the most. Looking at the lattice at all, with the tone
 * curves' own check, takes the 10 ms of this many steps, whatever is cut.
 * (The caller's own count is in steps of another length: work-budget.ts,
 * `WORK.shaperStep`.)
 */
export const SHAPER_WALK_STEPS = 16_000;
/** What is told of the steps spent (see SHAPER_WALK_STEPS); it may throw to stop the work. */
export type SpendSteps = (steps: number) => void;

const LOOKUP_TABLE_TAGS = ['A2B0', 'A2B1', 'A2B2', 'D2B0', 'D2B1', 'D2B2', 'D2B3'];
const SPACE_BY_COMPONENTS: Record<number, string> = { 1: 'GRAY', 3: 'RGB ', 4: 'CMYK' };

/** The sRGB primaries as an ICC profile holds them (adapted to D50), as columns. */
const SRGB_D50 = [
  [0.4360747, 0.3850649, 0.1430804],
  [0.2225045, 0.7168786, 0.0606169],
  [0.0139322, 0.0971045, 0.7141733],
];

/** The inverse of a 3 by 3 matrix; not finite numbers when it has none. */
export function inverse3(m: number[][]): number[][] {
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
/** An sRGB component to linear light. */
const srgbDecode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** CIE L*a*b* (D65) of the sRGB colour whose components, 0 to 255, are given. */
function labOfSrgb(red: number, green: number, blue: number): [number, number, number] {
  const [r, g, b] = [srgbDecode(red / 255), srgbDecode(green / 255), srgbDecode(blue / 255)];
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** The CIEDE2000 colour difference between two L*a*b* colours. */
function ciede2000(one: readonly number[], other: readonly number[]): number {
  const [l1, a1, b1] = one as [number, number, number];
  const [l2, a2, b2] = other as [number, number, number];
  const radians = Math.PI / 180;
  const meanChroma = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const g = 0.5 * (1 - Math.sqrt(meanChroma ** 7 / (meanChroma ** 7 + 25 ** 7)));
  const [ap1, ap2] = [(1 + g) * a1, (1 + g) * a2];
  const [c1, c2] = [Math.hypot(ap1, b1), Math.hypot(ap2, b2)];
  const hue = (a: number, b: number) => (a === 0 && b === 0 ? 0 : (Math.atan2(b, a) / radians + 360) % 360);
  const [h1, h2] = [hue(ap1, b1), hue(ap2, b2)];
  const dl = l2 - l1;
  const dc = c2 - c1;
  const turn = c1 * c2 === 0 ? 0 : Math.abs(h2 - h1) <= 180 ? h2 - h1 : h2 - h1 > 180 ? h2 - h1 - 360 : h2 - h1 + 360;
  const dh = 2 * Math.sqrt(c1 * c2) * Math.sin((turn * radians) / 2);
  const ml = (l1 + l2) / 2;
  const mc = (c1 + c2) / 2;
  const mh = c1 * c2 === 0 ? h1 + h2 : Math.abs(h1 - h2) <= 180 ? (h1 + h2) / 2 : h1 + h2 < 360 ? (h1 + h2 + 360) / 2 : (h1 + h2 - 360) / 2;
  const t = 1 - 0.17 * Math.cos((mh - 30) * radians) + 0.24 * Math.cos(2 * mh * radians)
    + 0.32 * Math.cos((3 * mh + 6) * radians) - 0.2 * Math.cos((4 * mh - 63) * radians);
  const sl = 1 + (0.015 * (ml - 50) ** 2) / Math.sqrt(20 + (ml - 50) ** 2);
  const sc = 1 + 0.045 * mc;
  const sh = 1 + 0.015 * mc * t;
  const rt = -2 * Math.sqrt(mc ** 7 / (mc ** 7 + 25 ** 7)) * Math.sin(60 * Math.exp(-(((mh - 275) / 25) ** 2)) * radians);
  return Math.sqrt((dl / sl) ** 2 + (dc / sc) ** 2 + (dh / sh) ** 2 + rt * (dc / sc) * (dh / sh));
}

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
export function iccProfileFault(bytes: Uint8Array, components: number, spend?: SpendSteps): string | undefined {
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
  // The profile's primaries in linear sRGB: row i, column j is how much of
  // sRGB component i the profile's primary j gives.
  const rows = [0, 1, 2].map((i) => [0, 1, 2].map((j) => XYZ_D50_TO_LINEAR_SRGB[i]!.reduce((acc, m, k) => acc + m * columns[j]![k]!, 0)));
  return matrixShaperFault(curves as Array<(x: number) => number>, rows, spend);
}

/**
 * Whether cutting linear sRGB components off at 0 and 1 moves some colour
 * further than CUT_LIMIT, to a signer who is shown the components as they
 * are written. `tables` are the three tone curves at each 8-bit value and
 * `rows` the primaries in linear sRGB, so a colour's components go through
 * a table each and then the matrix; `inverse` is the matrix's.
 *
 * A colour that is cut is shown, by the viewer that converts, as the colour
 * the cut leaves; some colour of the same space gives that one with nothing
 * cut (the cut result, taken back through the matrix and the curves), and
 * the viewer that does not convert shows the two as they are written. That
 * pair is what is measured. Any two colours cut to the same place are each
 * no further than the limit from that third, so no further than twice it
 * from each other. The colours looked at are a lattice (CUT_LATTICE_STEP):
 * the distance changes little from one 8-bit value to the next, and the
 * corners and edges of the cube, where the most is cut, are on it.
 */
function cutApart(tables: Float64Array[], rows: number[][], inverse: number[][], spend?: SpendSteps): boolean {
  const levels: number[] = [];
  for (let level = 0; level < 255; level += CUT_LATTICE_STEP) levels.push(level);
  levels.push(255);
  // Where on a curve the value `target` lies, as an 8-bit component that
  // need not be whole; `near` when the curve has that value there, as a flat stretch of it has.
  const position = (table: Float64Array, target: number, near: number): number => {
    let above = 0;
    for (let low = 0, high = 255; ; ) {
      if (low >= high) {
        above = low;
        break;
      }
      const middle = (low + high) >> 1;
      if (table[middle]! < target) low = middle + 1;
      else high = middle;
    }
    if (table[above]! <= target) {
      let last = above;
      while (last < 255 && table[last + 1]! <= target) last++;
      return Math.min(Math.max(near, above), last);
    }
    if (above === 0) return 0;
    const below = table[above - 1]!;
    return above - 1 + (target - below) / (table[above]! - below);
  };
  const cut = [0, 0, 0];
  const back = [0, 0, 0];
  for (const red of levels) {
    // The colours taken back since the last report: one for each level of red.
    let taken = 0;
    for (const green of levels) {
      for (const blue of levels) {
        const linear = [tables[0]![red]!, tables[1]![green]!, tables[2]![blue]!];
        let outside = false;
        for (let i = 0; i < 3; i++) {
          const value = rows[i]![0]! * linear[0]! + rows[i]![1]! * linear[1]! + rows[i]![2]! * linear[2]!;
          if (value < -CUT_IGNORED || value > 1 + CUT_IGNORED) outside = true;
          cut[i] = clamp01(value);
        }
        if (!outside) continue;
        taken++;
        const written = [red, green, blue];
        for (let i = 0; i < 3; i++) {
          const value = clamp01(inverse[i]![0]! * cut[0]! + inverse[i]![1]! * cut[1]! + inverse[i]![2]! * cut[2]!);
          back[i] = position(tables[i]!, value, written[i]!);
        }
        if (ciede2000(labOfSrgb(red, green, blue), labOfSrgb(back[0]!, back[1]!, back[2]!)) > CUT_LIMIT) return true;
      }
    }
    if (taken) spend?.(taken);
  }
  return false;
}

/**
 * Why a colour conversion that is three tone curves and then a matrix to
 * linear sRGB (`rows`: row i, column j is how much of sRGB component i the
 * space's primary j gives) could show or hide something beside a viewer
 * that shows the components as they are written, or undefined when it can
 * only shift colours (see the module comment). For a matrix profile, and
 * for a /CalRGB space, which is the same thing written as numbers
 * (colour-check.ts). `spend` is told what the run takes, before the work
 * and as it goes (SHAPER_WALK_STEPS).
 */
export function matrixShaperFault(curves: ReadonlyArray<(x: number) => number>, rows: number[][], spend?: SpendSteps): string | undefined {
  spend?.(SHAPER_WALK_STEPS);
  for (const curve of curves) {
    const fault = toneFault(curve, (v) => v);
    if (fault) return fault;
  }
  if (rows.some((row) => row.some((value) => !Number.isFinite(value)))) return 'cannot be read';
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const value = rows[i]![j]!;
      if (i === j ? value < MATRIX_DIAGONAL_MIN : value > MATRIX_OFF_DIAGONAL_MAX) return 'has primaries far from red, green and blue';
    }
    if (!(rows[i]!.reduce((acc, value) => acc + value, 0) >= 1 - WHITE_TOLERANCE)) return 'does not keep white white';
  }
  const inverse = inverse3(rows);
  if (inverse.some((row) => row.some((value) => !Number.isFinite(value)))) return 'has primaries far from red, green and blue';
  const tables = curves.map((curve) => Float64Array.from({ length: 256 }, (_, i) => clamp01(curve(i / 255))));
  if (cutApart(tables, rows, inverse, spend)) return 'has primaries past sRGB\'s, where PDFium brings colours pdf.js shows apart to one';
  return undefined;
}
