/**
 * Whether pdf.js 4.10 and PDFium compute the same values from a PostScript
 * calculator function (/FunctionType 4), told from the program alone.
 *
 * The two interpreters are different programs. pdf.js keeps JavaScript
 * values on its stack (doubles, and real booleans), PDFium 32-bit floats
 * only; `0 not` is -1 to pdf.js (a bitwise not) and 1 to PDFium (a logical
 * one), `2 -1 bitshift` is 1 and 0, a word neither knows stops pdf.js and
 * is the number 0 to PDFium, and a stack that runs dry throws in pdf.js
 * and reads as 0 in PDFium. A tint transform or a shading function built
 * on any of these paints black in one viewer and white in the other.
 *
 * Sampling the two on a grid of inputs cannot show them equal: a function
 * that jumps (`dup 0.5 lt {pop 0} {pop 1} ifelse`) is read alike at every
 * grid point and differently at the one input, a hair below 0.5, that a
 * float rounds up to 0.5 and a double does not, and the content chooses its
 * inputs. So a program is accepted only when its outputs can be PROVEN
 * to agree for every input in its /Domain: it is run once on intervals,
 * each value carrying the range it can take and a bound on how far
 * PDFium's float can be from pdf.js's double. That proof exists for
 * programs without jumps:
 *
 *   - numbers written plainly (`12`, `-0.5`, `.25`; no exponent, radix or
 *     leading `+`), which both lexers read as the same number;
 *   - `add sub mul neg abs`, and `div` by a value that cannot be zero;
 *   - `dup exch pop`, and `index copy roll` whose counts are integers
 *     written in the program;
 *   - `cvr`, which changes nothing in either;
 *   - `sqrt` of a value that cannot be negative in either viewer, and `exp`
 *     of such a value to a positive power written in the program
 *     (`1 exch sub 2.2 exp`, a gamma, as PostScript tint transforms that
 *     Ghostscript copies into a Type 4 function have them): both are
 *     continuous there, so values a rounding apart stay close, though near
 *     zero a root spreads them, which the bound counts;
 *   - the clamp `dup c gt {pop c} if` (and `ge`, `lt`, `le`): the smaller,
 *     or larger, of the value and `c`, in which a comparison the two decide
 *     differently changes the result by no more than they already differ.
 *
 * This is what the spot-colour tint transforms of real producers use: the
 * `dup c mul exch` chains of Scribus, QuarkXPress and CorelDRAW, and the
 * `1.0 cvr exch sub ... N -1 roll` mixing of Adobe's DeviceN. Anything else
 * (`if` and `ifelse` in general, comparisons, booleans, bitwise operators,
 * `round truncate floor ceiling cvi idiv mod`, which jump, a root or power
 * of a value that may be negative, `ln log sin cos atan`) is refused. Chrome writes such programs, but only as the function
 * of a function-based shading (/ShadingType 1), which pdf.js never
 * evaluates; colour-check.ts leaves those alone.
 *
 * The stack is followed exactly, so it can neither run dry nor pass
 * pdf.js's 100 values (a clamp's `dup` counted, though the clamp leaves
 * as many values as it found), and must end holding at least the
 * function's outputs. Tokens must be separated by whitespace or braces: pdf.js splits
 * `1exch` into a number and an operator, PDFium reads one word.
 *
 * Worker-side and pure: work-budget.ts only, which counts what following
 * a program takes when a caller has a budget open.
 */

import { WORK, spendWork } from './work-budget';

/** A value on the stack, for every input in the function's /Domain at once. */
interface Value {
  /** The least and greatest pdf.js's double can be. */
  lo: number;
  hi: number;
  /** How far PDFium's float can be from pdf.js's double. */
  err: number;
  /**
   * Bounds that hold for the value each viewer computes, in its own
   * arithmetic: what tells that `1 exch sub` of a tint is not negative in
   * either, which `lo` less `err` cannot (it is a hair below zero).
   */
  min: number;
  max: number;
  /** Set when it is an integer written in the program, which both hold exactly. */
  int?: number;
}

/** pdf.js throws when a push would pass 100 values, and when a `copy` would reach 100. */
const MAX_STACK = 99;
/** The most a program's tokens may number (Adobe's eight-ink DeviceN transforms run to a few hundred). */
const MAX_TOKENS = 20_000;
/** No value may grow past this, far below where a float overflows. */
const MAX_MAGNITUDE = 1e12;
/**
 * How far apart the two viewers' outputs may be, per unit of the output's
 * /Range (at least 1): a quarter of one 8-bit colour step, which no eye and
 * no threshold can turn into shown and hidden.
 */
const TOLERANCE = 1e-3;

/** A number both lexers read alike: digits with at most one point, an optional minus. */
const PLAIN_NUMBER = /^-?(?:\d+\.?\d*|\.\d+)$/;
const PLAIN_INTEGER = /^-?\d+$/;
const COMPARISONS = new Set(['gt', 'ge', 'lt', 'le']);

const magnitude = (v: Value) => Math.max(Math.abs(v.lo), Math.abs(v.hi));
/** A bound on the rounding of one float operation whose result is at most `m` in size (one unit in the last place). */
const rounding = (m: number) => m * 2 ** -23 + 1e-37;
/**
 * A bound on what both viewers compute, from a bound `v` on the exact
 * result: rounding never crosses a number a float holds exactly (0, 1, one
 * half), so such a bound stands; any other is moved outward by a rounding.
 */
const sureLow = (v: number) => (Math.fround(v) === v ? v : v - rounding(Math.abs(v)));
const sureHigh = (v: number) => (Math.fround(v) === v ? v : v + rounding(Math.abs(v)));
/** The most a power written in a program may be: far past any gamma. */
const MAX_POWER = 16;

function tokens(program: Uint8Array): string[] | undefined {
  const out: string[] = [];
  let word = '';
  const end = () => {
    if (word) out.push(word);
    word = '';
  };
  for (const c of program) {
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      end();
    } else if (c === 0x7b || c === 0x7d) {
      end();
      out.push(String.fromCharCode(c));
    } else if (c > 0x20 && c < 0x7f && !'%()<>[]/'.includes(String.fromCharCode(c))) {
      word += String.fromCharCode(c);
    } else {
      // A NUL or form feed (whitespace to PDFium only), a comment, a
      // delimiter or a byte outside ASCII.
      return undefined;
    }
    if (out.length > MAX_TOKENS) return undefined;
  }
  end();
  return out;
}

function literal(token: string | undefined): Value | undefined {
  if (token === undefined || token.length > 32 || !PLAIN_NUMBER.test(token)) return undefined;
  const value = Number.parseFloat(token);
  if (!Number.isFinite(value) || Math.abs(value) > MAX_MAGNITUDE) return undefined;
  // PDFium reads the same digits as a float: off by its rounding, and by
  // one more unit for how it converts.
  const err = Math.abs(Math.fround(value) - value) + rounding(Math.abs(value));
  const exact = PLAIN_INTEGER.test(token) && Math.abs(value) <= 2 ** 24;
  const [min, max] = [sureLow(value), sureHigh(value)];
  return exact ? { lo: value, hi: value, err: 0, int: value, min, max } : { lo: value, hi: value, err, min, max };
}

/** A new value: its range and error in pdf.js's terms, and the bounds `min` and `max` on the exact result. */
const computed = (lo: number, hi: number, err: number, min: number, max: number): Value => ({
  lo, hi, err: err + rounding(Math.max(Math.abs(lo), Math.abs(hi)) + err), min: sureLow(min), max: sureHigh(max),
});

/** Whether `pairs` are a low and a high end, in order, of numbers small enough to follow. */
const bounded = (pairs: readonly number[]) => pairs.length >= 2 && pairs.length % 2 === 0 &&
  pairs.every((v, i) => Number.isFinite(v) && Math.abs(v) <= MAX_MAGNITUDE && (i % 2 === 0 || pairs[i - 1]! <= v));

/**
 * Why pdf.js and PDFium cannot be shown to compute the same values from
 * `program` (a /FunctionType 4 stream's decoded data) for every input in
 * `domain` (`[min max ...]`, a pair per input), or undefined when they do,
 * to within TOLERANCE of each output's `range`.
 */
export function postScriptFunctionFault(
  program: Uint8Array, domain: readonly number[], range: readonly number[],
): string | undefined {
  if (!bounded(domain) || !bounded(range)) return 'a /Domain or /Range that is not pairs of numbers in order';
  const stack = followed(program, domain);
  if (typeof stack === 'string') return stack;
  const outputs = range.length / 2;
  if (stack.length < outputs) return 'fewer values left than the function has outputs';
  for (let i = 0; i < outputs; i++) {
    const value = stack[stack.length - outputs + i]!;
    const width = Math.max(1, range[2 * i + 1]! - range[2 * i]!);
    if (!(value.err <= TOLERANCE * width)) return 'values the two viewers round too differently';
  }
  return undefined;
}

/**
 * A low and a high end for each of the `outputs` values `program` gives,
 * as pdf.js computes them before it holds them to the function's /Range,
 * for inputs anywhere in `domain`; undefined for a program that cannot be
 * followed. Over a narrow `domain` the ends are close: colour-check.ts
 * follows a tint transform's results stretch by stretch with it.
 */
export function postScriptFunctionSpan(program: Uint8Array, domain: readonly number[], outputs: number): number[] | undefined {
  if (!bounded(domain)) return undefined;
  const stack = followed(program, domain);
  if (typeof stack === 'string' || stack.length < outputs) return undefined;
  return stack.slice(stack.length - outputs).flatMap((value) => [value.lo, value.hi]);
}

/** `program` run once for every input in `domain` at once: the stack it leaves, or why it cannot be followed. */
function followed(program: Uint8Array, domain: readonly number[]): Value[] | string {
  // Split and run anew at every call, whatever the stretch of inputs asked about.
  spendWork(WORK.program + WORK.programByte * program.length);
  const words = tokens(program);
  if (!words) return 'a byte its two readers split differently';
  spendWork(WORK.programToken * words.length);
  if (words.length < 2 || words[0] !== '{' || words[words.length - 1] !== '}') return 'no braces around the whole program';

  // The inputs: pdf.js rounds each to a float as PDFium holds it, but the
  // two read the operand's digits by different routines.
  const stack: Value[] = [];
  for (let i = 0; i < domain.length; i += 2) {
    const [lo, hi] = [domain[i]!, domain[i + 1]!];
    // Each viewer holds an input inside the /Domain: PDFium clamps it, and
    // the function's use gives pdf.js none outside (colour-check.ts).
    stack.push({ lo, hi, err: 2 * rounding(Math.max(Math.abs(lo), Math.abs(hi))), min: sureLow(lo), max: sureHigh(hi) });
  }
  let fault: string | undefined;
  const pop = (): Value => {
    const value = stack.pop();
    if (!value) fault ??= 'a stack that runs dry';
    return value ?? { lo: 0, hi: 0, err: 0, min: 0, max: 0 };
  };
  const push = (value: Value) => {
    if (!(magnitude(value) <= MAX_MAGNITUDE) || !(value.err <= MAX_MAGNITUDE)) fault ??= 'a value too large to follow';
    if (stack.length >= MAX_STACK) fault ??= 'a stack past 100 values';
    else stack.push(value);
  };
  /** A count written in the program, popped. */
  const count = (): number => {
    const value = pop();
    if (value.int === undefined) fault ??= 'a stack operator whose count the program computes';
    return value.int ?? 0;
  };

  for (let i = 1; i < words.length - 1 && !fault; i++) {
    const word = words[i]!;
    const number = literal(word);
    if (number) {
      push(number);
      continue;
    }
    switch (word) {
      case 'add':
      case 'sub': {
        const b = pop();
        const a = pop();
        push(word === 'add'
          ? computed(a.lo + b.lo, a.hi + b.hi, a.err + b.err, a.min + b.min, a.max + b.max)
          : computed(a.lo - b.hi, a.hi - b.lo, a.err + b.err, a.min - b.max, a.max - b.min));
        break;
      }
      case 'mul': {
        const b = pop();
        const a = pop();
        const products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
        const sure = [a.min * b.min, a.min * b.max, a.max * b.min, a.max * b.max];
        push(computed(
          Math.min(...products), Math.max(...products), magnitude(a) * b.err + magnitude(b) * a.err + a.err * b.err,
          Math.min(...sure), Math.max(...sure),
        ));
        break;
      }
      case 'div': {
        const b = pop();
        const a = pop();
        // The least the divisor can be in size, in either viewer.
        const least = (b.lo > 0 ? b.lo : -b.hi) - b.err;
        if (!(least > 1e-6)) {
          fault ??= 'a division by a value that may be zero';
          break;
        }
        const quotients = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];
        const [lo, hi] = [Math.min(...quotients), Math.max(...quotients)];
        // Nothing sure is said of a quotient: its range, a rounding wider.
        const slack = (a.err + Math.max(Math.abs(lo), Math.abs(hi)) * b.err) / least;
        push(computed(lo, hi, slack, lo - 2 * slack - rounding(Math.abs(lo)), hi + 2 * slack + rounding(Math.abs(hi))));
        break;
      }
      case 'neg': {
        const a = pop();
        push({ lo: -a.hi, hi: -a.lo, err: a.err, min: -a.max, max: -a.min });
        break;
      }
      case 'abs': {
        const a = pop();
        push({
          lo: a.lo > 0 ? a.lo : a.hi < 0 ? -a.hi : 0, hi: magnitude(a), err: a.err,
          min: a.min > 0 ? a.min : a.max < 0 ? -a.max : 0, max: Math.max(Math.abs(a.min), Math.abs(a.max)),
        });
        break;
      }
      case 'sqrt':
      case 'exp': {
        // A root, or a power written in the program, of a value neither
        // viewer can hold below zero (there one gives no number, and a
        // rounding decides which).
        const power = word === 'sqrt' ? { lo: 0.5, err: 0 } : pop();
        const a = pop();
        const p = power.lo;
        if (word === 'exp' && (('hi' in power && power.hi !== p) || !(p > 0) || p > MAX_POWER || literal(words[i - 1]) === undefined)) {
          fault ??= 'a power that is not a positive number written in the program';
          break;
        }
        if (!(a.min >= 0)) {
          fault ??= `${word === 'sqrt' ? 'a root' : 'a power'} of a value that may be negative`;
          break;
        }
        const top = Math.max(a.hi, a.max) + a.err;
        // How far apart two values `a.err` apart can land: by the slope
        // where the curve is steepest, and for a root (a power below 1) by
        // no more than the root of their distance, which holds at zero too.
        const slope = p >= 1 ? p * top ** (p - 1) * a.err : a.min > 0 ? p * a.min ** (p - 1) * a.err : Infinity;
        const spread = p >= 1 ? slope : Math.min(slope, a.err ** p);
        // And how far the two readings of the power itself move the result: |x^p ln x| is at most this.
        const byPower = power.err * Math.max(1 / (Math.E * p), top ** p * Math.abs(Math.log(Math.max(top, 1e-300))));
        const [lo, hi] = [Math.max(a.lo, 0) ** p, Math.max(a.hi, 0) ** p];
        // The two libraries' own results, each within a few roundings of exact.
        const library = 4 * rounding(top ** p);
        push(computed(lo, hi, spread + byPower + library, a.min === 0 ? 0 : a.min ** p - library, a.max ** p + library));
        break;
      }
      case 'cvr':
        break;
      case 'pop':
        pop();
        break;
      case 'exch': {
        const b = pop();
        const a = pop();
        push(b);
        push(a);
        break;
      }
      case 'dup': {
        // The clamp `dup c gt {pop c} if`: the top value, held to at most
        // (`gt`, `ge`) or at least (`lt`, `le`) the number `c`.
        const limit = literal(words[i + 1]);
        const compare = words[i + 2]!;
        if (limit && COMPARISONS.has(compare) && words[i + 3] === '{') {
          const again = literal(words[i + 5]);
          if (words[i + 4] !== 'pop' || !again || again.lo !== limit.lo || words[i + 6] !== '}' || words[i + 7] !== 'if') {
            fault ??= 'a conditional other than a clamp';
            break;
          }
          // pdf.js runs the clamp word by word and holds more on the way
          // than it leaves: `dup` is a copy, which throws where it would
          // reach 100 values; the number, and after the comparison the
          // `if`'s jump address, are then pushes onto 99 at most, which
          // pass. So the `dup` decides, as it does outside a clamp.
          if (stack.length >= MAX_STACK) {
            fault ??= 'a stack past 100 values';
            break;
          }
          const a = pop();
          const c = limit.lo;
          const least = compare === 'lt' || compare === 'le';
          push({
            lo: least ? Math.max(a.lo, c) : Math.min(a.lo, c),
            hi: least ? Math.max(a.hi, c) : Math.min(a.hi, c),
            err: Math.max(a.err, limit.err),
            // Each viewer keeps its own value or its own reading of `c`.
            min: least ? Math.max(a.min, limit.min) : Math.min(a.min, limit.min),
            max: least ? Math.max(a.max, limit.max) : Math.min(a.max, limit.max),
          });
          i += 7;
          break;
        }
        const a = pop();
        push(a);
        push(a);
        break;
      }
      case 'index': {
        const n = count();
        if (n < 0 || n >= stack.length) fault ??= 'an index past the stack';
        else push(stack[stack.length - 1 - n]!);
        break;
      }
      case 'copy': {
        const n = count();
        if (n < 0 || n > stack.length || stack.length + n > MAX_STACK) fault ??= 'a copy past the stack';
        else stack.push(...stack.slice(stack.length - n));
        spendWork(WORK.programMove * Math.max(n, 0));
        break;
      }
      case 'roll': {
        const j = count();
        const n = count();
        if (n < 1 || n > stack.length) {
          fault ??= 'a roll past the stack';
          break;
        }
        spendWork(WORK.programMove * n);
        const group = stack.splice(stack.length - n, n);
        // Positive `j` moves the top `j` values to the bottom of the group.
        const shift = ((j % n) + n) % n;
        stack.push(...group.slice(n - shift), ...group.slice(0, n - shift));
        break;
      }
      default:
        fault ??= word === '{' || word === '}' || word === 'if' || word === 'ifelse'
          ? 'a conditional other than a clamp'
          : `the word ${word.slice(0, 16)}, outside the operators both viewers compute alike`;
    }
  }
  return fault ?? stack;
}
