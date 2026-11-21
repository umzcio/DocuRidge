/**
 * Numbers and number arrays that pdf.js (the signer's view) and PDFium
 * (Chrome, Edge) fall back from differently, for resource-check.ts, which
 * holds every canonical copy to them when it is made and when it is sealed.
 *
 * pdf.js reads a geometry array all or nothing: a `/Matrix`, `/BBox` or
 * `/Coords` that is not exactly its count of numbers is no array at all
 * (`lookupMatrix`, `lookupNormalRect`, `isNumberArray`), and it then draws
 * with the identity, without a clip, or not at all. PDFium reads the same
 * array entry by entry, a missing or non-numeric one as 0. So
 * `/Matrix [/x 0 0 1 0 0]` is the identity to pdf.js and a singular matrix
 * to PDFium, and `/BBox [0 0 600 800 0]` no clip to pdf.js and an empty one
 * to PDFium: each shows a page the other does not. A function's arrays part
 * the same way, the other way round: pdf.js coerces each entry (`+x`, so a
 * name is NaN) and never counts them, PDFium counts them and refuses the
 * function.
 *
 * Each rule below was seen to matter with pdf.js 4.10.38 and PDFium
 * (pypdfium2), or refuses a shape no producer writes (an array of the wrong
 * length that both happen to ignore). Throughout, "numbers" means an array,
 * direct or by one reference, whose entries are direct numbers: PDFium
 * follows a reference in some of these places and not in others (a
 * Type 2 function's `/N` by reference is no function to it), and no
 * producer writes one.
 *
 *   - a pattern's `/Matrix`, if present: six numbers, of a matrix with an
 *     inverse that both compute, neither scaled nor moved out of reach
 *     (`patternMatrixFault`);
 *   - a tiling pattern's `/BBox`: four numbers, the lower-left corner first
 *     and some area between the two (pdf.js drops the pattern at a box of no
 *     area and reorders a reversed one, PDFium tiles the reversed box
 *     otherwise); its `/XStep` and `/YStep`: direct numbers other than 0;
 *     a cell no larger and steps no smaller than any use of the pattern
 *     could bring within what both tile (MAX_TILING_CELL_SIDE,
 *     MIN_TILING_STEP; pdfjs-paint-check.ts measures them on the page);
 *     its `/TilingType`: a direct integer (pdf.js drops the pattern without
 *     one and paints with the colour set before, PDFium never reads it);
 *   - a Form XObject's `/BBox` and `/Matrix`, if present: four and six
 *     numbers. A form with a `/Group` must have a `/BBox`: pdf.js's canvas
 *     throws without one ("Bounding box is required."), and the signing page
 *     then shows nothing of the page PDFium draws. Any other form may go
 *     without (some producers write none, and both viewers then clip
 *     nothing);
 *   - a shading's `/BBox`, if present: four numbers; an axial shading's
 *     `/Coords` four numbers and a radial one's six (pdf.js paints a
 *     placeholder for any other, PDFium the shading it reads). Its `/Domain`
 *     has rules in colour-check.ts;
 *   - a function (`/FunctionType` 0, 2 or 3; Type 4 has rules of its own):
 *     its `/Domain` and `/Range` pairs of numbers, each pair in order; and
 *     by type what `sampledFault`, `exponentialFault` and `stitchingFault`
 *     list. How many values a function takes and gives where it is used
 *     (`functionCounts`) is colour-check.ts's;
 *   - a Type3 font's `/FontMatrix`: six numbers (pdf.js falls back to
 *     thousandths, PDFium to whatever it read).
 *
 * Worker-side: pdf-lib, pdf-values.ts and work-budget.ts only. No prisma, env, crypto,
 * audit or logger imports, and no file reads.
 */

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFDocument, type PDFObject } from 'pdf-lib';
import { decodedAsPdfjs, dictionaryOf, directNumbers, isPlainDict } from './pdf-values';
import { WORK, spendWork } from './work-budget';

const N = (name: string) => PDFName.of(name);
const SUBTYPE = N('Subtype');

/**
 * The numbers of `dict`'s `key`: an array, direct or by one reference,
 * whose entries are all direct numbers. `'absent'` when the key is missing
 * or null (the same to both viewers), undefined for anything else.
 */
function numbersOf(doc: PDFDocument, dict: PDFDict, key: string): number[] | 'absent' | undefined {
  spendWork(WORK.entry);
  const raw = dict.get(N(key));
  if (raw === undefined) return 'absent';
  return directNumbers(raw instanceof PDFRef ? doc.context.lookup(raw) : raw);
}

/** Whether `dict`'s `key` is absent, or exactly `count` numbers. */
function absentOrCount(doc: PDFDocument, dict: PDFDict, key: string, count: number): boolean {
  const numbers = numbersOf(doc, dict, key);
  return numbers === 'absent' || numbers?.length === count;
}

/** `dict`'s `key` as a direct number, or undefined. */
function directNumber(dict: PDFDict, key: string): number | undefined {
  spendWork(WORK.entry);
  const value = dict.get(N(key));
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

/** `dict`'s `key` as a number, direct or by one reference: for the keys that say what kind of object it is. */
function kindNumber(doc: PDFDocument, dict: PDFDict, key: string): number | undefined {
  spendWork(WORK.entry);
  const raw = dict.get(N(key));
  const value = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

/** Whether `numbers` are pairs `min max`, each in order. */
const orderedPairs = (numbers: readonly number[]) =>
  numbers.length % 2 === 0 && numbers.every((value, i) => i % 2 === 0 || numbers[i - 1]! <= value);

/** A function as a viewer reads one: a dictionary, or a stream's own. */
function functionDict(doc: PDFDocument, value: PDFObject | undefined): PDFDict | undefined {
  return dictionaryOf(value instanceof PDFRef ? doc.context.lookup(value) : value);
}

/**
 * The `/Domain` of a function pdf.js does not clamp its input to, an
 * exponential (Type 2) or a calculator (Type 4) one: its two numbers, or
 * `'unfit'` when a calculator function has any other /Domain than that of
 * one input (a stitching function gives each part one). Undefined for any
 * other function, and for a Type 2 one without the two numbers it must
 * have, which is refused for that.
 */
function unclampedDomain(doc: PDFDocument, fn: PDFDict | undefined): [number, number] | 'unfit' | undefined {
  const type = fn ? kindNumber(doc, fn, 'FunctionType') : undefined;
  if (!fn || (type !== 2 && type !== 4)) return undefined;
  const domain = numbersOf(doc, fn, 'Domain');
  if (domain !== 'absent' && domain?.length === 2) return [domain[0]!, domain[1]!];
  return type === 4 ? 'unfit' : undefined;
}

/**
 * Bits per sample both viewers read a sampled function at. Not 32: pdf.js
 * gathers a sample in a 32-bit signed integer, so one of 2^31 or more is a
 * negative number to it (black, where PDFium reads white).
 */
const SAMPLE_BITS = new Set([1, 2, 4, 8, 12, 16, 24]);
/**
 * How far apart, in the function's result, pdf.js's and PDFium's readings
 * of a sampled function of several inputs may be between its samples
 * (`readingsApart`): three steps of 255, what a tone may be off by at black
 * and white elsewhere (icc-profile.ts).
 */
const SAMPLED_READING_TOLERANCE = 3 / 255;
/** The most corner comparisons `readingsApart` makes for one function; a table that needs more is refused. */
const MAX_SAMPLED_COMPARISONS = 4_000_000;

/**
 * Whether pdf.js and PDFium read a sampled function of two or more inputs
 * more than SAMPLED_READING_TOLERANCE apart somewhere between its samples;
 * `'too_many'` for a table too large to say.
 *
 * At a sample both read the same number. Between samples pdf.js
 * interpolates over all the corners of the cell an input falls in (the
 * product of the inputs, for a table that mixes two inks), and PDFium adds
 * to the cell's first corner one difference along each input, as if the
 * function were flat across the cell. The two agree along the cell's edges
 * from that corner and part most at a far corner, where PDFium is short of
 * the sample there by what the inputs do together. For a table that says
 * "ink only where both inputs are full" (0 0 0 1) pdf.js paints 0.96 at
 * 0.98 of each and PDFium nothing: a page of black to one is white to the
 * other. Ghostscript samples the tint transform of a /DeviceN space into
 * such a table, two samples an input, when it converts a page's colours;
 * the ones whose inks do not mix read alike and pass, the others are drawn
 * visibly lighter or darker by PDFium wherever two inks overlap, and are
 * refused.
 *
 * The difference between the two readings is linear in each input, so its
 * largest value in a cell is at one of the cell's corners: each corner is
 * compared with what PDFium's sum comes to there, in the units of the
 * result (`decode`, a low and a high end for each output). `sampleCost`
 * is what reading a sample takes, for the count of the work: 1 for a byte.
 */
function readingsApart(
  sample: (index: number) => number, size: readonly number[], outputs: number, decode: readonly number[], sampleCost: number,
): boolean | 'too_many' {
  const inputs = size.length;
  const block: number[] = [1];
  for (let i = 1; i < inputs; i++) block.push(block[i - 1]! * size[i - 1]!);
  const cells = size.reduce((product, n) => product * (n - 1), 1);
  if (inputs > 24 || cells * 2 ** inputs * outputs > MAX_SAMPLED_COMPARISONS) return 'too_many';
  // Every corner of every cell that is no sample itself: its place worked
  // out along each input, and for each result the samples summed to it.
  spendWork(WORK.tableStep * cells * (2 ** inputs - inputs - 1) * (inputs + outputs * (inputs + 3) * sampleCost));
  const at = new Array<number>(inputs).fill(0);
  for (let cell = 0; cell < cells; cell++) {
    let first = 0;
    for (let i = 0; i < inputs; i++) first += at[i]! * block[i]!;
    for (let corner = 3; corner < 2 ** inputs; corner++) {
      // A corner one step along a single input is a sample both read.
      if ((corner & (corner - 1)) === 0) continue;
      let far = first;
      for (let i = 0; i < inputs; i++) if ((corner >> i) & 1) far += block[i]!;
      for (let j = 0; j < outputs; j++) {
        const base = sample(first * outputs + j);
        let summed = base;
        for (let i = 0; i < inputs; i++) if ((corner >> i) & 1) summed += sample((first + block[i]!) * outputs + j) - base;
        const apart = Math.abs((sample(far * outputs + j) - summed) * (decode[2 * j + 1]! - decode[2 * j]!));
        if (!(apart <= SAMPLED_READING_TOLERANCE)) return true;
      }
    }
    // The next cell: every input stops one short of its last sample.
    for (let i = 0; i < inputs; i++) {
      at[i] = at[i]! + 1;
      if (at[i]! < size[i]! - 1) break;
      at[i] = 0;
    }
  }
  return false;
}

// A sampled function's data as pdf.js decodes it, decoded once however often the function is asked about.
const samplesFound = new WeakMap<PDFStream, Uint8Array | null>();
function samplesOf(doc: PDFDocument, stream: PDFStream): Uint8Array | undefined {
  let samples = samplesFound.get(stream);
  if (samples === undefined) samplesFound.set(stream, samples = decodedAsPdfjs(doc, stream) ?? null);
  return samples ?? undefined;
}

/** The samples of a sampled function, each from 0 to 1, read from `data` at `bits` bits each, high bit first. */
function sampleReader(data: Uint8Array, bits: number): (index: number) => number {
  const highest = 2 ** bits - 1;
  if (bits === 8) return (index) => data[index]! / highest;
  return (index) => {
    let value = 0;
    for (let bit = index * bits, end = bit + bits; bit < end; bit++) value = value * 2 + ((data[bit >> 3]! >> (7 - (bit & 7))) & 1);
    return value / highest;
  };
}

/**
 * What is wrong with a sampled (Type 0) function, or undefined. pdf.js sizes
 * its sample table from `/Size`, `/Range` and `/BitsPerSample` as written and
 * reads samples the data does not hold as 0; PDFium refuses the function
 * when a size is not a positive integer, when the bits are not ones it
 * reads, or when the data is shorter than the table. pdf.js clamps an input
 * to a `/Domain` pair and an output to a `/Range` pair low end first, PDFium
 * high end first, so a pair out of order is two different values. Beyond
 * that, each seen with pdf.js 4.10.38 and PDFium:
 *
 *   - a `/Domain` pair has some width (pdf.js divides by it and paints
 *     black for the result, PDFium reads the first sample);
 *   - a `/Size` is 2 or more (for a single sample pdf.js reads the one
 *     before the table, which is no number, PDFium the sample);
 *   - an `/Encode` value is 0 or more (pdf.js brings a position below the
 *     table back to its first sample, PDFium to its last).
 *
 * A function of two or more inputs has one rule more, where it is used
 * (`sampledReadingsFault`). Decodes the samples: run it under a decode
 * budget.
 */
function sampledFault(doc: PDFDocument, dict: PDFDict, stream: PDFStream | undefined): string | undefined {
  const domain = numbersOf(doc, dict, 'Domain');
  const range = numbersOf(doc, dict, 'Range');
  if (domain === 'absent' || range === 'absent' || !domain?.length || !range?.length || !orderedPairs(domain) || !orderedPairs(range)) {
    return 'A sampled function\'s /Domain or /Range is not pairs of numbers, each in order';
  }
  if (domain.some((value, i) => i % 2 === 1 && !(domain[i - 1]! < value))) return 'A sampled function\'s /Domain has a pair of no width';
  const inputs = domain.length / 2;
  const outputs = range.length / 2;
  const size = numbersOf(doc, dict, 'Size');
  if (size === 'absent' || size?.length !== inputs || !size.every((n) => Number.isInteger(n) && n > 1)) {
    return 'A sampled function\'s /Size is not one integer of 2 or more for each input';
  }
  if (!absentOrCount(doc, dict, 'Encode', 2 * inputs) || !absentOrCount(doc, dict, 'Decode', 2 * outputs)) {
    return 'A sampled function\'s /Encode or /Decode is not two numbers for each input or output';
  }
  const encode = numbersOf(doc, dict, 'Encode');
  if (encode !== 'absent' && encode!.some((value) => !(value >= 0))) return 'A sampled function\'s /Encode reaches below its first sample';
  const bits = directNumber(dict, 'BitsPerSample');
  if (bits === undefined || !SAMPLE_BITS.has(bits)) return 'A sampled function\'s /BitsPerSample is not one viewers read alike';
  const needed = Math.ceil((size.reduce((product, n) => product * n, outputs) * bits) / 8);
  if (!stream) return 'A sampled function is not a stream';
  const samples = samplesOf(doc, stream);
  if (!samples) return 'A sampled function\'s data cannot be decoded as pdf.js decodes it';
  return samples.length < needed ? 'A sampled function has fewer samples than its /Size says' : undefined;
}

/**
 * What is wrong with the function `value` as one both viewers evaluate
 * with two or more inputs, the tint transform of a /DeviceN space, or
 * undefined: a sampled function they read differently between its samples
 * (`readingsApart`). Asked where the function is used (colour-check.ts),
 * not of every sampled function: the one of a function-based shading takes
 * two inputs as well, and pdf.js never evaluates it. Undefined, too, for a
 * function `sampledFault` refuses. Decodes the samples: run it under a
 * decode budget.
 */
export function sampledReadingsFault(doc: PDFDocument, value: PDFObject | undefined): string | undefined {
  const stream = value instanceof PDFRef ? doc.context.lookup(value) : value;
  if (!(stream instanceof PDFStream) || kindNumber(doc, stream.dict, 'FunctionType') !== 0) return undefined;
  const dict = stream.dict;
  const size = numbersOf(doc, dict, 'Size');
  const range = numbersOf(doc, dict, 'Range');
  if (size === 'absent' || !size || size.length < 2 || sampledFault(doc, dict, stream) !== undefined) return undefined;
  const decode = numbersOf(doc, dict, 'Decode');
  const samples = samplesOf(doc, stream)!;
  const bits = directNumber(dict, 'BitsPerSample')!;
  const apart = readingsApart(
    sampleReader(samples, bits), size, (range as number[]).length / 2, decode === 'absent' ? (range as number[]) : decode!, bits === 8 ? 1 : 2 + bits / 2,
  );
  if (apart === 'too_many') return 'A sampled function of several inputs has more samples than can be compared';
  return apart ? 'A sampled function of several inputs is one viewers interpolate differently between its samples' : undefined;
}

/**
 * How far outside its `/Range` pair a value of a Type 2 function may lie
 * and count as inside: half a step of 255. Ghostscript writes 1.00021 for
 * the black of a /Separation it converts, beside a `/Range` of 0 to 1.
 */
const RANGE_SLACK = 0.002;
/** Functions inside stitching functions this check follows. */
const MAX_FUNCTION_DEPTH = 8;

/**
 * The values a Type 2 function gives at the two ends of what it can be run
 * over, one for each result, and its `/Range` when it has one; undefined
 * when the function is not well formed without regard to `/Range`
 * (`exponentialFault` says how). It is run over its `/Domain`, which takes
 * in 0 to 1 and may reach further (a stitching function's `/Encode` or a
 * shading's `/Domain` may run it to 5, as a repeating gradient does), so
 * the power it raises its input to runs from 0, or from 1 when `/N` is 0,
 * to that of the top of the `/Domain`.
 */
function exponentialSpan(doc: PDFDocument, dict: PDFDict): { from: number[]; to: number[]; range?: number[] | undefined } | undefined {
  const domain = numbersOf(doc, dict, 'Domain');
  const exponent = directNumber(dict, 'N');
  const first = numbersOf(doc, dict, 'C0');
  const second = numbersOf(doc, dict, 'C1');
  const c0 = first === 'absent' ? [0] : first;
  const c1 = second === 'absent' ? [1] : second;
  if (domain === 'absent' || domain?.length !== 2 || !(domain[0]! <= 0 && domain[1]! >= 1)) return undefined;
  if (exponent === undefined || !(exponent >= 0) || !c0?.length || c1?.length !== c0.length) return undefined;
  const powers = [exponent === 0 ? 1 : 0, 1, domain[1]! ** exponent];
  // Below 0 only a whole power is a number.
  if (domain[0]! < 0 && Number.isInteger(exponent)) powers.push(domain[0]! ** exponent);
  const [low, high] = [Math.min(...powers), Math.max(...powers)];
  const range = numbersOf(doc, dict, 'Range');
  return {
    from: c0.map((value, i) => value + low * (c1[i]! - value)),
    to: c0.map((value, i) => value + high * (c1[i]! - value)),
    range: range === 'absent' ? undefined : range ?? [],
  };
}

/**
 * What is wrong with an exponential (Type 2) function, or undefined. pdf.js
 * reads only `/C0`, `/C1` and `/N`: it never clamps the input to `/Domain`
 * nor the result to `/Range`, and never counts either. PDFium needs a
 * `/Domain` and a direct `/N`, takes its number of results from `/Range`
 * when there is one and from `/C0` otherwise, clamps to both, and refuses a
 * colour whose function gives another number of results than its space
 * takes. So:
 *
 *   - `/Domain` is two numbers taking in 0 to 1, the range colours, tints
 *     and transfer functions are run over (a stitching function or shading
 *     that runs it over more is held to the `/Domain` given here);
 *   - `/N` is a direct number, not negative (a negative power of 0, which
 *     that domain holds, is no number);
 *   - `/C0` and `/C1`, where present, are numbers, at least one and as many
 *     in each (an absent one counts as its default, a single number);
 *   - `/Range`, if present, is a pair for each of them, in order, that
 *     holds every value the function gives over its `/Domain`
 *     (`exponentialSpan`), to within RANGE_SLACK, so clamping to it changes
 *     nothing. Ghostscript also writes values far outside (`/C0 [0 -0.666
 *     0.678 0]` beside `/Range [0 1 0 1 0 1 0 1]`, for a spot colour it
 *     converts to CMYK whose conversion came to a negative amount of an
 *     ink): pdf.js computes a /DeviceCMYK colour with the negative amount,
 *     PDFium with the 0 the clamp leaves, and the paper of such a
 *     separation is (255, 255, 164) to one and (255, 239, 115) to the
 *     other. That is refused.
 */
function exponentialFault(doc: PDFDocument, dict: PDFDict): string | undefined {
  const domain = numbersOf(doc, dict, 'Domain');
  if (domain === 'absent' || domain?.length !== 2 || !(domain[0]! <= 0 && domain[1]! >= 1)) {
    return 'A Type 2 function\'s /Domain is not two numbers that take in 0 to 1';
  }
  const exponent = directNumber(dict, 'N');
  if (exponent === undefined || !(exponent >= 0)) return 'A Type 2 function\'s /N is not a direct number of 0 or more';
  // A power that turns a float's rounding of the input into another colour
  // (see `functionJumps`): steepest at the top of the /Domain for a large
  // /N, and at 0 for a small one, where an input PDFium's float holds as 0
  // and pdf.js's double does not is 0 to one and most of 1 to the other.
  const steepest = exponent * Math.max(1, domain[1]!) ** exponent;
  if ((exponent > 0 && exponent < MIN_EXPONENT) || !(steepest <= MAX_EXPONENT_SLOPE)) {
    return 'A Type 2 function\'s /N is a power that jumps between inputs a float cannot tell apart';
  }
  const span = exponentialSpan(doc, dict);
  if (!span) return 'A Type 2 function\'s /C0 and /C1 are not numbers, as many in each';
  const { from, to, range } = span;
  if (range === undefined) return undefined;
  if (range.length !== 2 * from.length || !orderedPairs(range)) return 'A Type 2 function\'s /Range is not a pair of numbers, in order, for each of its /C0 and /C1';
  const holds = from.every((value, i) =>
    range[2 * i]! - RANGE_SLACK <= Math.min(value, to[i]!) && Math.max(value, to[i]!) <= range[2 * i + 1]! + RANGE_SLACK);
  return holds ? undefined : 'A Type 2 function\'s /Range does not hold the values it gives between its /C0 and /C1';
}

/**
 * How far apart, in a function's result, two inputs that a 32-bit float
 * cannot tell apart may land: three steps of 255 (SAMPLED_READING_TOLERANCE),
 * for each unit of the result's /Range.
 */
const JUMP_TOLERANCE = 3 / 255;
/** How far apart two inputs can be that PDFium's float reads as one: a rounding each way, for each unit of their size. */
const FLOAT_ROUNDING = 1.2e-7;
/**
 * The least a Type 2 function's /N may be, other than 0: below it an input
 * too small for a float (PDFium's 0) is raised to more than JUMP_TOLERANCE.
 */
const MIN_EXPONENT = 0.05;
/** The most a Type 2 function's /N times the largest power it raises to may be: a float's rounding of the input then moves the result by a tenth of JUMP_TOLERANCE. */
const MAX_EXPONENT_SLOPE = 1e4;
/**
 * How narrow a part of a stitching function may be, for each unit of its
 * bounds, before it counts as no part at all: narrower, and a float's
 * rounding of an input crosses a good share of it. Chrome writes a hard
 * colour stop as a part a hundred-thousandth wide, which stays one.
 */
const THIN_PART = 4e-6;
/** How steep a sampled function may be: samples to each unit of an input, at the least a float's rounding moves one a tenth of the way to the next. */
const MAX_SAMPLE_DENSITY = 1e5;

/**
 * The results of the function `value` at the input `x`, as pdf.js computes
 * them in doubles; undefined when that is not worked out here (a function
 * of several inputs, a calculator function, a function `functionFault`
 * refuses). For `functionJumps`, which asks only at the ends of a
 * stitching function's parts.
 */
function resultsAt(doc: PDFDocument, value: PDFObject | undefined, x: number, depth = 0): number[] | undefined {
  const target = value instanceof PDFRef ? doc.context.lookup(value) : value;
  const fn = dictionaryOf(target);
  if (!fn || depth > MAX_FUNCTION_DEPTH || !Number.isFinite(x)) return undefined;
  spendWork(WORK.call);
  const type = kindNumber(doc, fn, 'FunctionType');
  if (functionFault(doc, fn, target instanceof PDFStream ? target : undefined, depth) !== undefined) return undefined;
  const domain = numbersOf(doc, fn, 'Domain') as number[];
  const range = numbersOf(doc, fn, 'Range');
  const held = (results: number[]) => {
    spendWork(WORK.result * (results.length + 1));
    return range === 'absent' || !range ? results : results.map((result, i) => Math.min(Math.max(result, range[2 * i]!), range[2 * i + 1]!));
  };
  if (type === 2) {
    const span = exponentialSpan(doc, fn);
    const first = numbersOf(doc, fn, 'C0');
    const second = numbersOf(doc, fn, 'C1');
    const c0 = first === 'absent' ? [0] : first!;
    const c1 = second === 'absent' ? [1] : second!;
    const power = x ** directNumber(fn, 'N')!;
    spendWork(WORK.result * (c0.length + 1));
    return span && Number.isFinite(power) ? c0.map((low, i) => low + power * (c1[i]! - low)) : undefined;
  }
  if (type === 0 && target instanceof PDFStream) {
    const size = numbersOf(doc, fn, 'Size') as number[];
    if (size.length !== 1) return undefined;
    const outputs = (range as number[]).length / 2;
    const encode = numbersOf(doc, fn, 'Encode');
    const decode = numbersOf(doc, fn, 'Decode');
    const [e0, e1] = encode === 'absent' ? [0, size[0]! - 1] : (encode as number[]);
    const samples = samplesOf(doc, target);
    if (!samples) return undefined;
    const bits = directNumber(fn, 'BitsPerSample')!;
    const read = sampleReader(samples, bits);
    // Three samples read for each result, bit by bit unless they are bytes.
    if (bits !== 8) spendWork(WORK.sampleBit * 3 * outputs * (bits + 4));
    const held0 = Math.min(Math.max(x, domain[0]!), domain[1]!);
    const at = Math.min(Math.max(e0! + ((held0 - domain[0]!) * (e1! - e0!)) / (domain[1]! - domain[0]!), 0), size[0]! - 1);
    const [below, above] = [Math.floor(at), Math.min(Math.floor(at) + 1, size[0]! - 1)];
    return held(Array.from({ length: outputs }, (_unused, j) => {
      const sample = read(below * outputs + j) + (at - below) * (read(above * outputs + j) - read(below * outputs + j));
      const [low, high] = decode === 'absent' ? [(range as number[])[2 * j]!, (range as number[])[2 * j + 1]!] : [(decode as number[])[2 * j]!, (decode as number[])[2 * j + 1]!];
      return low + sample * (high - low);
    }));
  }
  if (type === 3) {
    const functions = (fn.get(N('Functions')) instanceof PDFRef ? doc.context.lookup(fn.get(N('Functions'))) : fn.get(N('Functions'))) as PDFArray;
    const bounds = numbersOf(doc, fn, 'Bounds') as number[];
    const encode = numbersOf(doc, fn, 'Encode') as number[];
    const input = Math.min(Math.max(x, domain[0]!), domain[1]!);
    let i = 0;
    while (i < bounds.length && !(input < bounds[i]!)) i++;
    const [low, high] = [i > 0 ? bounds[i - 1]! : domain[0]!, i < bounds.length ? bounds[i]! : domain[1]!];
    const [from, to] = [encode[2 * i]!, encode[2 * i + 1]!];
    const results = resultsAt(doc, functions.get(i), low === high ? from : from + ((input - low) * (to - from)) / (high - low), depth + 1);
    return results && held(results);
  }
  return undefined;
}

/** How many steps a straight run of results is followed in, and the most points `functionOutputs` gives. */
const OUTPUT_STEPS = 32;
const MAX_OUTPUT_POINTS = 200_000;

/**
 * Points that follow, closely, every result the one-input function `value`
 * gives for an input from `from` to `to`, in the order it gives them;
 * undefined when that is not worked out here (as for `resultsAt`), or would
 * take more points than are followed. For colour-check.ts, which holds the
 * colours a function gives a /Lab space to what both viewers paint alike.
 *
 * An exponential function's results lie on the straight line between
 * `/C0` and `/C1`, so the line between its results at the two ends (and at
 * 0, where its power turns) is followed in OUTPUT_STEPS steps, whatever
 * its `/N`. A sampled function is straight between its samples: each one
 * in reach is taken, with the points between it and the next. A stitching
 * function gives what its parts give over what `/Encode` makes of the
 * stretch each covers; a part of no width is never run.
 */
export function functionOutputs(doc: PDFDocument, value: PDFObject | undefined, from: number, to: number, depth = 0): number[][] | undefined {
  const target = value instanceof PDFRef ? doc.context.lookup(value) : value;
  const fn = dictionaryOf(target);
  if (!fn || depth > MAX_FUNCTION_DEPTH || !(from <= to)) return undefined;
  spendWork(WORK.call);
  const type = kindNumber(doc, fn, 'FunctionType');
  if (functionFault(doc, fn, target instanceof PDFStream ? target : undefined, depth) !== undefined) return undefined;
  const points: number[][] = [];
  // The straight run from the results at one input to those at another.
  const run = (a: number, b: number, steps: number): boolean => {
    const [first, last] = [resultsAt(doc, value, a, depth), resultsAt(doc, value, b, depth)];
    if (!first || !last || first.length !== last.length || points.length + steps + 1 > MAX_OUTPUT_POINTS) return false;
    spendWork(WORK.pointResult * (steps + 1) * (first.length + 1));
    for (let k = 0; k <= steps; k++) points.push(first.map((low, i) => low + (k / steps) * (last[i]! - low)));
    return true;
  };
  if (type === 2) {
    const turns = from < 0 && to > 0 ? [from, 0, to] : [from, to];
    for (let i = 1; i < turns.length; i++) if (!run(turns[i - 1]!, turns[i]!, OUTPUT_STEPS)) return undefined;
    return points;
  }
  const domain = numbersOf(doc, fn, 'Domain') as number[];
  const [low, high] = [Math.min(Math.max(from, domain[0]!), domain[1]!), Math.min(Math.max(to, domain[0]!), domain[1]!)];
  if (type === 0 && target instanceof PDFStream) {
    const size = numbersOf(doc, fn, 'Size') as number[];
    if (size.length !== 1) return undefined;
    const encode = numbersOf(doc, fn, 'Encode');
    const [e0, e1] = encode === 'absent' ? [0, size[0]! - 1] : (encode as number[]);
    // The inputs at which the function reads a sample as it is, between the two ends.
    const stops = [low];
    if (domain[1]! > domain[0]! && e1 !== e0) {
      const sample = (x: number) => e0! + ((x - domain[0]!) * (e1! - e0!)) / (domain[1]! - domain[0]!);
      const [first, last] = [Math.min(sample(low), sample(high)), Math.max(sample(low), sample(high))];
      const inReach: number[] = [];
      for (let k = Math.max(0, Math.ceil(first)); k <= Math.min(size[0]! - 1, Math.floor(last)); k++) {
        if (inReach.length > MAX_OUTPUT_POINTS) return undefined;
        inReach.push(domain[0]! + ((k - e0!) * (domain[1]! - domain[0]!)) / (e1! - e0!));
      }
      stops.push(...(e1! < e0! ? inReach.reverse() : inReach).filter((x) => x > low && x < high));
    }
    stops.push(high);
    for (let i = 1; i < stops.length; i++) if (!run(stops[i - 1]!, stops[i]!, stops.length > 64 ? 2 : OUTPUT_STEPS)) return undefined;
    return points;
  }
  if (type === 3) {
    const raw = fn.get(N('Functions'));
    const functions = (raw instanceof PDFRef ? doc.context.lookup(raw) : raw) as PDFArray;
    const encode = numbersOf(doc, fn, 'Encode') as number[];
    const edges = [domain[0]!, ...(numbersOf(doc, fn, 'Bounds') as number[]), domain[1]!];
    for (let i = 0; i < functions.size(); i++) {
      const [start, end] = [edges[i]!, edges[i + 1]!];
      // A part of no width, or out of reach.
      if (!(end > start) || end < low || start > high) continue;
      const through = (x: number) => encode[2 * i]! + ((x - start) * (encode[2 * i + 1]! - encode[2 * i]!)) / (end - start);
      const [a, b] = [through(Math.max(start, low)), through(Math.min(end, high))];
      const part = functionOutputs(doc, functions.get(i), Math.min(a, b), Math.max(a, b), depth + 1);
      if (!part || points.length + part.length > MAX_OUTPUT_POINTS) return undefined;
      for (const point of part) points.push(point);
    }
    return points.length > 0 ? points : undefined;
  }
  return undefined;
}

/** How many stretches an exponential function that is not a straight line is cut into, each as good as straight. */
const POWER_STEPS = 256;

/**
 * Inputs of the one-input function `value`, in order from `from` to `to`
 * and with both, between which it is as good as a straight line: within a
 * part of POWER_STEPS of what an exponential function spans, and exactly
 * for a sampled function, a straight exponential one and what a stitching
 * function is made of. With `functionResults` for the results at each.
 * Undefined as for `functionOutputs`. For colour-check.ts, which holds a
 * mesh's function to a straight line between the inputs of each figure.
 */
export function functionKnots(doc: PDFDocument, value: PDFObject | undefined, from: number, to: number, depth = 0): number[] | undefined {
  const target = value instanceof PDFRef ? doc.context.lookup(value) : value;
  const fn = dictionaryOf(target);
  if (!fn || depth > MAX_FUNCTION_DEPTH || !(from <= to)) return undefined;
  const type = kindNumber(doc, fn, 'FunctionType');
  if (functionFault(doc, fn, target instanceof PDFStream ? target : undefined, depth) !== undefined) return undefined;
  const knots = [from];
  const add = (x: number): boolean => {
    if (x > knots[knots.length - 1]! && x < to) knots.push(x);
    return knots.length <= MAX_OUTPUT_POINTS;
  };
  if (type === 2) {
    const exponent = directNumber(fn, 'N')!;
    // Evenly spread in what the function raises its input to, so in its results.
    if (exponent !== 0 && exponent !== 1 && from >= 0) {
      const [low, high] = [from ** exponent, to ** exponent];
      for (let k = 1; k < POWER_STEPS; k++) add((low + (k / POWER_STEPS) * (high - low)) ** (1 / exponent));
    } else if (exponent !== 0 && exponent !== 1) {
      // Below 0, where only a whole power is a number: evenly spread in the input, finely.
      for (let k = 1; k < 16 * POWER_STEPS; k++) add(from + (k / (16 * POWER_STEPS)) * (to - from));
    }
  } else if (type === 0 && target instanceof PDFStream) {
    const domain = numbersOf(doc, fn, 'Domain') as number[];
    const size = numbersOf(doc, fn, 'Size') as number[];
    if (size.length !== 1) return undefined;
    const encode = numbersOf(doc, fn, 'Encode');
    const [e0, e1] = encode === 'absent' ? [0, size[0]! - 1] : (encode as number[]);
    // The ends of the /Domain, past which the input is held, and every sample between.
    add(domain[0]!);
    if (domain[1]! > domain[0]! && e1 !== e0) {
      const inputs = Array.from({ length: size[0]! }, (_unused, k) => domain[0]! + ((k - e0!) * (domain[1]! - domain[0]!)) / (e1! - e0!));
      for (const x of e1! < e0! ? inputs.reverse() : inputs) if (!add(Math.min(Math.max(x, domain[0]!), domain[1]!))) return undefined;
    }
    add(domain[1]!);
  } else if (type === 3) {
    const domain = numbersOf(doc, fn, 'Domain') as number[];
    const raw = fn.get(N('Functions'));
    const functions = (raw instanceof PDFRef ? doc.context.lookup(raw) : raw) as PDFArray;
    const encode = numbersOf(doc, fn, 'Encode') as number[];
    const edges = [domain[0]!, ...(numbersOf(doc, fn, 'Bounds') as number[]), domain[1]!];
    for (let i = 0; i < functions.size(); i++) {
      const [start, end] = [edges[i]!, edges[i + 1]!];
      add(start);
      if (!(end > start) || end < from || start > to) continue;
      const [e0, e1] = [encode[2 * i]!, encode[2 * i + 1]!];
      const through = (x: number) => e0 + ((x - start) * (e1 - e0)) / (end - start);
      const [a, b] = [through(Math.max(start, from)), through(Math.min(end, to))];
      const part = functionKnots(doc, functions.get(i), Math.min(a, b), Math.max(a, b), depth + 1);
      if (!part) return undefined;
      // Back from the part's input to this function's.
      if (e1 !== e0) for (const x of e1 < e0 ? part.reverse() : part) if (!add(start + ((x - e0) * (end - start)) / (e1 - e0))) return undefined;
      add(end);
    }
  } else {
    return undefined;
  }
  if (to > knots[knots.length - 1]!) knots.push(to);
  return knots;
}

/** The results of the one-input function `value` at `x`, as pdf.js computes them (`resultsAt`). */
export function functionResults(doc: PDFDocument, value: PDFObject | undefined, x: number): number[] | undefined {
  return resultsAt(doc, value, x);
}

// What `functionJumps` found for a function's dictionary.
const jumpsFound = new WeakMap<PDFDict, boolean>();

/**
 * Whether the function `value` can give two inputs that a 32-bit float
 * cannot tell apart results more than JUMP_TOLERANCE apart, or cannot be
 * shown not to. pdf.js computes with the input as a double and PDFium as a
 * float, so where a function jumps the content can name an input the two
 * put on different sides of the jump:
 *
 *   - a stitching function picks its part by comparing the input with
 *     /Bounds. With `/Bounds [0.50000001]` over a part that gives 0 and one
 *     that gives 1, the tint 0.5 is the first part to pdf.js and the second
 *     to PDFium, whose float reads both numbers as one: black to the signer
 *     and white in Chrome. Rounding the bound does not help (`/Bounds
 *     [0.5]` and the tint 0.49999999 part the same way). What matters is
 *     that the parts on either side of a bound give the same result there,
 *     and a part too narrow to count (THIN_PART; none at all between two
 *     equal bounds, the way WeasyPrint writes a hard colour stop)
 *     is skipped, with the parts next to it held to its results as well;
 *   - a sampled function whose samples lie closer together than a float's
 *     rounding of the input (a /Domain a millionth wide).
 *
 * A Type 2 function's power is held to the same by `exponentialFault`, and
 * a calculator function by ps-function.ts. A function that jumps is no
 * tint transform (colour-check.ts refuses it there, where content chooses
 * the input), and a shading may run one only between ends that lie clear
 * of the jump (`stitchedEndsFault`): the hard stops of a gradient fall
 * where they are drawn, a pixel's width at most apart in the two viewers.
 * Decodes sampled functions: run it under a decode budget.
 */
export function functionJumps(doc: PDFDocument, value: PDFObject | undefined, depth = 0): boolean {
  const target = value instanceof PDFRef ? doc.context.lookup(value) : value;
  const fn = dictionaryOf(target);
  if (!fn) return false;
  if (depth > MAX_FUNCTION_DEPTH) return true;
  const known = jumpsFound.get(fn);
  if (known !== undefined) return known;
  const type = kindNumber(doc, fn, 'FunctionType');
  let jumps = false;
  if (type === 0) {
    const domain = numbersOf(doc, fn, 'Domain');
    const size = numbersOf(doc, fn, 'Size');
    jumps = domain === 'absent' || size === 'absent' || !domain || !size || size.some((count, i) => {
      const [low, high] = [domain[2 * i]!, domain[2 * i + 1]!];
      return !((count - 1) * Math.max(1, Math.abs(low), Math.abs(high)) <= MAX_SAMPLE_DENSITY * (high - low));
    });
  } else if (type === 3) {
    jumps = stitchingJumps(doc, fn, depth);
  }
  jumpsFound.set(fn, jumps);
  return jumps;
}

/** `functionJumps` for a stitching function `stitchingFault` passes; true, too, for one it refuses. */
function stitchingJumps(doc: PDFDocument, fn: PDFDict, depth: number): boolean {
  if (stitchingFault(doc, fn, depth) !== undefined) return true;
  const raw = fn.get(N('Functions'));
  const functions = (raw instanceof PDFRef ? doc.context.lookup(raw) : raw) as PDFArray;
  const domain = numbersOf(doc, fn, 'Domain') as number[];
  const encode = numbersOf(doc, fn, 'Encode') as number[];
  const range = numbersOf(doc, fn, 'Range');
  const edges = [domain[0]!, ...(numbersOf(doc, fn, 'Bounds') as number[]), domain[1]!];
  const count = functions.size();
  const thin = (i: number) => !(edges[i + 1]! - edges[i]! > THIN_PART * Math.max(1, Math.abs(edges[i]!), Math.abs(edges[i + 1]!)));
  // Bounds out of order leave parts no input reaches in one viewer or the other.
  if (edges.some((edge, i) => i > 0 && edge < edges[i - 1]!)) return true;
  for (let i = 0; i < count; i++) if (functionJumps(doc, functions.get(i), depth + 1)) return true;
  // Each run of thin parts, with the end of the part before it and the
  // start of the part after: every result there must be one result.
  for (let i = 0; i <= count;) {
    let next = i;
    while (next < count && thin(next)) next++;
    const results: Array<number[] | undefined> = [];
    if (i > 0) results.push(resultsAt(doc, functions.get(i - 1), encode[2 * i - 1]!, depth + 1));
    for (let part = i; part < next; part++) {
      results.push(resultsAt(doc, functions.get(part), encode[2 * part]!, depth + 1), resultsAt(doc, functions.get(part), encode[2 * part + 1]!, depth + 1));
    }
    if (next < count) results.push(resultsAt(doc, functions.get(next), encode[2 * next]!, depth + 1));
    i = next + 1;
    // One end of the first or the last part: no bound there.
    if (results.length < 2) continue;
    const first = results[0];
    if (!first || results.some((result) => result?.length !== first.length)) return true;
    for (let j = 0; j < first.length; j++) {
      const values = results.map((result) => result![j]!);
      const unit = range !== 'absent' && range ? Math.max(1, range[2 * j + 1]! - range[2 * j]!) : 1;
      if (!(Math.max(...values) - Math.min(...values) <= JUMP_TOLERANCE * unit)) return true;
    }
  }
  return false;
}

/** How far, for each unit of a bound, the ends of a shading's /Domain must lie from a bound its function jumps at, and how wide that /Domain must be. */
const CLEAR_OF_BOUND = 1e-5;
const MIN_STITCHED_DOMAIN = 1e-3;

/**
 * What is wrong with running the function `value` over `t0` to `t1`, the
 * /Domain of an axial or radial shading, or undefined. A function that
 * does not jump (`functionJumps`) can be run over anything. One that does,
 * a gradient with hard colour stops, is drawn alike while its jumps fall
 * between the ends, where each viewer puts them a pixel's width at most
 * from the other. An end within a float's rounding of a jump is another
 * matter: both viewers paint everything past an extended end with the
 * colour there, and `/Domain [0 0.49999999]` over `/Bounds [0.5]` is the
 * first part's colour to pdf.js and the second's to PDFium, across the
 * page. Nor may the /Domain be so narrow that a float's rounding covers
 * it. A stitching function inside the one named may not jump at all.
 *
 * An end that is a bound, and an end of the function's own /Domain as
 * well, is clear: the way cairo and WeasyPrint write a colour stop at 0%
 * or 100% (`/Bounds [0]`, `[1]` or `[0 0]` over `/Domain [0 1]`). Both
 * viewers run the function first at the start itself, which each has
 * brought within the function's /Domain, so it is the bound's own number
 * in both and both take the part after it; and neither runs it at the far
 * end (pdf.js stops a step of 840 short, PDFium one of 256). Where the
 * shading starts at a bound inside the function's /Domain there is no
 * such clamp: pdf.js reads the start as a float, which may fall below the
 * bound it compares as a double (0.7 does), and takes the part before.
 */
export function stitchedEndsFault(doc: PDFDocument, value: PDFObject | undefined, t0: number, t1: number): string | undefined {
  if (!functionJumps(doc, value)) return undefined;
  const fn = functionDict(doc, value)!;
  const refusal = 'A shading runs a function that jumps where a float cannot tell its inputs apart';
  if (kindNumber(doc, fn, 'FunctionType') !== 3 || stitchingFault(doc, fn) !== undefined) return refusal;
  const raw = fn.get(N('Functions'));
  const functions = (raw instanceof PDFRef ? doc.context.lookup(raw) : raw) as PDFArray;
  // Every part and every bound is looked at again for each shading that runs the function.
  spendWork(WORK.number * 3 * functions.size());
  if (functions.asArray().some((part) => functionJumps(doc, part, 1))) return refusal;
  if (!(t1 - t0 >= MIN_STITCHED_DOMAIN * Math.max(1, Math.abs(t0), Math.abs(t1)))) return refusal;
  const bounds = numbersOf(doc, fn, 'Bounds') as number[];
  const domain = numbersOf(doc, fn, 'Domain') as number[];
  const clear = [t0, t1].every((end, i) => bounds.every((bound) =>
    (bound === end && end === domain[i]) || Math.abs(end - bound) >= CLEAR_OF_BOUND * Math.max(1, Math.abs(bound))));
  return clear ? undefined : refusal;
}

/** How many values a function takes and gives. */
export interface FunctionCounts {
  inputs: number;
  outputs: number;
}

// What `functionCounts` and `outputBounds` found for a function's
// dictionary; null while one is being worked out (a function that runs
// itself) and for one that has none. A stitching function can name the same
// parts again at every level, so each is worked out once.
const countsFound = new WeakMap<PDFDict, FunctionCounts | null>();
const boundsFound = new WeakMap<PDFDict, number[] | null>();

/**
 * How many values the function `value` (a dictionary, a stream, or a
 * reference to one) takes and gives, as both viewers count them; undefined
 * for what is no function of type 0, 2, 3 or 4, or is a stitching function
 * whose parts do not each take one value and give as many as each other.
 * pdf.js never counts: it reads the inputs it expects and writes the
 * results the function has, into the colour it is building. PDFium refuses
 * a function given another number of inputs than its `/Domain` has pairs,
 * and sets no colour from one whose results are fewer than the colour's
 * components.
 */
export function functionCounts(doc: PDFDocument, value: PDFObject | undefined, depth = 0): FunctionCounts | undefined {
  const fn = functionDict(doc, value);
  if (!fn || depth > MAX_FUNCTION_DEPTH) return undefined;
  const known = countsFound.get(fn);
  if (known !== undefined) return known ?? undefined;
  countsFound.set(fn, null);
  const pairs = (key: string): number | undefined => {
    const numbers = numbersOf(doc, fn, key);
    return numbers !== 'absent' && numbers?.length && numbers.length % 2 === 0 ? numbers.length / 2 : undefined;
  };
  const type = kindNumber(doc, fn, 'FunctionType');
  let counts: FunctionCounts | undefined;
  if (type === 0 || type === 4) {
    const [inputs, outputs] = [pairs('Domain'), pairs('Range')];
    if (inputs !== undefined && outputs !== undefined) counts = { inputs, outputs };
  } else if (type === 2) {
    const c0 = numbersOf(doc, fn, 'C0');
    const outputs = c0 === 'absent' ? 1 : c0?.length;
    if (outputs) counts = { inputs: 1, outputs };
  } else if (type === 3) {
    const raw = fn.get(N('Functions'));
    const functions = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
    const parts = functions instanceof PDFArray ? functions.asArray().map((part) => functionCounts(doc, part, depth + 1)) : [];
    const outputs = parts[0]?.outputs;
    if (outputs !== undefined && parts.every((part) => part?.inputs === 1 && part.outputs === outputs)) counts = { inputs: 1, outputs };
  }
  // A function too deep to follow may be one when it is reached from nearer.
  if (counts || depth === 0) countsFound.set(fn, counts ?? null);
  else countsFound.delete(fn);
  return counts;
}

/**
 * A low and a high end for each result of the function `value`, which no
 * value either viewer computes from it lies outside; undefined when that
 * cannot be said. A sampled and a calculator function are held to their
 * `/Range` by both viewers; an exponential one runs between the values
 * `exponentialSpan` gives; a stitching one gives what its parts give.
 */
export function outputBounds(doc: PDFDocument, value: PDFObject | undefined, depth = 0): number[] | undefined {
  const fn = functionDict(doc, value);
  if (!fn || depth > MAX_FUNCTION_DEPTH) return undefined;
  const known = boundsFound.get(fn);
  if (known !== undefined) return known ?? undefined;
  boundsFound.set(fn, null);
  const type = kindNumber(doc, fn, 'FunctionType');
  let bounds: number[] | undefined;
  if (type === 0 || type === 4) {
    const range = numbersOf(doc, fn, 'Range');
    if (range !== 'absent' && range?.length && orderedPairs(range)) bounds = range;
  } else if (type === 2) {
    const span = exponentialSpan(doc, fn);
    if (span) bounds = span.from.flatMap((low, i) => [Math.min(low, span.to[i]!), Math.max(low, span.to[i]!)]);
  } else if (type === 3) {
    const raw = fn.get(N('Functions'));
    const functions = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
    const parts = functions instanceof PDFArray ? functions.asArray().map((part) => outputBounds(doc, part, depth + 1)) : [];
    const first = parts[0];
    if (first && parts.every((part) => part?.length === first.length)) {
      bounds = first.map((_end, i) => (i % 2 === 0 ? Math.min : Math.max)(...parts.map((part) => part![i]!)));
    }
  }
  if (bounds || depth === 0) boundsFound.set(fn, bounds ?? null);
  else boundsFound.delete(fn);
  return bounds;
}

/**
 * What is wrong with a stitching (Type 3) function, or undefined. pdf.js
 * runs `/Functions[i]` for the i-th interval `/Bounds` cuts and throws when
 * there is none, or reads a missing `/Encode` entry as undefined; PDFium
 * refuses the function unless `/Bounds` is one number short of `/Functions`
 * and `/Encode` has a pair for each, and unless each part takes one value
 * and all give as many (`functionCounts`). `/Encode` may not send a Type 2
 * or a Type 4 function outside its own `/Domain`, to which PDFium alone
 * clamps: pdf.js evaluates either with the input as it comes (a calculator
 * function run through `/Encode [0 2]` gives the signer one colour and
 * Chrome another). And a `/Range`, to which again only PDFium clamps the
 * result (pdf.js paints a part's 1 where PDFium paints the 0.2 that
 * `/Range [0 0.2]` leaves of it), must hold whatever the parts give
 * (`outputBounds`).
 */
function stitchingFault(doc: PDFDocument, dict: PDFDict, depth = 0): string | undefined {
  const domain = numbersOf(doc, dict, 'Domain');
  if (domain === 'absent' || domain?.length !== 2 || !orderedPairs(domain)) {
    return 'A Type 3 function\'s /Domain is not two numbers in order';
  }
  const raw = dict.get(N('Functions'));
  const functions = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  const count = functions instanceof PDFArray ? functions.size() : 0;
  const bounds = numbersOf(doc, dict, 'Bounds');
  const encode = numbersOf(doc, dict, 'Encode');
  if (count === 0 || bounds === 'absent' || encode === 'absent' || bounds?.length !== count - 1 || encode?.length !== 2 * count) {
    return 'A Type 3 function\'s /Bounds and /Encode do not fit its /Functions';
  }
  spendWork(WORK.part * count);
  for (let i = 0; i < count; i++) {
    const inner = unclampedDomain(doc, functionDict(doc, (functions as PDFArray).get(i)));
    if (inner === 'unfit') return 'A Type 3 function runs a calculator function that does not take one input';
    const [low, high] = [Math.min(encode[2 * i]!, encode[2 * i + 1]!), Math.max(encode[2 * i]!, encode[2 * i + 1]!)];
    if (inner && !(inner[0] <= low && high <= inner[1])) {
      return 'A Type 3 function\'s /Encode reaches outside the /Domain of a function it runs';
    }
  }
  const counts = functionCounts(doc, dict);
  if (!counts) {
    // A part that is at fault itself says more than that the parts do not fit.
    for (const part of depth < MAX_FUNCTION_DEPTH ? (functions as PDFArray).asArray() : []) {
      const target = part instanceof PDFRef ? doc.context.lookup(part) : part;
      const partDict = dictionaryOf(target);
      const fault = partDict ? functionFault(doc, partDict, target instanceof PDFStream ? target : undefined, depth + 1) : undefined;
      if (fault) return fault;
    }
    return 'A Type 3 function runs functions that do not each take one value and give as many as each other';
  }
  const range = numbersOf(doc, dict, 'Range');
  if (range === 'absent') return undefined;
  const given = outputBounds(doc, dict);
  const holds = range?.length === 2 * counts.outputs && orderedPairs(range) && given?.length === range.length
    && range.every((end, i) => (i % 2 === 0 ? end - RANGE_SLACK <= given[i]! : given[i]! <= end + RANGE_SLACK));
  return holds ? undefined : 'A Type 3 function\'s /Range does not hold the values its functions give';
}

/** What is wrong with a function of type 0, 2 or 3 by its own dictionary (`stream` when it is a stream's), or undefined. `depth` counts the stitching functions it was reached through. */
function functionFault(doc: PDFDocument, dict: PDFDict, stream?: PDFStream, depth = 0): string | undefined {
  const functionType = kindNumber(doc, dict, 'FunctionType');
  return functionType === 0 ? sampledFault(doc, dict, stream)
    : functionType === 2 ? exponentialFault(doc, dict)
      : functionType === 3 ? stitchingFault(doc, dict, depth) : undefined;
}

/**
 * What is wrong with a shading's arrays, or undefined (see the module
 * comment). Its `/Domain` is colour-check.ts's: the shape and order of it,
 * and that it stays inside the `/Domain` of each function the shading runs.
 */
function shadingFault(doc: PDFDocument, dict: PDFDict): string | undefined {
  if (!absentOrCount(doc, dict, 'BBox', 4)) return 'A shading\'s /BBox is not four numbers';
  const type = kindNumber(doc, dict, 'ShadingType');
  if (type !== 2 && type !== 3) return undefined;
  const coords = numbersOf(doc, dict, 'Coords');
  if (coords === 'absent' || coords?.length !== (type === 2 ? 4 : 6)) {
    return 'A shading\'s /Coords is not the four numbers an axial shading takes, or the six a radial one does';
  }
  return undefined;
}

/** The longest a side of a pattern's /Matrix may be: a scale of a thousand million is no pattern to pdf.js. */
const MAX_PATTERN_SCALE = 1e6;
/**
 * The furthest a pattern's /Matrix may move it: up to here a 32-bit float,
 * which PDFium and the canvas both place a pattern with, steps by a
 * quarter of a unit, and the two were seen to put a gradient's hard edge
 * two pixels apart at most; at four times this they put it four apart, at
 * sixteen times fourteen, and a cover that ends in such an edge then
 * covers a line in one and not in the other. Chrome, Firefox, cairo and
 * WeasyPrint write an SVG's gradients and hatches in the SVG's own
 * units and move them back with this matrix, by two million units for a
 * plan in national grid metres.
 */
const MAX_PATTERN_MOVE = 2 ** 22;
/** The shortest a side of a pattern's /Matrix may be: far above where a 32-bit float, which PDFium and the canvas compute in, loses it. */
const MIN_PATTERN_SCALE = 1e-9;
/**
 * The least the sine of the angle between the two sides of a pattern's
 * /Matrix may be: for a shading, ten times where pdf.js was seen to stop
 * painting; for a tiling pattern, where PDFium's gaps between the cells
 * were seen to darken a white fill by a seventh.
 */
const MIN_SHADING_PATTERN_SINE = 1e-3;
const MIN_TILING_PATTERN_SINE = 0.1;

/**
 * What is wrong with the six numbers of a pattern's /Matrix, or undefined.
 * A matrix with no inverse is nothing to pdf.js, whose canvas cannot turn
 * it around to fill through it: the fill paints nothing. PDFium paints a
 * shading pattern through `[1 0 0 0 0 0]` all the same (an extended
 * shading covers what is filled), so a white cover hides a clause in
 * Chrome alone. The two part the same way, each in the floats it computes
 * with, for a matrix whose sides are nearly parallel (`[1 2 2 4.0000001 0
 * 0]`), one scaled past a thousand million, one moved further than a float
 * places it to a part of a unit (MAX_PATTERN_MOVE), and one scaled
 * below what a float holds; and through a matrix that all but folds a
 * tiling pattern's cell flat PDFium tiles with gaps that pdf.js does not
 * leave. The sides here are the matrix's two rows, the images of the
 * pattern's x and y axes.
 */
function patternMatrixFault(matrix: readonly number[], tiling: boolean): string | undefined {
  const [a, b, c, d, e, f] = matrix.map(Math.fround) as [number, number, number, number, number, number];
  const [u, v] = [Math.hypot(a, b), Math.hypot(c, d)];
  const sine = Math.abs(a * d - b * c) / (u * v);
  if (!(u >= MIN_PATTERN_SCALE && v >= MIN_PATTERN_SCALE) || !(sine >= (tiling ? MIN_TILING_PATTERN_SINE : MIN_SHADING_PATTERN_SINE))) {
    return 'A pattern\'s /Matrix has no inverse, or next to none';
  }
  if (!(u <= MAX_PATTERN_SCALE && v <= MAX_PATTERN_SCALE && Math.abs(e) <= MAX_PATTERN_MOVE && Math.abs(f) <= MAX_PATTERN_MOVE)) {
    return 'A pattern\'s /Matrix scales or moves further than viewers follow alike';
  }
  return undefined;
}

/**
 * The longest a side of a tiling pattern's cell may be, and the shortest
 * its step, through the pattern's own /Matrix. PDFium paints no pattern
 * whose cell, in pixels, is more than a 32-bit integer counts, where pdf.js
 * paints it or, for a cell of a thousand million, never finishes the page;
 * and steps of a thousandth of a point are minutes of work to both. How
 * large the cell and the steps are on the page depends on the matrix the
 * pattern is set through as well (Ghostscript writes a page at ten units
 * to the point, inside a form drawn at a tenth), which only the check that
 * follows the content knows: pdfjs-paint-check.ts holds them to what both
 * viewers tile there, when a copy is written. These are the bounds no such
 * matrix makes good, held at every seal.
 */
const MAX_TILING_CELL_SIDE = 2 ** 20;
const MIN_TILING_STEP = 1e-4;

/** What is wrong with a tiling pattern's own numbers, or undefined (see the module comment). */
function tilingFault(doc: PDFDocument, dict: PDFDict): string | undefined {
  const box = numbersOf(doc, dict, 'BBox');
  if (box === 'absent' || box?.length !== 4 || !(box[0]! < box[2]! && box[1]! < box[3]!)) {
    return 'A tiling pattern\'s /BBox is not four numbers, the lower-left corner first, with some area';
  }
  const steps: number[] = [];
  for (const key of ['XStep', 'YStep']) {
    const step = directNumber(dict, key);
    if (step === undefined || step === 0) return `A tiling pattern's /${key} is not a direct number other than 0`;
    steps.push(Math.abs(step));
  }
  // The cell and the steps as the page sees them: through the /Matrix,
  // which `geometryFault` has held to six numbers with an inverse.
  const matrix = numbersOf(doc, dict, 'Matrix');
  const [a, b, c, d] = matrix === 'absent' || matrix?.length !== 6 ? [1, 0, 0, 1] : matrix;
  const [u, v] = [Math.hypot(a!, b!), Math.hypot(c!, d!)];
  const sized = (box[2]! - box[0]!) * u <= MAX_TILING_CELL_SIDE && (box[3]! - box[1]!) * v <= MAX_TILING_CELL_SIDE
    && steps[0]! * u >= MIN_TILING_STEP && steps[1]! * v >= MIN_TILING_STEP;
  if (!sized) return 'A tiling pattern\'s cell is larger, or its steps smaller, than viewers tile alike';
  const tilingType = directNumber(dict, 'TilingType');
  if (tilingType === undefined || !Number.isInteger(tilingType)) return 'A tiling pattern\'s /TilingType is not a direct integer';
  return undefined;
}

/**
 * What is wrong with the numbers of `dict`, one dictionary of a canonical
 * copy (`stream` when it is a stream's), or undefined when pdf.js and
 * PDFium read them alike: see the module comment for each rule. Told by the
 * keys a viewer tells them by (`/PatternType`, `/Subtype /Form`,
 * `/ShadingType`, `/FunctionType`, `/Subtype /Type3` or `/CharProcs`),
 * whatever else the dictionary is: holding an object no viewer reads that
 * way to the rule can only refuse more. Decodes sampled functions: run it
 * under a decode budget.
 */
export function geometryFault(doc: PDFDocument, dict: PDFDict, stream?: PDFStream): string | undefined {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const patternType = kindNumber(doc, dict, 'PatternType');
  if (patternType === 1 || patternType === 2) {
    const matrix = numbersOf(doc, dict, 'Matrix');
    if (matrix !== 'absent' && matrix?.length !== 6) return 'A pattern\'s /Matrix is not six numbers';
    const fault = matrix === 'absent' ? undefined : patternMatrixFault(matrix!, patternType === 1);
    if (fault) return fault;
  }
  if (stream && patternType === 1) {
    const fault = tilingFault(doc, dict);
    if (fault) return fault;
  }
  const subtype = resolve(dict.get(SUBTYPE));
  if (stream && subtype === N('Form')) {
    const box = numbersOf(doc, dict, 'BBox');
    if (box !== 'absent' && box?.length !== 4) return 'A Form XObject\'s /BBox is not four numbers';
    if (!absentOrCount(doc, dict, 'Matrix', 6)) return 'A Form XObject\'s /Matrix is not six numbers';
    if (box === 'absent' && dict.get(N('Group')) !== undefined) return 'A Form XObject with a /Group has no /BBox';
  }
  if (dict.get(N('ShadingType')) !== undefined) {
    const fault = shadingFault(doc, dict);
    if (fault) return fault;
  }
  const fault = functionFault(doc, dict, stream);
  if (fault) return fault;
  if (subtype === N('Type3') || isPlainDict(resolve(dict.get(N('CharProcs'))))) {
    const matrix = numbersOf(doc, dict, 'FontMatrix');
    if (matrix === 'absent' || matrix?.length !== 6) return 'A Type3 font\'s /FontMatrix is not six numbers';
  }
  return undefined;
}
