/**
 * PDFs and ICC profiles for the colour rules (colour-check.ts,
 * ps-function.ts, icc-profile.ts): one page, 600 by 800, whose content
 * paints the square SQUARE_REGION names, through the colour space, shading,
 * function or ExtGState under test.
 */
import { PDFBool, PDFDocument, PDFName, type PDFRef } from 'pdf-lib';

/** Fills the square (PDF 100..300 by 100..300) with the current colour. */
export const FILL_SQUARE = '100 100 200 200 re f';
/** Draws the image /Im0 over the square. */
export const IMAGE_ON_SQUARE = 'q 200 0 0 200 100 100 cm /Im0 Do Q';
/** Paints the shading /Sh0 over the square. */
export const SHADE_SQUARE = 'q 100 100 200 200 re W n /Sh0 sh Q';

type Parts = { content: string; resources: Record<string, unknown> };
export type ColourCase = (doc: PDFDocument) => Parts;

export const stream = (doc: PDFDocument, data: string | Uint8Array, dict: Record<string, unknown> = {}): PDFRef =>
  doc.context.register(doc.context.stream(data, dict as never));

/** A one-page document with the content and resources `build` gives. */
export async function colourDocument(build: ColourCase): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const { content, resources } = build(doc);
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Contents'), stream(doc, content));
  page.node.set(PDFName.of('Resources'), doc.context.obj(resources as never));
  return doc;
}

export async function colourPdf(build: ColourCase): Promise<Uint8Array> {
  return (await colourDocument(build)).save({ useObjectStreams: false, updateFieldAppearances: false });
}

/** A PostScript calculator function (/FunctionType 4) over 0..1. */
export const calculator = (doc: PDFDocument, program: string, outputs = 1, inputs = 1, extra: Record<string, unknown> = {}): PDFRef =>
  stream(doc, program, {
    FunctionType: 4,
    Domain: Array.from({ length: inputs }, () => [0, 1]).flat(),
    Range: Array.from({ length: outputs }, () => [0, 1]).flat(),
    ...extra,
  });
/** An exponential function (/FunctionType 2) from `c0` to `c1`. */
export const exponential = (c0: number[], c1: number[]) => ({ FunctionType: 2, Domain: [0, 1], C0: c0, C1: c1, N: 1 });
/** A /Separation space over `alternate` with the tint transform `fn`. */
export const separation = (fn: unknown, alternate: unknown = 'DeviceGray', name = 'Spot') => ['Separation', name, alternate, fn];

/** sRGB as a /CalRGB space, the way Ghostscript, Distiller and pdfTeX write it, with `over` over its dictionary. */
export const calRgb = (over: Record<string, unknown> = {}) => ['CalRGB', {
  WhitePoint: [0.9505, 1, 1.089], Gamma: [2.2, 2.2, 2.2], Matrix: [0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192, 0.1805, 0.0722, 0.9505], ...over,
}];

/** An 8 by 8 image at 8 bits in `space`, every sample `samples` (one value, or all of them). */
export const image = (doc: PDFDocument, space: unknown, samples: number[], extra: Record<string, unknown> = {}): PDFRef =>
  stream(doc, new Uint8Array(samples.length === 1 ? Array<number>(64).fill(samples[0]!) : samples), {
    Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, BitsPerComponent: 8, ColorSpace: space, ...extra,
  });

/** The square filled after `operators`, with /CS0 the colour space `space` gives. */
export const spaceFill = (space: (doc: PDFDocument) => unknown, operators: string): ColourCase => (doc) =>
  ({ content: `${operators} ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: space(doc) } } });
/** The square covered by an image in the colour space `space` gives. */
export const spaceImage = (space: (doc: PDFDocument) => unknown, samples: number[], extra: Record<string, unknown> = {}): ColourCase => (doc) =>
  ({ content: IMAGE_ON_SQUARE, resources: { XObject: { Im0: image(doc, space(doc), samples, extra) } } });
/** `operators` run with the ExtGStates `states` gives. */
export const stateCase = (states: (doc: PDFDocument) => Record<string, unknown>, operators: string): ColourCase => (doc) =>
  ({ content: operators, resources: { ExtGState: states(doc) } });

/** An axial shading across the square, black at both ends, extended both ways, with `extra` over it. */
export const axialShading = (extra: Record<string, unknown> = {}) => (doc: PDFDocument) => doc.context.obj({
  ShadingType: 2, ColorSpace: 'DeviceGray', Coords: [100, 0, 300, 0], Extend: [PDFBool.True, PDFBool.True],
  Function: exponential([0], [0]), ...extra,
} as never);
/**
 * A mesh shading over the square, 16 bits a coordinate and 8 a colour
 * value, in DeviceGray unless `extra` says otherwise: two free-form
 * triangles (/ShadingType 4), or with `type` 5 a lattice of two rows of two
 * vertices, or with 6 one Coons patch. `values` are the colour values of a
 * vertex, used for every vertex in turn.
 */
export const meshShading = (values: number[][] = [[0]], extra: Record<string, unknown> = {}, type: 4 | 5 | 6 = 4) => (doc: PDFDocument): PDFRef => {
  const bytes: number[] = [];
  const point = (x: number, y: number) => {
    const [X, Y] = [Math.round((x / 600) * 65535), Math.round((y / 800) * 65535)];
    bytes.push(X >> 8, X & 255, Y >> 8, Y & 255);
  };
  const value = (i: number) => bytes.push(...values[i % values.length]!);
  if (type === 4) {
    [[100, 100], [300, 100], [300, 300], [100, 100], [300, 300], [100, 300]].forEach(([x, y], i) => {
      bytes.push(0);
      point(x!, y!);
      value(i);
    });
  } else if (type === 5) {
    [[100, 100], [300, 100], [100, 300], [300, 300]].forEach(([x, y], i) => {
      point(x!, y!);
      value(i);
    });
  } else {
    // The twelve control points, round the square from its lower-left corner, then the four corner colours.
    bytes.push(0);
    for (const [x, y] of [
      [100, 100], [100, 167], [100, 233], [100, 300], [167, 300], [233, 300], [300, 300], [300, 233], [300, 167], [300, 100], [233, 100], [167, 100],
    ]) point(x!, y!);
    for (let i = 0; i < 4; i++) value(i);
  }
  const dict: Record<string, unknown> = {
    ShadingType: type, BitsPerCoordinate: 16, BitsPerComponent: 8, ...(type === 5 ? { VerticesPerRow: 2 } : { BitsPerFlag: 8 }),
    ColorSpace: 'DeviceGray', Decode: [0, 600, 0, 800, 0, 1], ...extra,
  };
  for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
  return stream(doc, new Uint8Array(bytes), dict);
};
/** The square filled with a pattern whose shading is the one `shading` gives. */
export const shadingPatternCase = (shading: (doc: PDFDocument) => unknown): ColourCase => (doc) => ({
  content: `/Pattern cs /P0 scn ${FILL_SQUARE}`, resources: { Pattern: { P0: { Type: 'Pattern', PatternType: 2, Shading: shading(doc) } } },
});
/** The square painted with `sh` and the shading `shading` gives. */
export const shadingCase = (shading: (doc: PDFDocument) => unknown): ColourCase => (doc) =>
  ({ content: SHADE_SQUARE, resources: { Shading: { Sh0: shading(doc) } } });

// ---- ICC profiles

const fixed = (value: number) => Math.round(value * 65536);

function tagData(type: string, body: number[]): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  out.set([...type].map((c) => c.charCodeAt(0)));
  out.set(body, 8);
  return out;
}
const u16 = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const u32 = (value: number) => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
export const xyzTag = (x: number, y: number, z: number) => tagData('XYZ ', [...u32(fixed(x)), ...u32(fixed(y)), ...u32(fixed(z))]);
/** A `curv` tag: a gamma (one number) or a table of values 0..1. */
export const curveTag = (curve: number | number[]) => (typeof curve === 'number'
  ? tagData('curv', [...u32(1), ...u16(Math.round(curve * 256))])
  : tagData('curv', [...u32(curve.length), ...curve.flatMap((v) => u16(Math.round(v * 65535)))]));

/** An ICC profile of the tags given, in order; tags that are one array share its bytes. */
export function profile(space: string, connection: string, deviceClass: string, tags: Array<[string, Uint8Array]>): Uint8Array {
  const table = 128 + 4 + 12 * tags.length;
  const offsets = new Map<Uint8Array, number>();
  let size = table;
  for (const [, data] of tags) {
    if (offsets.has(data)) continue;
    offsets.set(data, size);
    size += Math.ceil(data.length / 4) * 4;
  }
  const out = new Uint8Array(size);
  const text = (at: number, value: string) => out.set([...value].map((c) => c.charCodeAt(0)), at);
  out.set(u32(size), 0);
  out.set([0x02, 0x10, 0, 0], 8);
  text(12, deviceClass);
  text(16, space);
  text(20, connection);
  text(36, 'acsp');
  // The D50 illuminant.
  out.set([...u32(fixed(0.9642)), ...u32(fixed(1)), ...u32(fixed(0.8249))], 68);
  out.set(u32(tags.length), 128);
  tags.forEach(([name, data], i) => {
    text(132 + 12 * i, name);
    out.set([...u32(offsets.get(data)!), ...u32(data.length)], 136 + 12 * i);
    out.set(data, offsets.get(data)!);
  });
  return out;
}

const WHITE = xyzTag(0.9642, 1, 0.8249);
/** The sRGB primaries as an ICC profile holds them. */
const SRGB_PRIMARIES = { r: [0.4361, 0.2225, 0.0139], g: [0.3851, 0.7169, 0.0971], b: [0.1431, 0.0606, 0.7141] };

/** Tone curves for the profiles below: a gamma, or a table. */
export const TONE = {
  gamma22: 2.2,
  /** White at 0, black at 1: what turns ink into paper. */
  reversed: [1, 0],
  /** Black up to the midpoint, white after it. */
  threshold: [...Array<number>(128).fill(0), ...Array<number>(128).fill(1)],
  /** Black to the midpoint, then a steep rise. */
  flat: [...Array<number>(128).fill(0), ...Array.from({ length: 128 }, (_, i) => (i / 127) ** 2.2)],
} as const;

/** A gray (/N 1) profile that is one tone curve. */
export const grayProfile = (curve: number | readonly number[] = TONE.gamma22): Uint8Array =>
  profile('GRAY', 'XYZ ', 'mntr', [['wtpt', WHITE], ['kTRC', curveTag(curve as number | number[])]]);

/** An RGB (/N 3) matrix profile: one tone curve for all three components, and the primaries (sRGB's by default). */
export function rgbProfile(curve: number | readonly number[] = TONE.gamma22, primaries: { r: number[]; g: number[]; b: number[] } = SRGB_PRIMARIES): Uint8Array {
  const tone = curveTag(curve as number | number[]);
  const [r, g, b] = [primaries.r, primaries.g, primaries.b].map((p) => xyzTag(p[0]!, p[1]!, p[2]!));
  return profile('RGB ', 'XYZ ', 'mntr', [['wtpt', WHITE], ['rXYZ', r!], ['gXYZ', g!], ['bXYZ', b!], ['rTRC', tone], ['gTRC', tone], ['bTRC', tone]]);
}
/** sRGB's primaries with red and green exchanged. */
export const SWAPPED_PRIMARIES = { r: SRGB_PRIMARIES.g, g: SRGB_PRIMARIES.r, b: SRGB_PRIMARIES.b };

/**
 * A CMYK (/N 4) profile: a two-point `lut8` table to Lab, with the
 * lightness (0 to 100) `lightness` gives at each corner of the ink cube.
 */
export function cmykProfile(lightness: (c: number, m: number, y: number, k: number) => number = (c, m, y, k) => (k ? 15 : 100 - 25 * (c + m + y))): Uint8Array {
  const identity = Array.from({ length: 256 }, (_, i) => i);
  const body = [
    4, 3, 2, 0,
    ...[1, 0, 0, 0, 1, 0, 0, 0, 1].flatMap((v) => u32(fixed(v))),
    ...identity, ...identity, ...identity, ...identity,
  ];
  for (let corner = 0; corner < 16; corner++) {
    const [c, m, y, k] = [(corner >> 3) & 1, (corner >> 2) & 1, (corner >> 1) & 1, corner & 1];
    body.push(Math.round((Math.max(0, Math.min(100, lightness(c, m, y, k))) / 100) * 255), 128, 128);
  }
  body.push(...identity, ...identity, ...identity);
  return profile('CMYK', 'Lab ', 'prtr', [['wtpt', WHITE], ['A2B0', tagData('mft1', body)]]);
}

/** An `[/ICCBased profile]` colour space of `components` components. */
export const iccBased = (doc: PDFDocument, data: Uint8Array, components: number, extra: Record<string, unknown> = {}) =>
  ['ICCBased', stream(doc, data, { N: components, ...extra })];
