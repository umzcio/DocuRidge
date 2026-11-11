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
 * only when each profile is one whose conversion can shift colours but not
 * turn ink into paper or paper into ink:
 *
 *   - a gray (/N 1) profile that is a single tone curve (`kTRC`), or an RGB
 *     (/N 3) profile that is three tone curves and a matrix (`rTRC gTRC
 *     bTRC`, `rXYZ gXYZ bXYZ`) to the XYZ connection space. A profile with a
 *     lookup-table tag (`A2B0` to `A2B2`, `D2B0` to `D2B3`), which lcms
 *     prefers and which can map any colour to any other, is refused;
 *   - each tone curve, followed by the sRGB encoding PDFium ends with,
 *     never falls; starts dark and ends light; never jumps (two inputs one
 *     8-bit step apart stay within TONE_MAX_STEP steps of each other, so no
 *     two colours a signer sees as one are told apart); and never goes flat
 *     (inputs TONE_SPAN steps apart stay at least TONE_MIN_RISE steps
 *     apart, so no two colours a signer tells apart become one). A reversed
 *     curve, a threshold and a curve that is black to its midpoint all fail;
 *     the gammas of real profiles (1.0 to 2.6, sRGB, L*) pass;
 *   - the matrix sends each primary mostly to itself and white to white
 *     (in linear sRGB: a diagonal of 0.5 to 2.6, the rest between -1.2 and
 *     0.6, each row summing to 1 within 0.4, which admits old profiles whose
 *     primaries were never adapted from D65). sRGB, Adobe RGB, Display P3
 *     and ProPhoto pass; swapped or collapsed primaries fail;
 *   - a CMYK (/N 4) profile is always a lookup table, so its table is read
 *     (`lut8`/`lut16` only, as press profiles are written): paper must be
 *     light and black dark, adding an ink may neither lighten nor darken
 *     in a jump, and black alone must keep darkening (`cmykTableFault`).
 *
 * What passes can still shift colours (Adobe RGB's greens, a CMYK
 * profile's black), as it did before this check; saturated colours outside
 * sRGB can lose contrast. Anything this reader cannot parse is refused: it
 * runs only on copies made before the rewrite, never on an upload.
 *
 * Worker-side and pure: no imports at all.
 */

/** Tone-curve bounds, in 8-bit steps of the sRGB-encoded result. */
const TONE_MAX_STEP = 16;
const TONE_SPAN = 32;
const TONE_MIN_RISE = 8;
/** A CMYK profile's black, alone and with every ink, is at most this 8-bit gray, and falls at least CMYK_BLACK_MIN_FALL per TONE_SPAN steps. */
const CMYK_BLACK_MAX = 130;
const CMYK_BLACK_MIN_FALL = 6;

/** How far from 1 a matrix profile may take each sRGB component of white (D65 primaries left unadapted give 0.83, 1.02, 1.37). */
const WHITE_TOLERANCE = 0.4;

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
 * undefined.
 */
function toneFault(curve: (x: number) => number, toLinear: (v: number) => number): string | undefined {
  const steps = Array.from({ length: 256 }, (_, i) => 255 * srgbEncode(clamp01(toLinear(clamp01(curve(i / 255))))));
  if (steps.some((v) => !Number.isFinite(v))) return 'has a tone curve that cannot be evaluated';
  if (steps[0]! > 30 || steps[255]! < 225) return 'has a tone curve that does not run from dark to light';
  for (let i = 1; i < 256; i++) {
    if (steps[i]! < steps[i - 1]! - 1e-6) return 'has a tone curve that falls';
    if (steps[i]! - steps[i - 1]! > TONE_MAX_STEP) return 'has a tone curve that jumps';
  }
  for (let i = TONE_SPAN; i < 256; i++) {
    if (steps[i]! - steps[i - TONE_SPAN]! < TONE_MIN_RISE) return 'has a tone curve that goes flat';
  }
  return undefined;
}

/** An `XYZ ` tag's three numbers, or undefined. */
function xyz(r: Reader, tag: Tag | undefined): number[] | undefined {
  if (!tag || tag.size < 20 || r.text(tag.offset) !== 'XYZ ') return undefined;
  return [r.fixed(tag.offset + 8), r.fixed(tag.offset + 12), r.fixed(tag.offset + 16)];
}

/**
 * A CMYK profile's `A2B0` table, read at the corners and along the edges
 * of its grid: why it could show or hide something, or undefined. Only the
 * `lut8` and `lut16` encodings (`mft1`, `mft2`) with a Lab or XYZ
 * connection space are read; lightness is taken from the first output
 * channel (L, or for XYZ the Y channel) through its output curve.
 */
function cmykTableFault(r: Reader, tag: Tag | undefined, pcs: string): string | undefined {
  const unreadable = 'has a lookup table this check cannot read';
  if (!tag || tag.size < 52) return unreadable;
  const at = tag.offset;
  const type = r.text(at);
  if (type !== 'mft1' && type !== 'mft2') return unreadable;
  const wide = type === 'mft2';
  const [inputs, outputs, grid] = [r.u8(at + 8), r.u8(at + 9), r.u8(at + 10)];
  if (inputs !== 4 || outputs !== 3 || grid < 2) return unreadable;
  const inputEntries = wide ? r.u16(at + 48) : 256;
  const outputEntries = wide ? r.u16(at + 50) : 256;
  if (inputEntries < 2 || outputEntries < 2) return unreadable;
  const width = wide ? 2 : 1;
  const tables = at + (wide ? 52 : 48);
  const clut = tables + inputs * inputEntries * width;
  const outputTables = clut + grid ** 4 * outputs * width;
  if (outputTables + outputs * outputEntries * width > at + tag.size) return unreadable;
  const sample = (offset: number) => (wide ? r.u16(offset) / 65535 : r.u8(offset) / 255);
  const table = (start: number, entries: number, x: number) => {
    const position = clamp01(x) * (entries - 1);
    const i = Math.min(Math.floor(position), entries - 2);
    const [low, high] = [sample(start + i * width), sample(start + (i + 1) * width)];
    return low + (high - low) * (position - i);
  };
  // The channel that carries lightness: L of Lab, Y of XYZ.
  const channel = pcs === 'Lab ' ? 0 : 1;
  /** Lightness (0 to 100) of the device colour `ink` (each 0..1), with the grid interpolated linearly in all four. */
  const lightness = (ink: number[]): number => {
    const position = ink.map((v, k) => table(tables + k * inputEntries * width, inputEntries, v) * (grid - 1));
    const base = position.map((p) => Math.min(Math.floor(p), grid - 2));
    let value = 0;
    for (let corner = 0; corner < 16; corner++) {
      let weight = 1;
      let index = 0;
      for (let k = 0; k < 4; k++) {
        const up = (corner >> k) & 1;
        const fraction = position[k]! - base[k]!;
        weight *= up ? fraction : 1 - fraction;
        index = index * grid + base[k]! + up;
      }
      if (weight > 0) value += weight * sample(clut + (index * outputs + channel) * width);
    }
    const out = table(outputTables + channel * outputEntries * width, outputEntries, value);
    // lut16 Lab holds L as 0..100 over 0..0xFF00; XYZ holds Y as 0..1.99997.
    if (pcs === 'Lab ') return wide ? Math.min(100, (out * 65535) / 652.8) : out * 100;
    const y = clamp01(out * (65535 / 32768));
    return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
  };
  /** The 8-bit gray a signer would see for that lightness. */
  const shown = (ink: number[]) => 255 * srgbEncode(clamp01(luminance(lightness(ink))));
  const paper = shown([0, 0, 0, 0]);
  if (!(paper >= 225)) return 'has a lookup table whose paper is not light';
  if (!(shown([1, 1, 1, 1]) <= CMYK_BLACK_MAX) || !(shown([0, 0, 0, 1]) <= CMYK_BLACK_MAX)) return 'has a lookup table whose black is not dark';
  // Along each ink, from paper and over a mid tone of the other colours:
  // adding ink may not lighten, nor darken in a jump. Black alone must also
  // keep darkening (yellow alone hardly marks paper in any profile).
  for (const others of [0, 0.5]) {
    for (let k = 0; k < 4; k++) {
      const steps = Array.from({ length: 256 }, (_, i) => {
        const ink = [others, others, others, 0];
        ink[k] = i / 255;
        return shown(ink);
      });
      if (steps.some((v) => !Number.isFinite(v))) return unreadable;
      for (let i = 1; i < 256; i++) {
        if (steps[i]! > steps[i - 1]! + 1) return 'has a lookup table that lightens as ink is added';
        if (steps[i - 1]! - steps[i]! > TONE_MAX_STEP) return 'has a lookup table that jumps';
      }
      if (k === 3 && others === 0) {
        for (let i = TONE_SPAN; i < 256; i++) {
          if (steps[i - TONE_SPAN]! - steps[i]! < CMYK_BLACK_MIN_FALL) return 'has a lookup table whose black goes flat';
        }
      }
    }
  }
  return undefined;
}

/**
 * Why the ICC profile `bytes`, used for an /ICCBased space of `components`
 * components, could make PDFium show or hide what pdf.js does not (see the
 * module comment), or undefined when it can only shift colours.
 */
export function iccProfileFault(bytes: Uint8Array, components: number): string | undefined {
  const malformed = 'cannot be read';
  if (bytes.length < 132) return malformed;
  const r = new Reader(bytes);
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
    if (offset + size > r.length) return malformed;
    // lcms takes the first tag of a name.
    if (!tags.has(name)) tags.set(name, { offset, size });
  }
  if (components === 4) return cmykTableFault(r, tags.get('A2B0'), pcs);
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
  // sRGB component i the profile's primary j gives.
  for (let i = 0; i < 3; i++) {
    let sum = 0;
    for (let j = 0; j < 3; j++) {
      const value = XYZ_D50_TO_LINEAR_SRGB[i]!.reduce((acc, m, k) => acc + m * columns[j]![k]!, 0);
      sum += value;
      if (i === j ? value < 0.5 || value > 2.6 : value < -1.2 || value > 0.6) return 'has primaries far from red, green and blue';
    }
    if (Math.abs(sum - 1) > WHITE_TOLERANCE) return 'does not keep white white';
  }
  return undefined;
}
