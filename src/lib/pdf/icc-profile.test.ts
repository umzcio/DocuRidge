import { describe, expect, it } from 'vitest';
import { iccProfileFault } from './icc-profile';
import { SWAPPED_PRIMARIES, TONE, cmykProfile, grayProfile, rgbProfile } from './__fixtures__/colour-pdf';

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

describe('iccProfileFault: profiles that can shift colours but neither show nor hide', () => {
  it.each<[string, Uint8Array, number]>([
    ['gray, gamma 2.2', grayProfile(2.2), 1],
    ['gray, gamma 1.8', grayProfile(1.8), 1],
    ['gray, linear', grayProfile(1), 1],
    ['gray, a two-point (linear) table', grayProfile([0, 1]), 1],
    ['gray, the sRGB curve as a table', grayProfile(table(srgbCurve)), 1],
    ['RGB, gamma 2.2 and sRGB\'s primaries', rgbProfile(), 3],
    ['RGB, gamma 2.6', rgbProfile(2.6), 3],
    ['RGB, the sRGB curve', rgbProfile(table(srgbCurve)), 3],
    ['RGB, Adobe RGB\'s primaries', rgbProfile(2.2, { r: [0.6097, 0.3111, 0.0195], g: [0.2053, 0.6257, 0.0609], b: [0.1492, 0.0632, 0.7446] }), 3],
    ['RGB, ProPhoto\'s primaries', rgbProfile(1.8, { r: [0.7977, 0.288, 0], g: [0.1352, 0.7119, 0], b: [0.0313, 0.0001, 0.8249] }), 3],
    ['CMYK, a table that darkens with every ink', cmykProfile(), 4],
  ])('%s', (_name, profile, components) => {
    expect(iccProfileFault(profile, components)).toBeUndefined();
  });
});

describe('iccProfileFault: profiles that can', () => {
  it.each<[string, Uint8Array, number, RegExp]>([
    ['a reversed gray curve: ink becomes paper', grayProfile(TONE.reversed), 1, /does not run from dark to light/],
    ['a reversed RGB curve', rgbProfile(TONE.reversed), 3, /does not run from dark to light/],
    ['a curve that dips', grayProfile(table((x) => (x > 0.4 && x < 0.5 ? 0.1 : x))), 1, /falls/],
    ['a threshold: two grays a signer cannot tell apart become black and white', grayProfile(TONE.threshold), 1, /jumps/],
    ['a curve black to its midpoint: grays a signer tells apart become one', grayProfile(TONE.flat), 1, /goes flat/],
    ['a curve that stays dark', grayProfile(table((x) => x * 0.2)), 1, /does not run from dark to light/],
    ['gamma 4: flat in the shadows', grayProfile(4), 1, /goes flat/],
    ['exchanged primaries', rgbProfile(2.2, SWAPPED_PRIMARIES), 3, /primaries far from/],
    ['primaries collapsed to gray', rgbProfile(2.2, { r: [0.3214, 0.3333, 0.275], g: [0.3214, 0.3333, 0.275], b: [0.3214, 0.3333, 0.275] }), 3, /primaries far from/],
    ['primaries that dim white', rgbProfile(2.2, { r: [0.218, 0.111, 0.007], g: [0.193, 0.358, 0.049], b: [0.072, 0.03, 0.357] }), 3, /primaries far from|keep white white/],
    ['a matrix profile that also has a lookup table, which lcms prefers', renameTag(rgbProfile(), 'wtpt', 'A2B0'), 3, /lookup table/],
    ['an RGB profile with no curves', renameTag(rgbProfile(), 'rTRC', 'xTRC'), 3, /not a matrix profile/],
    ['a gray profile with no curve', renameTag(grayProfile(), 'kTRC', 'xTRC'), 1, /no gray tone curve/],
    ['a CMYK table whose paper is dark', cmykProfile((c, m, y, k) => (c + m + y + k ? 100 : 20)), 4, /paper is not light/],
    ['a CMYK table whose black is paper', cmykProfile((c, m, y, k) => (k ? 100 : 100 - 25 * (c + m + y))), 4, /black is not dark/],
    ['a CMYK table in which cyan over black lightens', cmykProfile((c, m, y, k) => (k ? (c ? 60 : 15) : 100 - 25 * (c + m + y))), 4, /black is not dark|lightens/],
    ['a CMYK profile with no table', renameTag(cmykProfile(), 'A2B0', 'xxxx'), 4, /cannot read/],
    ['a gray profile for an /N 3 space', grayProfile(), 3, /another colour space/],
    ['an RGB profile for an /N 4 space', rgbProfile(), 4, /another colour space/],
    ['bytes that are no profile', new TextEncoder().encode('not a profile'), 3, /cannot be read/],
    ['a profile cut short', rgbProfile().subarray(0, 200), 3, /cannot be read/],
  ])('%s', (_name, profile, components, expected) => {
    expect(iccProfileFault(profile, components)).toMatch(expected);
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
    const withCurve = (curve: Uint8Array) => {
      // A gray profile whose kTRC data is replaced: build one with room, then splice.
      const base = grayProfile(table((x) => x));
      const view = new DataView(base.buffer);
      for (let i = 0; i < view.getUint32(128); i++) {
        const at = 132 + 12 * i;
        if (String.fromCharCode(...base.subarray(at, at + 4)) === 'kTRC') {
          base.set(curve, view.getUint32(at + 4));
          view.setUint32(at + 8, curve.length);
        }
      }
      return base;
    };
    expect(iccProfileFault(withCurve(para(3, [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045])), 1)).toBeUndefined();
    expect(iccProfileFault(withCurve(para(0, [2.2])), 1)).toBeUndefined();
    // A step: 0 below one half, 1 from there.
    expect(iccProfileFault(withCurve(para(4, [1, 0, 1, 0, 0.5, 0, 0])), 1)).toMatch(/jumps/);
    expect(iccProfileFault(withCurve(para(9, [1])), 1)).toMatch(/no gray tone curve/);
  });
});
