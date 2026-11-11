/**
 * Test fixtures: patterns, forms, shadings, functions, soft masks and
 * operators that pdf.js (the signer's view) and PDFium (Chrome, Edge) read
 * differently when they are malformed. Each is one 600x800 page built from a
 * content stream and its resources; where a fixture inks something, it is
 * the square `100 100 200 200 re` (GRAPHICS_SQUARE_REGION in page pixels).
 *
 * Every divergence these stand for was rendered with pdf.js 4.10.38 and
 * with PDFium (pypdfium2); only the pdf.js side can be rendered in tests.
 */
import { PDFDocument, PDFName, PDFNumber, type PDFRef } from 'pdf-lib';
import { boxTextFont } from './font-programs';

/** The square `100 100 200 200 re` of a 600x800 page, in page pixels (origin top-left). */
export const GRAPHICS_SQUARE_REGION = { x: 100, y: 500, width: 200, height: 200 };

/** Paints the square black, or white. */
export const BLACK_SQUARE = '0 g 100 100 200 200 re f';
export const WHITE_SQUARE = '1 g 100 100 200 200 re f';

export interface Scene {
  content: string;
  resources: Record<string, unknown>;
}

/** A stream object holding `content`, with `dict`. */
export const streamOf = (doc: PDFDocument, content: string | Uint8Array, dict: Record<string, unknown> = {}): PDFRef =>
  doc.context.register(doc.context.stream(content, dict as never));

/** A number as an indirect object, for an array entry given by reference. */
export const numberRef = (doc: PDFDocument, value: number): PDFRef => doc.context.register(PDFNumber.of(value));

/** A dictionary or array as an indirect object. */
export const objectRef = (doc: PDFDocument, value: unknown): PDFRef => doc.context.register(doc.context.obj(value as never));

/** One 600x800 page running the scene `build` returns. */
export async function scenePdf(build: (doc: PDFDocument) => Scene): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const { content, resources } = build(doc);
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Contents'), streamOf(doc, content));
  page.node.set(PDFName.of('Resources'), doc.context.obj(resources as never));
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}

/** A Form XObject the size of the page; `extra` replaces or adds entries (`undefined` removes one). */
export function formOf(doc: PDFDocument, content: string, extra: Record<string, unknown> = {}): PDFRef {
  const dict: Record<string, unknown> = { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], ...extra };
  for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
  return streamOf(doc, content, dict);
}

/**
 * A coloured tiling pattern whose one 200x200 cell, placed on the square,
 * runs `cell`; `over` replaces or adds entries (`undefined` removes one).
 */
export function tilingOf(doc: PDFDocument, cell: string, over: Record<string, unknown> = {}): PDFRef {
  const dict: Record<string, unknown> = {
    Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 200, 200],
    XStep: 400, YStep: 400, Matrix: [1, 0, 0, 1, 100, 100], Resources: {}, ...over,
  };
  for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
  return streamOf(doc, cell, dict);
}

/** The square filled with pattern `pattern`, over `under` (the black square unless given). */
export const patternFill = (pattern: unknown, under = BLACK_SQUARE, resources: Record<string, unknown> = {}): Scene => ({
  content: `${under} /Pattern cs /P1 scn 100 100 200 200 re f`,
  resources: { ...resources, Pattern: { P1: pattern } },
});

/** An exponential (Type 2) function from black to white; `over` replaces or adds entries (`undefined` removes one). */
export function exponential(over: Record<string, unknown> = {}): Record<string, unknown> {
  const dict: Record<string, unknown> = { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1, ...over };
  for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
  return dict;
}

/**
 * An axial shading in DeviceGray across the square (x 100 to 300), extended
 * both ways, black on the left and white on the right unless `over` says
 * otherwise (`undefined` removes an entry).
 */
export function axialShading(over: Record<string, unknown> = {}): Record<string, unknown> {
  const dict: Record<string, unknown> = {
    ShadingType: 2, ColorSpace: 'DeviceGray', Coords: [100, 0, 300, 0], Extend: [true, true], Function: exponential(), ...over,
  };
  for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
  return dict;
}

/** The page painted with shading `shading`. */
export const shadingFill = (shading: unknown): Scene => ({ content: '/Sh0 sh', resources: { Shading: { Sh0: shading } } });

/** Helvetica, not embedded. */
export const helvetica = (doc: PDFDocument): PDFRef =>
  objectRef(doc, { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });

/**
 * An embedded font whose every letter is one rectangle, for text shown in a
 * clipping mode: such text must be in a font pdf.js has outlines for
 * (pdfjs-font-check.ts), which a Helvetica that is not embedded is not.
 */
export const clipFont = (doc: PDFDocument): PDFRef => boxTextFont(doc, [100, 0, 500, 400]);

/**
 * A Type3 font whose glyph `a` runs `glyph`; `over` replaces or adds
 * entries (`undefined` removes one).
 */
export function type3Font(doc: PDFDocument, glyph: string, over: Record<string, unknown> = {}): PDFRef {
  const dict: Record<string, unknown> = {
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: { a: streamOf(doc, glyph) }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] },
    FirstChar: 97, LastChar: 97, Widths: [0], Resources: {}, ...over,
  };
  for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
  return objectRef(doc, dict);
}

/**
 * An ExtGState whose luminosity soft mask's /G runs `group` (a form with a
 * DeviceGray transparency group; `extra` adds to its dictionary).
 */
export const softMaskState = (doc: PDFDocument, group: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  Type: 'ExtGState',
  SMask: { Type: 'Mask', S: 'Luminosity', G: formOf(doc, group, { Group: { S: 'Transparency', CS: 'DeviceGray' }, ...extra }) },
});

/** A soft mask's /G that lets everything through. */
export const MASK_ALL = '1 g 0 0 600 800 re f';
