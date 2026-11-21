/**
 * A count of the work a check does on one copy, kept where the work is
 * done, so that what is charged grows with whatever makes the work grow.
 *
 * The colour rules (colour-check.ts) run on every copy of an envelope at
 * every seal, in one job with one time limit, and much of what they do is
 * sized by the file in ways no other limit follows: a function's results
 * are followed point by point, a calculator program is run again for every
 * stretch of its inputs, a table is compared corner by corner, and one
 * such function may be named by thousands of colour spaces. A charge made
 * by the caller, so much for each function or stretch, misses whatever the
 * caller does not see (a program of 19,000 tokens costs a stretch a
 * thousand times one of twelve; a function of 20,000 results costs a point
 * as many times one of three). So the readers themselves say what they
 * spend: each array of numbers read, each byte decoded, each token of a
 * program run, each colour tried. With no budget open (every other caller
 * of those readers) nothing is counted.
 *
 * A step is a third of a microsecond or a little more: WORK gives what
 * each kind of work is charged, each from what it was measured to take
 * beside the others, so that whatever a copy spends its steps on, as many
 * steps take about as long.
 *
 * Synchronous: a budget is open for the length of one call, on one stack.
 * Leaf module: no imports.
 */

/** What each kind of work is charged, in steps (0.36 µs each for a book of calculator inks, 0.44 µs at the most measured). */
export const WORK = {
  /** Reading an array of direct numbers (pdf-values.ts, `directNumbers`): the call, and each number. */
  numbers: 0.35,
  number: 0.1,
  /** Looking an entry of a dictionary up by its key (geometry-check.ts, `numbersOf` and its like). */
  entry: 0.8,
  /**
   * Decoding a stream for a rule (pdf-values.ts, `decodedAsPdfjs`): the
   * call, and for each filter of the stream each byte it may take or give
   * (`FILTER_WORK`); and a byte copied or looked at once.
   */
  decode: 5,
  byte: 0.005,
  /** A calculator program followed once (ps-function.ts, `followed`): the call, each byte split into tokens, each token run, and each value a `roll` or `copy` moves. */
  program: 3,
  programByte: 0.008,
  programToken: 0.27,
  programMove: 0.03,
  /** A function asked for its results at one input, or for the points between two (geometry-check.ts, `resultsAt`, `functionOutputs`): the call. */
  call: 3,
  /** A result worked out at one input; a bit of a sample that is not a byte; a result copied into a point between two inputs. */
  result: 0.3,
  sampleBit: 0.06,
  pointResult: 0.1,
  /** A part of a stitching function looked at (geometry-check.ts, `stitchingFault`). */
  part: 1,
  /** A sample read, or an input stepped along, where the two readings of a sampled function of several inputs are compared (geometry-check.ts, `readingsApart`). */
  tableStep: 0.014,
  /** A /Lab colour worked out as both viewers paint it (content-lexer.ts, `labViewersApart`). */
  labColour: 1.8,
  /** One of the steps `matrixShaperFault` reports (icc-profile.ts, SHAPER_WALK_STEPS), each 0.6 µs. */
  shaperStep: 1.7,
} as const;

/**
 * What a filter is charged for each byte it takes or gives, whichever is
 * more, from the dearest shape of its data found for pdf-lib's decoder:
 * Flate 2.1 ns a byte (a long run), LZW 7.7 (data that does not compress),
 * ASCIIHex 1.9, ASCII85 17, and RunLength 25, where every block of the
 * data, be it one byte long, is a call of its own (blocks of 128 take
 * 0.7 ns a byte).
 */
export const FILTER_WORK: Readonly<Record<string, number>> = {
  FlateDecode: 0.006, LZWDecode: 0.022, ASCIIHexDecode: 0.006, ASCII85Decode: 0.04, RunLengthDecode: 0.07,
};
/** For a filter with no entry above, should pdf-lib come to decode one: the dearest. */
export const FILTER_WORK_UNKNOWN = 0.07;
/**
 * How much smaller than what it takes a filter's result can be: a chain of
 * filters is charged as if every one before the last gave this many bytes
 * for each the next gives (RunLength gives one for two at the least,
 * ASCIIHex one for two, ASCII85 four for five).
 */
export const FILTER_SHRINKS = 3;

let open: { left: number; exceeded: () => Error } | undefined;

/**
 * Run `work` with `steps` to spend (`spendWork`); `exceeded` makes the
 * error thrown when they run out. A budget opened inside another stands in
 * for it until it closes, and what was spent of it then counts against the
 * outer one too.
 */
export function withWorkBudget<T>(steps: number, exceeded: () => Error, work: () => T): T {
  const outer = open;
  const own = { left: steps, exceeded };
  open = own;
  try {
    return work();
  } finally {
    open = outer;
    if (outer) outer.left -= steps - Math.max(own.left, 0);
  }
}

/** Count `steps` against the open budget, if there is one; throws its error once they are spent. */
export function spendWork(steps: number): void {
  if (open && (open.left -= steps) < 0) throw open.exceeded();
}

/** What is left of the open budget, for tests and measurements; undefined with none open. */
export function workLeft(): number | undefined {
  return open?.left;
}
