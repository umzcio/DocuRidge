import { describe, expect, it } from 'vitest';
import { iccProfileFault } from './icc-profile';
import { SWAPPED_PRIMARIES, TONE, cmykProfile, curveTag, grayProfile, profile, rgbProfile, xyzTag } from './__fixtures__/colour-pdf';

/** `profile` with the tag `from` renamed `to` (a matrix profile given a lookup table's tag name, say). */
function renameTag(profile: Uint8Array, from: string, to: string): Uint8Array {
  const out = profile.slice();
  const count = new DataView(out.buffer).getUint32(128);
  for (let i = 0; i < count; i++) {
    const at = 132 + 12 * i;
    if (String.fromCharCode(...out.subarray(at, at + 4)) === from) out.set([...to].map((c) => c.charCodeAt(0)), at);
  }
  return out;
}
/** A table of 256 values from `f` over 0..1. */
const table = (f: (x: number) => number) => Array.from({ length: 256 }, (_, i) => f(i / 255));
const srgbCurve = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);

const srgbDecode = srgbCurve;
/** A 256-entry tone curve that PDFium shows as the 8-bit values `shown(i)` gives for each input i. */
const shownAs = (shown: (i: number) => number) => Array.from({ length: 256 }, (_, i) => srgbDecode(Math.max(0, Math.min(255, shown(i))) / 255));
/** Primaries (as XYZ columns) that are these rows in linear sRGB: row i says how much of sRGB component i each primary gives. */
function primaries(rows: number[][]): { r: number[]; g: number[]; b: number[] } {
  const SRGB = [[0.4360747, 0.3850649, 0.1430804], [0.2225045, 0.7168786, 0.0606169], [0.0139322, 0.0971045, 0.7141733]];
  const column = (j: number) => SRGB.map((row) => row.reduce((sum, v, k) => sum + v * rows[k]![j]!, 0));
  return { r: column(0), g: column(1), b: column(2) };
}
const PROPHOTO = { r: [0.7977, 0.288, 0], g: [0.1352, 0.7119, 0], b: [0.0313, 0.0001, 0.8249] };
const ADOBE_RGB = { r: [0.6097, 0.3111, 0.0195], g: [0.2053, 0.6257, 0.0609], b: [0.1492, 0.0632, 0.7446] };
const DISPLAY_P3 = { r: [0.5151, 0.2412, -0.0011], g: [0.292, 0.6922, 0.0419], b: [0.1571, 0.0666, 0.7841] };
/** Apple's Generic RGB Profile and the Color LCD profile of a panel about sRGB's size (both gamma 1.8), and a wide-gamut desktop display's (gamma 1.96). */
const GENERIC_RGB = { r: [0.4543, 0.2419, 0.0149], g: [0.3533, 0.6736, 0.0906], b: [0.1566, 0.0845, 0.7196] };
const COLOR_LCD = { r: [0.3944, 0.2266, 0.0268], g: [0.4146, 0.6785, 0.1099], b: [0.1552, 0.0952, 0.6881] };
const WIDE_DISPLAY = { r: [0.4465, 0.2171, 0.0044], g: [0.3807, 0.7198, 0.0713], b: [0.1371, 0.0631, 0.7492] };
const WHITE = xyzTag(0.9642, 1, 0.8249);

describe('iccProfileFault: profiles that can shift colours but neither show nor hide', () => {
  it.each<[string, Uint8Array, number]>([
    ['gray, gamma 2.2', grayProfile(2.2), 1],
    ['gray, gamma 1.8', grayProfile(1.8), 1],
    ['gray, gamma 2.6', grayProfile(2.6), 1],
    ['gray, the sRGB curve as a table', grayProfile(table(srgbCurve)), 1],
    ['gray, the sRGB curve as a table of 4096 entries', grayProfile(Array.from({ length: 4096 }, (_, i) => srgbCurve(i / 4095))), 1],
    ['gray, the L* curve', grayProfile(table((x) => (x > 0.08 ? ((x * 100 + 16) / 116) ** 3 : (x * 100) / 903.3))), 1],
    ['RGB, gamma 2.2 and sRGB\'s primaries', rgbProfile(), 3],
    ['RGB, gamma 2.6', rgbProfile(2.6), 3],
    ['RGB, the sRGB curve', rgbProfile(table(srgbCurve)), 3],
    ['RGB, primaries a hair off sRGB\'s, as its profiles differ among themselves', rgbProfile(2.2, primaries([[1.0005, -0.0006, 0.0001], [0.0004, 0.9996, 0], [0, -0.0005, 1.0005]])), 3],
    ['RGB, primaries inside sRGB\'s that mix a little', rgbProfile(2.2, primaries([[0.9, 0.1, 0], [0.05, 0.9, 0.05], [0, 0.1, 0.9]])), 3],
    // Primaries just past sRGB's. PDFium cuts what falls outside off, and the colours it cuts to one are
    // less apart on the signing page than an eye tells: (0, 35, 30) and (4, 35, 30) under Generic RGB.
    ['RGB, primaries a hundredth past sRGB\'s red', rgbProfile(2.2, primaries([[1.01, -0.01, 0], [0, 1, 0], [0, 0, 1]])), 3],
    ['RGB, Apple\'s Generic RGB Profile, as Macs attached to screenshots and PDFs', rgbProfile(1.8, GENERIC_RGB), 3],
    ['RGB, the Color LCD profile of a panel of sRGB\'s size', rgbProfile(1.8, COLOR_LCD), 3],
    ['a profile with bytes after the size it declares, which lcms does not read', Uint8Array.from([...grayProfile(), 1, 2, 3, 4]), 1],
  ])('%s', (_name, profile, components) => {
    expect(iccProfileFault(profile, components)).toBeUndefined();
  });
});

describe('iccProfileFault: profiles that can', () => {
  it.each<[string, Uint8Array, number, RegExp]>([
    ['a reversed gray curve: ink becomes paper', grayProfile(TONE.reversed), 1, /does not run from dark to light/],
    ['a reversed RGB curve', rgbProfile(TONE.reversed), 3, /does not run from dark to light/],
    ['a curve that dips', grayProfile(table((x) => (x > 0.4 && x < 0.5 ? srgbCurve(0.39) : srgbCurve(x)))), 1, /falls/],
    ['a threshold: two grays a signer cannot tell apart become black and white', grayProfile(TONE.threshold), 1, /far from the tones|jumps/],
    ['a curve black to its midpoint: grays a signer tells apart become one', grayProfile(TONE.flat), 1, /far from the tones|goes flat/],
    ['a curve that stays dark', grayProfile(table((x) => x * 0.2)), 1, /goes flat|far from the tones|does not run from dark to light/],
    ['gamma 4: flat in the shadows', grayProfile(4), 1, /far from the tones/],
    ['a linear curve: two blacks a signer sees as one are 30 steps apart', grayProfile(1), 1, /far from the tones|jumps/],
    // Each of these passed bounds on a curve's steps alone: 16 steps of result for one of input add up.
    ['a curve that holds 247 at 128 and climbs to white in eight steps', grayProfile(shownAs((i) => (i <= 247 ? (i * 128) / 247 : 128 + (i - 247) * 15.9))), 1, /far from the tones/],
    ['a staircase to 191 at 251', grayProfile(shownAs((i) => (i <= 251 ? (i * 191) / 251 : 191 + (i - 251) * 16))), 1, /far from the tones/],
    ['a curve that shows 12 as 191: black ink the colour of the gray under it', grayProfile(shownAs((i) => (i <= 12 ? i * 15.9 : 191 + ((i - 12) * 64) / 243))), 1, /far from the tones|jumps/],
    ['a curve inside the band that jumps from its lower edge to its upper', grayProfile(shownAs((i) => (i < 128 ? i - 25 : i + 25))), 1, /jumps/],
    ['a curve inside the band that stays level across 50 steps', grayProfile(shownAs((i) => (i < 70 ? i : i < 100 ? i + ((i - 70) * 2) / 3 : i < 150 ? 120 : i < 180 ? 120 + 2 * (i - 150) : i))), 1, /goes flat/],
    // Primaries past sRGB's: PDFium cuts what falls outside sRGB off at 0 or 255, component by component, so colours
    // the signer sees apart are one there. In Adobe RGB (140, 255, 0) and (0, 255, 0) are both (0, 255, 0) in PDFium;
    // in ProPhoto (255, 0, 0) on (176, 0, 0) is red on red.
    ['Adobe RGB\'s primaries', rgbProfile(2.2, ADOBE_RGB), 3, /primaries past sRGB/],
    ['ProPhoto\'s primaries and gamma', rgbProfile(1.8, PROPHOTO), 3, /primaries past sRGB/],
    ['Display P3\'s primaries', rgbProfile(table(srgbCurve), DISPLAY_P3), 3, /primaries past sRGB/],
    // (150, 40, 0) is (150, 40, 17) there: an orange on an orange a signer tells apart.
    ['a wide-gamut display\'s primaries', rgbProfile(1.96, WIDE_DISPLAY), 3, /primaries past sRGB/],
    ['primaries a twentieth past sRGB\'s red', rgbProfile(2.2, primaries([[1.05, -0.05, 0], [0, 1, 0], [0, 0, 1]])), 3, /primaries past sRGB/],
    ['primaries with no inverse', rgbProfile(2.2, primaries([[0.6, 0.2, 0.2], [0.2, 0.6, 0.2], [0.4, 0.4, 0.4]])), 3, /primaries/],
    ['primaries that send white past white', rgbProfile(2.2, primaries([[1, 0.05, 0], [0, 1, 0], [0, 0, 1]])), 3, /primaries past sRGB/],
    ['exchanged primaries', rgbProfile(2.2, SWAPPED_PRIMARIES), 3, /primaries far from/],
    ['primaries collapsed to gray', rgbProfile(2.2, { r: [0.3214, 0.3333, 0.275], g: [0.3214, 0.3333, 0.275], b: [0.3214, 0.3333, 0.275] }), 3, /primaries far from/],
    // Red and green one colour: a red box on a green ground is gone in PDFium.
    ['red and green primaries that are one colour', rgbProfile(2.2, primaries([[0.5, 0.5, 0], [0.5, 0.5, 0], [0, 0, 1]])), 3, /primaries far from/],
    // (217, 255, 255), a pale cyan to the signer, was (119, 255, 255) in PDFium.
    ['primaries pushed past any real colour space', rgbProfile(2.2, primaries([[2.6, -0.8, -0.8], [0, 1, 0], [0, 0, 1]])), 3, /primaries past sRGB/],
    ['primaries that dim white', rgbProfile(2.2, { r: [0.218, 0.111, 0.007], g: [0.193, 0.358, 0.049], b: [0.072, 0.03, 0.357] }), 3, /primaries far from|keep white white|primaries past sRGB/],
    ['primaries that tint white', rgbProfile(2.2, primaries([[0.85, 0, 0], [0, 1, 0], [0, 0, 1]])), 3, /keep white white/],
    ['a matrix profile that also has a lookup table, which lcms prefers', renameTag(rgbProfile(), 'wtpt', 'A2B0'), 3, /lookup table/],
    ['a floating-point lookup table, which lcms prefers to any other', renameTag(grayProfile(), 'wtpt', 'D2B0'), 1, /lookup table/],
    ['an RGB profile with no curves', renameTag(rgbProfile(), 'rTRC', 'xTRC'), 3, /not a matrix profile/],
    ['a gray profile with no curve', renameTag(grayProfile(), 'kTRC', 'xTRC'), 1, /no gray tone curve/],
    ['a gray profile for an /N 3 space', grayProfile(), 3, /another colour space/],
    ['an RGB profile for an /N 4 space', rgbProfile(), 4, /another colour space/],
    ['bytes that are no profile', new TextEncoder().encode('not a profile'), 3, /cannot be read/],
    ['a profile cut short', rgbProfile().subarray(0, 200), 3, /cannot be read|outside the size/],
  ])('%s', (_name, profile, components, expected) => {
    expect(iccProfileFault(profile, components)).toMatch(expected);
  });

  it('refuses every CMYK profile: what lcms makes of one hangs on more tables than a check here follows', () => {
    expect(iccProfileFault(cmykProfile(), 4)).toMatch(/CMYK profile/);
    expect(iccProfileFault(cmykProfile((c, m, y, k) => (k ? 100 : 100 - 25 * (c + m + y))), 4)).toMatch(/CMYK profile/);
  });

  it('reads the profile lcms reads: no tag past the size the header declares, none named twice', () => {
    // lcms drops the first `kTRC`, which reaches past the declared size, and converts through the second.
    const honest = curveTag(2.2);
    const reversed = curveTag([1, 0]);
    const two = profile('GRAY', 'XYZ ', 'mntr', [['wtpt', WHITE], ['kTRC', reversed], ['kTRC', honest]]);
    expect(iccProfileFault(two, 1)).toMatch(/names a tag twice/);
    // The honest curve comes last in the file: declare a size that ends before it.
    const hidden = profile('GRAY', 'XYZ ', 'mntr', [['wtpt', WHITE], ['kTRC', honest]]);
    new DataView(hidden.buffer).setUint32(0, hidden.length - 4);
    expect(iccProfileFault(hidden, 1)).toMatch(/outside the size it declares/);
    const both = profile('GRAY', 'XYZ ', 'mntr', [['wtpt', WHITE], ['xTRC', reversed], ['kTRC', honest]]);
    const view = new DataView(both.buffer);
    // First in the table: the honest curve, past the declared size. Second: the reversed one, inside it.
    both.set([...'kTRC'].map((c) => c.charCodeAt(0)), 132 + 12);
    view.setUint32(0, view.getUint32(132 + 24 + 4));
    both.set(both.slice(132 + 12, 132 + 24), 132 + 36 - 12);
    expect(iccProfileFault(both, 1)).toBeDefined();
  });

  it('refuses a device link or abstract profile', () => {
    const link = rgbProfile();
    link.set([...'link'].map((c) => c.charCodeAt(0)), 12);
    expect(iccProfileFault(link, 3)).toMatch(/not a device profile/);
  });

  it('reads parametric curves (the sRGB one, as version 4 profiles write it)', () => {
    // `para` type 3: (aX + b)^g for X >= d, else cX.
    const fixed = (v: number) => { const n = Math.round(v * 65536); return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; };
    const para = (kind: number, values: number[]) => new Uint8Array([...'para'].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0, 0, kind, 0, 0], values.flatMap(fixed)));
    const withCurve = (curve: Uint8Array) => profile('GRAY', 'XYZ ', 'mntr', [['wtpt', WHITE], ['kTRC', curve]]);
    expect(iccProfileFault(withCurve(para(3, [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045])), 1)).toBeUndefined();
    expect(iccProfileFault(withCurve(para(0, [2.2])), 1)).toBeUndefined();
    // A step: 0 below one half, 1 from there.
    expect(iccProfileFault(withCurve(para(4, [1, 0, 1, 0, 0.5, 0, 0])), 1)).toMatch(/far from the tones|jumps/);
    expect(iccProfileFault(withCurve(para(9, [1])), 1)).toMatch(/no gray tone curve/);
  });
});
