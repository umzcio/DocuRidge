import { describe, expect, it } from 'vitest';
import { PDFBool, PDFDocument, PDFName, PDFNull, PDFString } from 'pdf-lib';
import { ResourceDrawError, assertResourcesDrawAlike } from './resource-check';
import { axialShading, exponential, formOf, numberRef, objectRef, streamOf, tilingOf, type3Font } from './__fixtures__/graphics-pdf';

type Build = (doc: PDFDocument) => Record<string, unknown>;

/** What `assertResourcesDrawAlike` says of a page whose resources are `build`'s: 'ok', or the refusal's message. */
async function verdict(build: Build): Promise<string> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Resources'), doc.context.obj(build(doc) as never));
  try {
    assertResourcesDrawAlike(doc);
  } catch (err) {
    if (err instanceof ResourceDrawError) return err.message;
    throw err;
  }
  return 'ok';
}

/** Malformed spellings of an array of numbers, `good` first. */
function spellings(doc: PDFDocument, good: number[]): Record<string, unknown> {
  const last = good.length - 1;
  const withLast = (value: unknown) => good.map((n, i) => (i === last ? value : n));
  return {
    good,
    'one short': good.slice(0, -1),
    'one long': [...good, 0],
    'a name first': good.map((n, i) => (i === 0 ? 'x' : n)),
    'a name last': withLast('x'),
    'a boolean': withLast(PDFBool.True),
    'a string': withLast(PDFString.of('1')),
    'a null': withLast(PDFNull),
    'an array inside': withLast([good[last]]),
    'an entry by reference': withLast(numberRef(doc, good[last]!)),
    'the array by reference': objectRef(doc, good),
    'a number, not an array': 1,
    'a name, not an array': 'x',
    empty: [],
  };
}
const SPELLINGS = [
  'good', 'one short', 'one long', 'a name first', 'a name last', 'a boolean', 'a string', 'a null', 'an array inside',
  'an entry by reference', 'the array by reference', 'a number, not an array', 'a name, not an array', 'empty',
];
/** The spellings both viewers read as the numbers meant. */
const READ_ALIKE = new Set(['good', 'the array by reference']);
const spelled = (doc: PDFDocument, good: number[], spelling: string) => spellings(doc, good)[spelling];

describe('geometry arrays: patterns', () => {
  // pdf.js takes the identity for any /Matrix that is not six numbers;
  // PDFium reads each entry, a non-number as 0.
  it.each(SPELLINGS)('a tiling pattern\'s /Matrix: %s', async (spelling) => {
    const result = await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', { Matrix: spelled(doc, [1, 0, 0, 1, 100, 100], spelling) }) } }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A pattern\'s /Matrix is not six numbers');
  });

  it.each(SPELLINGS)('a shading pattern\'s /Matrix: %s', async (spelling) => {
    const result = await verdict((doc) => ({
      Pattern: { P1: objectRef(doc, { Type: 'Pattern', PatternType: 2, Matrix: spelled(doc, [1, 0, 0, 1, 100, 0], spelling), Shading: axialShading() }) },
    }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A pattern\'s /Matrix is not six numbers');
  });

  it('accepts a pattern with no /Matrix, which both read as the identity', async () => {
    expect(await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', { Matrix: undefined }) } }))).toBe('ok');
  });

  // pdf.js drops a tiling pattern whose /BBox is not four numbers with some
  // area, and paints with the colour set before; PDFium tiles what it reads.
  it.each(SPELLINGS)('a tiling pattern\'s /BBox: %s', async (spelling) => {
    const result = await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', { BBox: spelled(doc, [0, 0, 200, 200], spelling) }) } }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A tiling pattern\'s /BBox is not four numbers, the lower-left corner first, with some area');
  });

  it.each([
    ['missing', undefined],
    ['of no width', [0, 0, 0, 200]],
    ['of no height', [0, 50, 200, 50]],
    ['with its corners reversed, which PDFium tiles otherwise', [200, 200, 0, 0]],
  ])('refuses a tiling pattern\'s /BBox %s', async (_name, box) => {
    expect(await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', { BBox: box }) } }))).toMatch(/^A tiling pattern's \/BBox/);
  });

  it.each<[string, (doc: PDFDocument) => unknown, boolean]>([
    ['a number', () => 400, true],
    ['a negative number', () => -400, true],
    ['a fraction', () => 400.5, true],
    ['a name', () => 'a', false],
    ['a boolean', () => PDFBool.True, false],
    ['a string', () => PDFString.of('400'), false],
    ['an array', () => [400], false],
    ['0, where pdf.js cannot paint', () => 0, false],
    ['a number by reference', (doc) => numberRef(doc, 400), false],
    ['missing', () => undefined, false],
  ])('a tiling pattern\'s /XStep and /YStep: %s', async (_name, value, accepted) => {
    for (const key of ['XStep', 'YStep']) {
      const result = await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', { [key]: value(doc) }) } }));
      expect(result).toBe(accepted ? 'ok' : `A tiling pattern's /${key} is not a direct number other than 0`);
    }
  });

  // pdf.js drops a pattern whose /TilingType is not an integer; PDFium never reads it.
  it.each<[string, (doc: PDFDocument) => unknown, boolean]>([
    ['1', () => 1, true],
    ['3', () => 3, true],
    ['0, which both draw', () => 0, true],
    ['a name', () => 'a', false],
    ['1.5', () => 1.5, false],
    ['a string', () => PDFString.of('1'), false],
    ['an integer by reference', (doc) => numberRef(doc, 1), false],
    ['missing', () => undefined, false],
  ])('a tiling pattern\'s /TilingType: %s', async (_name, value, accepted) => {
    const result = await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', { TilingType: value(doc) }) } }));
    expect(result).toBe(accepted ? 'ok' : 'A tiling pattern\'s /TilingType is not a direct integer');
  });

  // A matrix with no inverse paints nothing in pdf.js (the canvas cannot
  // turn it around); PDFium paints a shading through it all the same, and
  // tiles through one that is nearly so with gaps pdf.js does not leave.
  it.each<[string, number[], string]>([
    ['all zeros', [0, 0, 0, 0, 0, 0], 'inverse'],
    ['one row of zeros', [1, 0, 0, 0, 0, 0], 'inverse'],
    ['two rows alike', [1, 2, 2, 4, 0, 0], 'inverse'],
    ['two rows alike but for what a float drops', [1, 2, 2, 4.0000001, 0, 0], 'inverse'],
    ['two rows a thousandth of a turn apart', [1, 2, 2, 4.001, 0, 0], 'inverse'],
    ['a scale too small for a float', [1e-39, 0, 0, 1e-39, 0, 0], 'inverse'],
    ['a scale of a thousand million', [1e9, 0, 0, 1e9, 0, 0], 'far'],
    ['a move of ten thousand million', [1, 0, 0, 1, 1e10, 0], 'far'],
    // A float steps by a half out here, and the two put a gradient's hard edge four pixels apart.
    ['a move of five million', [3.75, 0, 0, -3.75, -5000000, 0], 'far'],
    ['a move of seventeen million up, as Firefox prints a plan 120 metres across in UTM', [3.75, 0, 0, 3.75, -1616199, 17179168], 'far'],
  ])('refuses a shading pattern\'s /Matrix of %s', async (_name, matrix, why) => {
    const result = await verdict((doc) => ({ Pattern: { P1: objectRef(doc, { Type: 'Pattern', PatternType: 2, Matrix: matrix, Shading: axialShading() }) } }));
    expect(result).toBe(why === 'inverse' ? 'A pattern\'s /Matrix has no inverse, or next to none' : 'A pattern\'s /Matrix scales or moves further than viewers follow alike');
  });

  it.each<[string, number[]]>([
    ['a turn', [0.866, 0.5, -0.5, 0.866, 100, 100]],
    ['a flip', [1, 0, 0, -1, 0, 800]],
    ['a shear', [1, 0, 0.5, 1, 0, 0]],
    ['a scale of a thousandth', [0.001, 0, 0, 0.001, 0, 0]],
    ['a scale of ten thousand', [10000, 0, 0, 10000, 0, 0]],
    // Chrome, Firefox and cairo write an SVG's gradient in the SVG's own units: a plan in national grid metres.
    ['a move of two million, as Chrome prints a plan in map coordinates', [3.75, 0, 0, -3.75, -1987907.3, -675891]],
    ['a move of four million', [1, 0, 0, 1, 4000000, -4000000]],
    ['unlike scales', [100, 0, 0, 0.01, 0, 0]],
  ])('accepts a pattern\'s /Matrix of %s', async (_name, matrix) => {
    expect(await verdict((doc) => ({ Pattern: { P1: objectRef(doc, { Type: 'Pattern', PatternType: 2, Matrix: matrix, Shading: axialShading() }) } }))).toBe('ok');
    // The same matrix on a tiling pattern, whose cell is sized to stay within what both tile.
    const side = 100 / Math.hypot(matrix[0]!, matrix[1]!);
    const cell = { BBox: [0, 0, side, side], XStep: side, YStep: side, Matrix: matrix };
    expect(await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', cell) } }))).toBe('ok');
  });

  it('refuses a tiling pattern whose /Matrix all but folds the cell flat, which PDFium tiles with gaps', async () => {
    const skewed = (matrix: number[]) => verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', { Matrix: matrix }) } }));
    expect(await skewed([1, 2, 2, 4.1, 0, 0])).toBe('A pattern\'s /Matrix has no inverse, or next to none');
    expect(await skewed([1, 2, 2, 5, 0, 0])).toBe('A pattern\'s /Matrix has no inverse, or next to none');
    expect(await skewed([1, 2, 0, 1, 0, 0])).toBe('ok');
  });

  // PDFium paints no pattern whose cell, as drawn, is more pixels than an
  // integer counts, nor one whose steps are next to nothing; pdf.js paints
  // both, or never finishes. What they come to on the page is measured
  // where the content is followed (pdfjs-paint-check.ts); these are the
  // bounds no matrix a pattern is set through makes good.
  it.each<[string, Record<string, unknown>, boolean]>([
    ['a cell the size of a poster', { BBox: [0, 0, 5000, 8000], XStep: 5000, YStep: 8000 }, true],
    ['a cell a tenth of a point across', { BBox: [0, 0, 0.1, 0.1], XStep: 0.1, YStep: 0.1 }, true],
    ['a cell of 49 units enlarged 980 times, as Ghostscript writes one for a form it draws at a tenth', { BBox: [-36.7, -11, 12.3, 61], XStep: 51, YStep: 74, Matrix: [980, 0, 0, 10, 510, 2930] }, true],
    ['a /BBox of a thousand million', { BBox: [0, 0, 1e9, 1e9] }, false],
    ['a /BBox of ten million', { BBox: [0, 0, 1e7, 200] }, false],
    ['a /BBox of 200 enlarged 10000 times', { Matrix: [10000, 0, 0, 10000, 0, 0] }, false],
    ['steps of a hundred-thousandth', { XStep: 0.00001, YStep: 0.00001 }, false],
    ['a step of 400 shrunk ten million times', { Matrix: [1e-7, 0, 0, 1e-7, 0, 0] }, false],
    ['a negative step of a hundred-thousandth', { XStep: -0.00001 }, false],
  ])('a tiling pattern with %s', async (_name, over, accepted) => {
    const result = await verdict((doc) => ({ Pattern: { P1: tilingOf(doc, '', over) } }));
    expect(result).toBe(accepted ? 'ok' : 'A tiling pattern\'s cell is larger, or its steps smaller, than viewers tile alike');
  });

  it('finds a pattern in a form\'s own resources', async () => {
    const result = await verdict((doc) => ({
      XObject: { F1: formOf(doc, '', { Resources: { Pattern: { P1: tilingOf(doc, '', { Matrix: ['x', 0, 0, 1, 0, 0] }) } } }) },
    }));
    expect(result).toBe('A pattern\'s /Matrix is not six numbers');
  });
});

describe('geometry arrays: Form XObjects', () => {
  // pdf.js clips to no box at all unless /BBox is four numbers; PDFium
  // clips to the box it reads, zeros for what is missing.
  it.each(SPELLINGS)('a form\'s /BBox: %s', async (spelling) => {
    const result = await verdict((doc) => ({ XObject: { F1: formOf(doc, '', { BBox: spelled(doc, [0, 0, 600, 800], spelling) }) } }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A Form XObject\'s /BBox is not four numbers');
  });

  it.each(SPELLINGS)('a form\'s /Matrix: %s', async (spelling) => {
    const result = await verdict((doc) => ({ XObject: { F1: formOf(doc, '', { Matrix: spelled(doc, [1, 0, 0, 1, 0, 0], spelling) }) } }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A Form XObject\'s /Matrix is not six numbers');
  });

  it.each([
    ['no /BBox, as some producers write (both then clip nothing)', { BBox: undefined }],
    ['a /BBox with its corners reversed, which both reorder', { BBox: [600, 800, 0, 0] }],
    ['a /BBox of no area, which both clip everything to', { BBox: [0, 0, 0, 800] }],
    ['a /Group and a /BBox', { Group: { S: 'Transparency' } }],
  ])('accepts a form with %s', async (_name, extra) => {
    expect(await verdict((doc) => ({ XObject: { F1: formOf(doc, '', extra) } }))).toBe('ok');
  });

  it('refuses a form with a /Group and no /BBox, which pdf.js\'s canvas throws on', async () => {
    const result = await verdict((doc) => ({ XObject: { F1: formOf(doc, '', { BBox: undefined, Group: { S: 'Transparency' } }) } }));
    expect(result).toBe('A Form XObject with a /Group has no /BBox');
  });

  it('holds a soft mask\'s /G, and a form only another form lists, to the same', async () => {
    const mask = (extra: Record<string, unknown>): Build => (doc) => ({
      ExtGState: { GS0: { Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: formOf(doc, '', { Group: { S: 'Transparency' }, ...extra }) } } },
    });
    expect(await verdict(mask({}))).toBe('ok');
    expect(await verdict(mask({ BBox: [0, 0, 600, 'x'] }))).toBe('A Form XObject\'s /BBox is not four numbers');
    expect(await verdict(mask({ BBox: undefined }))).toBe('A Form XObject with a /Group has no /BBox');
    const nested: Build = (doc) => ({
      XObject: { F1: formOf(doc, '', { Resources: { XObject: { F2: formOf(doc, '', { Matrix: [1, 0, 0, 'y', 0, 0] }) } } }) },
    });
    expect(await verdict(nested)).toBe('A Form XObject\'s /Matrix is not six numbers');
  });
});

describe('geometry arrays: shadings', () => {
  it.each(SPELLINGS)('a shading\'s /BBox: %s', async (spelling) => {
    const result = await verdict((doc) => ({ Shading: { Sh0: axialShading({ BBox: spelled(doc, [100, 100, 300, 300], spelling) }) } }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A shading\'s /BBox is not four numbers');
  });

  // pdf.js paints a placeholder for an axial or radial shading whose
  // /Coords is not its four or six numbers; PDFium paints what it reads.
  it.each(SPELLINGS)('an axial shading\'s /Coords: %s', async (spelling) => {
    const result = await verdict((doc) => ({ Shading: { Sh0: axialShading({ Coords: spelled(doc, [100, 0, 300, 0], spelling) }) } }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A shading\'s /Coords is not the four numbers an axial shading takes, or the six a radial one does');
  });

  it.each(SPELLINGS)('a radial shading\'s /Coords: %s', async (spelling) => {
    const result = await verdict((doc) => ({
      Shading: { Sh0: axialShading({ ShadingType: 3, Coords: spelled(doc, [200, 200, 0, 200, 200, 100], spelling) }) },
    }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A shading\'s /Coords is not the four numbers an axial shading takes, or the six a radial one does');
  });

  it('refuses an axial shading with no /Coords, and one given a radial shading\'s six', async () => {
    expect(await verdict(() => ({ Shading: { Sh0: axialShading({ Coords: undefined }) } }))).toMatch(/\/Coords/);
    expect(await verdict(() => ({ Shading: { Sh0: axialShading({ Coords: [200, 200, 0, 200, 200, 100] }) } }))).toMatch(/\/Coords/);
  });

  it('leaves the /Coords of a mesh shading, which has none, alone', async () => {
    const mesh: Build = (doc) => ({
      Shading: { Sh0: streamOf(doc, '', { ShadingType: 4, ColorSpace: 'DeviceGray', BitsPerCoordinate: 8, BitsPerComponent: 8, BitsPerFlag: 8, Decode: [0, 1, 0, 1, 0, 1] }) },
    });
    expect(await verdict(mesh)).toBe('ok');
  });

  // pdf.js never clamps a Type 2 function's input to its /Domain; PDFium does
  // (the rule is colour-check.ts's, which holds any function's /Domain to it).
  it.each<[string, Record<string, unknown>, boolean]>([
    ['the default over a function of 0 to 1', {}, true],
    ['0 to 2 over a function of 0 to 2', { Domain: [0, 2], Function: exponential({ Domain: [0, 2] }) }, true],
    ['0 to 2 over a function of 0 to 1', { Domain: [0, 2] }, false],
    ['-1 to 1 over a function of 0 to 1', { Domain: [-1, 1] }, false],
    ['0 to 2 over an array of functions, one of 0 to 1', { Domain: [0, 2], Function: [exponential({ Domain: [0, 2] }), exponential()] }, false],
  ])('a shading\'s /Domain: %s', async (_name, over, accepted) => {
    const result = await verdict(() => ({ Shading: { Sh0: axialShading(over) } }));
    expect(result).toBe(accepted ? 'ok' : 'A shading\'s /Domain runs past its function\'s');
  });
});

describe('geometry arrays: functions', () => {
  /** A function as a colour space's tint transform, where only the function's own rules apply. */
  const tinting = (fn: (doc: PDFDocument) => unknown): Build => (doc) => ({ ColorSpace: { CS0: ['Separation', 'Spot', 'DeviceGray', fn(doc)] } });

  // PDFium needs a Type 2 function's /Domain and clamps the input to it; pdf.js never reads it.
  it.each<[string, unknown, boolean]>([
    ['0 to 1', [0, 1], true],
    ['-1 to 2', [-1, 2], true],
    ['missing', undefined, false],
    ['0 to 0.2, which PDFium clamps to', [0, 0.2], false],
    ['reversed', [1, 0], false],
    ['one number', [0], false],
    ['four numbers', [0, 1, 0, 1], false],
    ['a name for a number', [0, 'x'], false],
    ['not an array', 1, false],
  ])('a Type 2 function\'s /Domain: %s', async (_name, domain, accepted) => {
    const result = await verdict(tinting(() => exponential({ Domain: domain })));
    expect(result).toBe(accepted ? 'ok' : 'A Type 2 function\'s /Domain is not two numbers that take in 0 to 1');
  });

  it.each<[string, (doc: PDFDocument) => unknown, boolean]>([
    ['1', () => 1, true],
    ['0', () => 0, true],
    ['2.2', () => 2.2, true],
    ['missing, where PDFium has no function and pdf.js draws', () => undefined, false],
    ['a name', () => 'a', false],
    ['negative', () => -1, false],
    ['by reference, which PDFium does not follow', (doc) => numberRef(doc, 1), false],
  ])('a Type 2 function\'s /N: %s', async (_name, exponent, accepted) => {
    const result = await verdict(tinting((doc) => exponential({ N: exponent(doc) })));
    expect(result).toBe(accepted ? 'ok' : 'A Type 2 function\'s /N is not a direct number of 0 or more');
  });

  // pdf.js coerces each entry and counts none; PDFium counts /C0 for the number of results.
  it.each<[string, Record<string, unknown>, boolean]>([
    ['one number each', { C0: [0], C1: [1] }, true],
    ['three numbers each', { C0: [0, 0, 0], C1: [1, 1, 1] }, true],
    ['neither, the defaults', { C0: undefined, C1: undefined }, true],
    ['/C0 alone, one number', { C1: undefined }, true],
    ['/C0 alone, two numbers', { C0: [0, 0], C1: undefined }, false],
    ['/C0 of two numbers, /C1 of one', { C0: [0, 0] }, false],
    ['/C0 of one number, /C1 of two', { C1: [1, 1] }, false],
    ['an empty /C0', { C0: [] }, false],
    ['a name in /C0', { C0: ['x'] }, false],
    ['a string in /C1', { C1: [PDFString.of('1')] }, false],
    ['/C0 a number, not an array', { C0: 0 }, false],
  ])('a Type 2 function\'s /C0 and /C1: %s', async (_name, over, accepted) => {
    const result = await verdict(tinting(() => exponential(over)));
    expect(result).toBe(accepted ? 'ok' : 'A Type 2 function\'s /C0 and /C1 are not numbers, as many in each');
  });

  // PDFium clamps a Type 2 function's results to /Range, and counts them by it; pdf.js never reads it.
  it.each<[string, Record<string, unknown>, 'ok' | 'pairs' | 'holds']>([
    ['0 to 1 around 0 and 1', { Range: [0, 1] }, 'ok'],
    ['-1 to 2', { Range: [-1, 2] }, 'ok'],
    ['a pair for each of three results', { C0: [0, 0, 0], C1: [1, 0.5, 0], Range: [0, 1, 0, 1, 0, 1] }, 'ok'],
    // Ghostscript writes the black of a /Separation it converts to PDF/X so: [0 0.957051 1.00021 0], beside 0 to 1.
    ['0 to 1 around a /C0 a rounding past it, as Ghostscript writes one', { C0: [1.00021], C1: [0], Range: [0, 1] }, 'ok'],
    ['0 to 1 around a /C1 a hundredth past it', { C1: [1.01], Range: [0, 1] }, 'holds'],
    // And a negative amount of an ink for a spot colour it converts to CMYK, which only PDFium clamps away.
    ['0 to 1 around a /C0 far below it, as Ghostscript also writes one', { C0: [-0.666056], C1: [0], Range: [0, 1] }, 'holds'],
    ['0 to 0.2, which PDFium clamps to', { Range: [0, 0.2] }, 'holds'],
    // Run to 5 by a stitching function or a shading, it gives 1 where the clamp leaves 0.2 (pdf.js white, PDFium dark).
    ['0 to 0.2 around both, under a /Domain that runs the function to 5', { Domain: [0, 5], C0: [0], C1: [0.2], Range: [0, 0.2] }, 'holds'],
    ['0 to 1 around all a /Domain of 0 to 5 gives', { Domain: [0, 5], C0: [0], C1: [0.2], Range: [0, 1] }, 'ok'],
    ['reversed', { Range: [1, 0] }, 'pairs'],
    ['two pairs for one result', { Range: [0, 1, 0, 1] }, 'pairs'],
    ['a name for a number', { Range: [0, 'x'] }, 'pairs'],
    ['empty', { Range: [] }, 'pairs'],
  ])('a Type 2 function\'s /Range: %s', async (_name, over, expected) => {
    const messages = {
      ok: 'ok',
      pairs: 'A Type 2 function\'s /Range is not a pair of numbers, in order, for each of its /C0 and /C1',
      holds: 'A Type 2 function\'s /Range does not hold the values it gives between its /C0 and /C1',
    };
    expect(await verdict(tinting(() => exponential(over)))).toBe(messages[expected]);
  });

  const stitching = (over: Record<string, unknown> = {}) => {
    const dict: Record<string, unknown> = {
      FunctionType: 3, Domain: [0, 1], Functions: [exponential({ C1: [0] }), exponential({ C0: [1] })], Bounds: [0.5], Encode: [0, 1, 0, 1], ...over,
    };
    for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
    return dict;
  };

  it.each<[string, Record<string, unknown>, string]>([
    ['two functions, one bound, two pairs', {}, 'ok'],
    ['one function, no bound, one pair', { Functions: [exponential()], Bounds: [], Encode: [0, 1] }, 'ok'],
    ['a pair run backwards', { Encode: [1, 0, 0, 1] }, 'ok'],
    ['bounds outside the domain, which both read alike', { Bounds: [1.5] }, 'ok'],
    ['no /Bounds', { Bounds: undefined }, 'fit'],
    ['a bound too many, for which pdf.js has no function', { Bounds: [0.3, 0.6] }, 'fit'],
    ['no bound for two functions', { Bounds: [] }, 'fit'],
    ['a name for a bound', { Bounds: ['x'] }, 'fit'],
    ['no /Encode', { Encode: undefined }, 'fit'],
    ['a pair short', { Encode: [0, 1, 0] }, 'fit'],
    ['a pair too many', { Encode: [0, 1, 0, 1, 0, 1] }, 'fit'],
    ['a name in /Encode', { Encode: [0, 1, 0, 'x'] }, 'fit'],
    ['no /Functions', { Functions: [] }, 'fit'],
    ['a /Domain of four numbers', { Domain: [0, 1, 0, 1] }, 'domain'],
    ['a /Domain reversed', { Domain: [1, 0] }, 'domain'],
    ['no /Domain', { Domain: undefined }, 'domain'],
    ['an /Encode that runs a Type 2 function past its /Domain, where PDFium alone clamps', { Encode: [0, 9, 0, 1] }, 'encode'],
    ['a /Range that holds what its functions give', { Range: [0, 1] }, 'ok'],
    ['a /Range a rounding short of it', { Range: [0, 0.9999] }, 'ok'],
    // pdf.js (255, 255, 255), PDFium (51, 51, 51): only PDFium clamps a stitching function's result.
    ['a /Range of 0 to 0.2, which PDFium clamps to', { Range: [0, 0.2] }, 'range'],
    ['a /Range of two pairs for one result', { Range: [0, 1, 0, 1] }, 'range'],
    ['a /Range reversed', { Range: [1, 0] }, 'range'],
    ['a /Range short of what a function it runs to 5 gives', {
      Functions: [exponential({ Domain: [0, 5], C1: [0.5] })], Bounds: [], Encode: [0, 5], Range: [0, 1],
    }, 'range'],
    ['functions of one result and of three', { Functions: [exponential(), exponential({ C0: [0, 0, 0], C1: [1, 1, 1] })] }, 'parts'],
  ])('a Type 3 function with %s', async (_name, over, expected) => {
    const messages: Record<string, string> = {
      ok: 'ok',
      fit: 'A Type 3 function\'s /Bounds and /Encode do not fit its /Functions',
      domain: 'A Type 3 function\'s /Domain is not two numbers in order',
      encode: 'A Type 3 function\'s /Encode reaches outside the /Domain of a function it runs',
      range: 'A Type 3 function\'s /Range does not hold the values its functions give',
      parts: 'A Type 3 function runs functions that do not each take one value and give as many as each other',
    };
    // As a shading's function: these two parts jump at their bound, which a tint transform may not.
    expect(await verdict(() => ({ Shading: { Sh0: axialShading({ Function: stitching(over) }) } }))).toBe(messages[expected]);
  });

  // pdf.js compares the input with /Bounds as a double, PDFium as a float:
  // a tint a float's rounding from a bound is one part to the signer and
  // the next in Chrome.
  describe('a function that jumps between inputs a float cannot tell apart', () => {
    const JUMPS = 'A tint transform jumps between tints a float cannot tell apart';
    const flat = (value: number) => exponential({ C0: [value], C1: [value] });
    const ramp = (from: number, to: number) => exponential({ C0: [from], C1: [to] });
    const parts = (functions: unknown[], bounds: number[], over: Record<string, unknown> = {}) =>
      ({ FunctionType: 3, Domain: [0, 1], Functions: functions, Bounds: bounds, Encode: functions.flatMap(() => [0, 1]), ...over });

    it.each<[string, (doc: PDFDocument) => unknown, string]>([
      ['two parts that meet at their bound', () => parts([ramp(0, 0.5), ramp(0.5, 1)], [0.5]), 'ok'],
      ['two parts a tone apart at their bound', () => parts([ramp(0, 0.5), ramp(0.51, 1)], [0.5]), 'ok'],
      ['a hard stop as Chrome writes it, a ramp a hundred-thousandth wide', () => parts([flat(0), ramp(0, 1), flat(1)], [0.5, 0.50001001]), 'ok'],
      ['one part', () => parts([ramp(0, 1)], []), 'ok'],
      ['a part that gives 0 and one that gives 1', () => parts([flat(0), flat(1)], [0.5]), JUMPS],
      ['the same at a bound no float holds', () => parts([flat(0), flat(1)], [0.50000001]), JUMPS],
      ['a hard stop as WeasyPrint writes it, a part of no width', () => parts([flat(0), ramp(0, 1), flat(1)], [0.5, 0.5]), JUMPS],
      ['a part a ten-millionth wide', () => parts([flat(0), ramp(0, 1), flat(1)], [0.5, 0.5000001]), JUMPS],
      ['a part of no width at the start of the /Domain', () => parts([ramp(1, 0), flat(0)], [0]), JUMPS],
      ['a pair run backwards, so the parts no longer meet', () => parts([ramp(0, 0.5), ramp(0.5, 1)], [0.5], { Encode: [1, 0, 0, 1] }), JUMPS],
      ['a stitching function inside that jumps', () => parts([parts([flat(0), flat(1)], [0.5]), flat(1)], [0.5]), JUMPS],
      ['bounds out of order', () => parts([ramp(0, 0.5), ramp(0.5, 0.5), ramp(0.5, 1)], [0.6, 0.4]), JUMPS],
      ['sampled parts that meet', (doc) => parts([sampled(doc, {}, new Uint8Array([0, 128])), sampled(doc, {}, new Uint8Array([128, 255]))], [0.5]), 'ok'],
      ['sampled parts that do not', (doc) => parts([sampled(doc, {}, new Uint8Array([0, 0])), sampled(doc, {}, new Uint8Array([255, 255]))], [0.5]), JUMPS],
      ['a sampled function whose /Domain is a millionth wide', (doc) => sampled(doc, { Domain: [0.5, 0.500001] }, new Uint8Array([0, 255])), JUMPS],
    ])('as a tint transform: %s', async (_name, fn, expected) => {
      expect(await verdict(tinting(fn))).toBe(expected);
    });

    it.each<[string, Record<string, unknown>, boolean]>([
      ['between the ends of the shading, a gradient\'s hard stop', {}, true],
      ['over a /Domain that ends well short of the jump', { Domain: [0, 0.4] }, true],
      ['over a /Domain that ends a float\'s rounding short of the jump', { Domain: [0, 0.49999999] }, false],
      ['over a /Domain that starts on the jump', { Domain: [0.5, 1] }, false],
      ['over a /Domain a float\'s rounding wide', { Domain: [0.49999999, 0.50000001] }, false],
    ])('as a shading\'s function: %s', async (_name, over, accepted) => {
      const result = await verdict(() => ({ Shading: { Sh0: axialShading({ Function: parts([flat(0), ramp(0, 1), flat(1)], [0.5, 0.5]), ...over }) } }));
      expect(result).toBe(accepted ? 'ok' : 'A shading runs a function that jumps where a float cannot tell its inputs apart');
    });

    it.each<[string, number, boolean]>([
      ['0, a constant', 0, true],
      ['a twentieth', 0.05, true],
      ['a thousand', 1000, true],
      ['a hundredth, most of 1 for an input a float reads as 0', 0.01, false],
      ['a million, which a float\'s rounding of an input near 1 changes', 1e6, false],
    ])('a Type 2 function\'s /N of %s', async (_name, exponent, accepted) => {
      const result = await verdict(tinting(() => exponential({ N: exponent })));
      expect(result).toBe(accepted ? 'ok' : 'A Type 2 function\'s /N is a power that jumps between inputs a float cannot tell apart');
    });
  });

  it('refuses a stitching function that runs one of two inputs, and one that runs itself', async () => {
    const twoInputs: Build = (doc) => ({
      ColorSpace: { CS0: ['Separation', 'Spot', 'DeviceGray', stitching({ Functions: [sampled(doc, { Domain: [0, 1, 0, 1], Size: [2, 2] }, new Uint8Array(4))], Bounds: [], Encode: [0, 1] })] },
    });
    expect(await verdict(twoInputs)).toMatch(/Type 3 function runs functions that do not each take one value/);
    const itself: Build = (doc) => {
      const ref = doc.context.nextRef();
      doc.context.assign(ref, doc.context.obj({ FunctionType: 3, Domain: [0, 1], Functions: [ref], Bounds: [], Encode: [0, 1] }));
      return { ColorSpace: { CS0: ['Separation', 'Spot', 'DeviceGray', ref] } };
    };
    expect(await verdict(itself)).toMatch(/Type 3 function runs functions that do not each take one value/);
  });

  /** A sampled function of two 8-bit samples, black then white. */
  const sampled = (doc: PDFDocument, over: Record<string, unknown> = {}, data = new Uint8Array([0, 255])) => {
    const dict: Record<string, unknown> = { FunctionType: 0, Domain: [0, 1], Range: [0, 1], Size: [2], BitsPerSample: 8, ...over };
    for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
    return streamOf(doc, data, dict);
  };

  it.each<[string, Record<string, unknown>, string]>([
    ['two samples of 8 bits', {}, 'ok'],
    ['/Encode and /Decode of a pair each', { Encode: [0, 1], Decode: [1, 0] }, 'ok'],
    ['16 samples of 1 bit', { Size: [16], BitsPerSample: 1 }, 'ok'],
    ['no /Domain', { Domain: undefined }, 'pairs'],
    ['no /Range', { Range: undefined }, 'pairs'],
    ['a /Domain of one number', { Domain: [0] }, 'pairs'],
    ['a /Domain reversed, which the two clamp to opposite ends', { Domain: [1, 0] }, 'pairs'],
    ['a /Range reversed', { Range: [1, 0] }, 'pairs'],
    ['a name in /Range', { Range: [0, 'x'] }, 'pairs'],
    ['an empty /Domain', { Domain: [] }, 'pairs'],
    ['no /Size', { Size: undefined }, 'size'],
    ['a /Size of 2.5, which PDFium reads as 2', { Size: [2.5] }, 'size'],
    ['a /Size of 0', { Size: [0] }, 'size'],
    // pdf.js (0, 0, 0), PDFium (255, 255, 255) or (128, 128, 128): pdf.js reads the sample before the only one.
    ['a /Size of 1, for which pdf.js reads no number', { Size: [1] }, 'size'],
    ['two sizes for one input', { Size: [2, 1] }, 'size'],
    ['a string in /Size', { Size: [PDFString.of('2')] }, 'size'],
    // pdf.js (0, 0, 0), PDFium (255, 255, 255): pdf.js divides by the width.
    ['a /Domain pair of no width', { Domain: [0, 0] }, 'width'],
    ['an empty /Encode', { Encode: [] }, 'coding'],
    ['a name in /Decode', { Decode: ['x', 1] }, 'coding'],
    ['a /Decode of two pairs for one result', { Decode: [0, 1, 0, 1] }, 'coding'],
    // pdf.js (255, 255, 255), PDFium (0, 0, 0): below the table pdf.js reads the first sample and PDFium the last.
    ['an /Encode that reaches below the first sample', { Encode: [-5, 0] }, 'encode'],
    ['an /Encode that reaches past the last sample, which both bring back to it', { Encode: [0, 10] }, 'ok'],
    ['no /BitsPerSample', { BitsPerSample: undefined }, 'bits'],
    ['3 bits a sample, which PDFium refuses', { BitsPerSample: 3 }, 'bits'],
    // pdf.js (0, 0, 0), PDFium (255, 255, 255): a sample of 2^31 or more is a negative number to pdf.js.
    ['32 bits a sample', { BitsPerSample: 32 }, 'bits'],
    ['more samples than its data holds, which pdf.js reads as 0', { Size: [3] }, 'short'],
    ['16 bits a sample over two bytes', { BitsPerSample: 16 }, 'short'],
  ])('a sampled function with %s', async (_name, over, expected) => {
    const messages: Record<string, string> = {
      ok: 'ok',
      pairs: 'A sampled function\'s /Domain or /Range is not pairs of numbers, each in order',
      size: 'A sampled function\'s /Size is not one integer of 2 or more for each input',
      width: 'A sampled function\'s /Domain has a pair of no width',
      coding: 'A sampled function\'s /Encode or /Decode is not two numbers for each input or output',
      encode: 'A sampled function\'s /Encode reaches below its first sample',
      bits: 'A sampled function\'s /BitsPerSample is not one viewers read alike',
      short: 'A sampled function has fewer samples than its /Size says',
    };
    expect(await verdict(tinting((doc) => sampled(doc, over)))).toBe(messages[expected]);
  });

  // Between its samples pdf.js interpolates a function of several inputs over
  // all the corners of a cell, and PDFium adds one difference an input to the
  // cell's first corner. Ink only where both are full (0 0 0 1): at 0.98 of
  // each pdf.js paints (5, 5, 5) and PDFium (255, 255, 255).
  describe('a sampled function of two inputs', () => {
    const mixing = (samples: number[], over: Record<string, unknown> = {}): Build => (doc) => ({
      ColorSpace: { CS0: ['DeviceN', ['InkA', 'InkB'], 'DeviceGray', sampled(doc, { Domain: [0, 1, 0, 1], Size: [2, 2], ...over }, new Uint8Array(samples))] },
    });
    const apart = 'A sampled function of several inputs is one viewers interpolate differently between its samples';
    it.each<[string, number[], Record<string, unknown>, string]>([
      ['ink only where both inputs are full', [255, 255, 255, 0], {}, apart],
      ['paper only where both are full', [0, 0, 0, 255], {}, apart],
      // What Ghostscript samples the tint transform of two inks that multiply into.
      ['the product of two inks', [255, 128, 128, 64], {}, apart],
      ['one input alone, the other ignored', [255, 0, 255, 0], {}, 'ok'],
      ['the sum of two inks, which is flat across the cell', [0, 100, 100, 200], {}, 'ok'],
      ['a table a rounding off flat, as Ghostscript writes one', [0, 100, 100, 202], {}, 'ok'],
      ['one off flat by more', [0, 100, 100, 204], {}, apart],
      ['a /Decode that stretches a rounding into more', [0, 100, 100, 202], { Decode: [0, 4], Range: [0, 4] }, apart],
      ['three samples an input, flat in one cell and not in another', [0, 50, 100, 50, 100, 150, 100, 150, 255], { Size: [3, 3] }, apart],
      ['three samples an input, flat throughout', [0, 50, 100, 50, 100, 150, 100, 150, 200], { Size: [3, 3] }, 'ok'],
      ['4 bits a sample', [0x07, 0x7e], { BitsPerSample: 4 }, 'ok'],
      ['4 bits a sample, not flat', [0x08, 0x80], { BitsPerSample: 4 }, apart],
    ])('%s', async (_name, samples, over, expected) => {
      expect(await verdict(mixing(samples, over))).toBe(expected);
    });

    it('leaves alone one that is the function of a function-based shading, which pdf.js never evaluates', async () => {
      // Ghostscript writes a sampled function of two inputs for a PostScript shading of type 1.
      const shading: Build = (doc) => ({
        Shading: { Sh0: { ShadingType: 1, ColorSpace: 'DeviceGray', Function: sampled(doc, { Domain: [0, 1, 0, 1], Size: [2, 2] }, new Uint8Array([255, 255, 255, 0])) } },
      });
      expect(await verdict(shading)).toBe('ok');
    });

    it('refuses a table of more cells than it compares', async () => {
      const inputs = 12;
      const wide: Build = (doc) => ({
        ColorSpace: {
          CS0: ['DeviceN', Array.from({ length: inputs }, (_, i) => `Ink${i}`), 'DeviceGray',
            sampled(doc, { Domain: Array.from({ length: inputs }, () => [0, 1]).flat(), Size: Array<number>(inputs).fill(3) }, new Uint8Array(3 ** inputs))],
        },
      });
      expect(await verdict(wide)).toBe('A sampled function of several inputs has more samples than can be compared');
    });
  });

  it('refuses a sampled function whose data pdf-lib cannot decode as pdf.js does', async () => {
    const result = await verdict(tinting((doc) => sampled(doc, { Filter: 'FlateDecode' }, new Uint8Array([1, 2, 3]))));
    expect(result).toBe('A sampled function\'s data cannot be decoded as pdf.js decodes it');
  });

  it('finds a function wherever it is: a shading\'s, and one a stitching function runs', async () => {
    const shading: Build = () => ({ Shading: { Sh0: axialShading({ Function: exponential({ N: 'a' }) }) } });
    expect(await verdict(shading)).toBe('A Type 2 function\'s /N is not a direct number of 0 or more');
    expect(await verdict(tinting(() => stitching({ Functions: [exponential(), exponential({ C0: ['x'] })] }))))
      .toBe('A Type 2 function\'s /C0 and /C1 are not numbers, as many in each');
  });

  it('leaves a Type 4 function to rules of its own (colour-check.ts)', async () => {
    const calculator = (dict: Record<string, unknown>): Build => (doc) => ({
      ColorSpace: { CS0: ['Separation', 'Spot', 'DeviceGray', streamOf(doc, '{ }', { FunctionType: 4, ...dict })] },
    });
    expect(await verdict(calculator({ Domain: [0, 1], Range: [0, 1] }))).toBe('ok');
    expect(await verdict(calculator({ Domain: [1, 0], Range: [0] })))
      .toBe('A PostScript calculator function (/FunctionType 4) has a /Domain or /Range that is not pairs of numbers in order');
  });
});

describe('geometry arrays: Type3 fonts', () => {
  // pdf.js falls back to thousandths unless /FontMatrix is six numbers;
  // PDFium uses the entries it reads.
  it.each(SPELLINGS)('a Type3 font\'s /FontMatrix: %s', async (spelling) => {
    const result = await verdict((doc) => ({ Font: { F3: type3Font(doc, '', { FontMatrix: spelled(doc, [0.001, 0, 0, 0.001, 0, 0], spelling) }) } }));
    expect(result).toBe(READ_ALIKE.has(spelling) ? 'ok' : 'A Type3 font\'s /FontMatrix is not six numbers');
  });

  it('refuses a Type3 font with no /FontMatrix, and any dictionary with /CharProcs and none', async () => {
    expect(await verdict((doc) => ({ Font: { F3: type3Font(doc, '', { FontMatrix: undefined }) } }))).toBe('A Type3 font\'s /FontMatrix is not six numbers');
    expect(await verdict((doc) => ({ Font: { F3: type3Font(doc, '', { Subtype: 'Type1', FontMatrix: undefined }) } })))
      .toBe('A Type3 font\'s /FontMatrix is not six numbers');
  });

  it('leaves another font\'s /FontMatrix, which neither viewer draws by, alone', async () => {
    const font: Build = (doc) => ({ Font: { F1: objectRef(doc, { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', FontMatrix: ['x'] }) } });
    expect(await verdict(font)).toBe('ok');
  });
});
