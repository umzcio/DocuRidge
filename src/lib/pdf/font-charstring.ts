/**
 * Type 2 (CFF) and Type 1 charstrings, interpreted as FreeType interprets
 * them (font-outline.ts says why FreeType's reading is the one that matters).
 *
 * This is FreeType 2.13's Adobe engine (`src/psaux/psintrp.c`,
 * `cf2_interpT2CharString`, with the path rules of `pshints.c`), which reads
 * both formats, taken operator by operator. Where it and pdf.js part, this
 * follows it:
 *
 * - subroutines nest 16 deep (pdf.js empties a Type 2 glyph past 10);
 * - an operator given fewer operands than it names draws what its operands
 *   allow, or nothing, and the glyph goes on (pdf.js ends the glyph at a
 *   Type 2 operator below its table's minimum, and empties a Type 1 glyph at
 *   any short operator); what fails the glyph is a read of an operand that
 *   is not there (`rlineto` with three), a push past the stack's 48
 *   entries, an unknown subroutine, a `return` from the top level, or more
 *   than 96 stem hints;
 * - a Type 1 charstring is run twice, the first time for its hints alone,
 *   so an error in a path operator the first pass skips never counts;
 * - numbers are 16.16 fixed point that wraps at 32 bits, and the points of
 *   the outline are whole font units.
 *
 * A failed glyph is drawn empty (`GlyphLoadFailure`). Two operators are not
 * followed, and a glyph that runs one is not read (`FontProgramError`):
 * `random`, whose result differs from load to load, and `roll`, which
 * FreeType 2.13 applies to the bottom of the stack and later versions to
 * the top. The cases the tests pin were checked against PDFium 151
 * (pypdfium2), glyph by glyph.
 */

import {
  FontProgramError, GlyphLoadFailure, MAX_OUTLINE_POINTS, OP_CUBIC, OP_LINE, OP_MOVE, spendSteps, type FontReadBudget, type GlyphPath,
} from './font-outline';

/** What a charstring runs against: its font's subroutines and the glyphs `seac` composes. */
export interface CharstringFont {
  /** A Type 1 charstring (else Type 2). */
  type1: boolean;
  globalSubrs: readonly Uint8Array[];
  localSubrs: readonly (Uint8Array | undefined)[];
  /** Added to a subroutine number before it indexes the array (Type 2); 0 in a Type 1 font. */
  globalBias: number;
  localBias: number;
  /**
   * Type 1 only: the array index of each subroutine number, for a font whose
   * `/Subrs` count FreeType does not trust (t1load.c, `parse_subrs`).
   */
  localSubrNumbers?: ReadonlyMap<number, number>;
  /**
   * The charstring of the glyph StandardEncoding gives `code`, for `seac`
   * and the four-operand `endchar`; undefined when the font has none, which
   * fails the glyph.
   */
  seacComponent(code: number): Uint8Array | undefined;
  /**
   * Read `flex1` as pdf.js's own outline builder does (font_renderer.js),
   * not as FreeType does: the curve ends level with its fifth point, or in
   * line with it, where FreeType ends it level, or in line, with its start.
   * Everything else stays FreeType's reading. For telling that reading
   * apart from any other difference (pdfjs-font-check.ts).
   */
  flex1AsPdfjs?: boolean;
}

/** FreeType's `CF2_MAX_SUBR`, and its default `T1_MAX_SUBRS_CALLS`. */
const MAX_SUBR = 16;
const OPERAND_STACK_SIZE = 48;
const STORAGE_SIZE = 32;
const MAX_HINTS = 96;
const FIXED_MAX = 0x7fffffff;

const INT = 0;
const FIXED = 1;

const add32 = (a: number, b: number) => (a + b) | 0;
const sub32 = (a: number, b: number) => (a - b) | 0;
const intToFixed = (value: number) => (value << 16) | 0;

/** FT_MulFix, cut to 32 bits as the engine's assignments cut it. */
function mulFix(a: number, b: number): number {
  const negative = (a < 0) !== (b < 0);
  const product = BigInt(Math.abs(a)) * BigInt(Math.abs(b));
  const rounded = (product + 0x8000n) >> 16n;
  return Number(BigInt.asIntN(32, negative ? -rounded : rounded));
}

/** FT_DivFix, cut to 32 bits. */
function divFix(a: number, b: number): number {
  const negative = (a < 0) !== (b < 0);
  const dividend = BigInt(Math.abs(a));
  const divisor = BigInt(Math.abs(b));
  const quotient = divisor > 0n ? ((dividend << 16n) + (divisor >> 1n)) / divisor : 0x7fffffffn;
  return Number(BigInt.asIntN(32, negative ? -quotient : quotient));
}

/**
 * A character-space coordinate as the outline point FreeType stores for an
 * unhinted load: scaled by 1/64 with rounding (`FT_MulFix( 0x0400, x )`),
 * then shifted to 26.6, which leaves whole font units.
 */
function toDeviceSpace(value: number): number {
  const scaled = value * 1024;
  return scaled >= 0 ? Math.floor((scaled + 0x8000) / 65536) : -Math.floor((-scaled + 0x8000) / 65536);
}

/** A charstring, or a subroutine, being read. */
interface Buffer {
  data: Uint8Array;
  at: number;
}

/** State one glyph load shares between a charstring and the glyphs its `seac` loads. */
class GlyphLoad {
  /** The first error (FreeType's `font->error`); a set error ends the glyph at the next operator. */
  error: string | null = null;
  path: GlyphPath = [];
  points = 0;
  /** `builder->path_begun`: the current contour's start point is in the outline. */
  pathBegun = false;
  flexState = 0;
  flexVectors = 0;
  leftBearingX = 0;
  leftBearingY = 0;

  constructor(readonly font: CharstringFont, readonly budget: FontReadBudget) {}

  fail(message: string): void {
    this.error ??= message;
  }

  private addPoints(count: number): boolean {
    this.points += count;
    if (this.points > MAX_OUTLINE_POINTS) throw new FontProgramError('a glyph with more points than any viewer is known to agree on');
    return true;
  }

  /** `cf2_builder_moveTo`: the next contour starts; its start point is added with its first segment. */
  moveTo(): void {
    this.pathBegun = false;
  }

  private begin(x: number, y: number): void {
    if (this.pathBegun) return;
    this.pathBegun = true;
    this.addPoints(1);
    this.path.push(OP_MOVE, x >> 10, y >> 10);
  }

  lineTo(x0: number, y0: number, x1: number, y1: number): void {
    this.begin(x0, y0);
    this.addPoints(1);
    this.path.push(OP_LINE, x1 >> 10, y1 >> 10);
  }

  cubeTo(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
    this.begin(x0, y0);
    this.addPoints(3);
    this.path.push(OP_CUBIC, x1 >> 10, y1 >> 10, x2 >> 10, y2 >> 10, x3 >> 10, y3 >> 10);
  }
}

/** FreeType's `CF2_HintMask`, as far as it decides bytes read and errors. */
interface HintMask {
  isValid: boolean;
  isNew: boolean;
  bitCount: number;
}

const newHintMask = (): HintMask => ({ isValid: false, isNew: false, bitCount: 0 });

/**
 * One run of `cf2_interpT2CharString`: a charstring, with the subroutines
 * it calls. `seac` runs another for each glyph it composes.
 */
class Interpreter {
  // The operand stack: values, and whether each is an integer or 16.16.
  private readonly values = new Int32Array(OPERAND_STACK_SIZE);
  private readonly types = new Uint8Array(OPERAND_STACK_SIZE);
  private count = 0;

  // The hints, which decide how many mask bytes follow `hintmask` and when a glyph has too many.
  private hStems = 0;
  private vStems = 0;
  private hintMask = newHintMask();
  private hintMapValid = false;
  private initialMapValid = false;

  // `CF2_GlyphPath`.
  private moveIsPending = true;
  private pathIsOpen = false;
  private pathIsClosing = false;
  private elemIsQueued = false;
  private queued: number[] = [];
  private startX = 0;
  private startY = 0;
  private currentX = 0;
  private currentY = 0;
  /** The last point given to the outline, in device space. */
  private deviceX = 0;
  private deviceY = 0;

  constructor(private readonly load: GlyphLoad) {}

  // ----- operand stack (psstack.c) -----

  private pushInt(value: number): void {
    if (this.count === OPERAND_STACK_SIZE) {
      this.load.fail('operand stack overflow');
      return;
    }
    this.values[this.count] = value;
    this.types[this.count++] = INT;
  }

  private pushFixed(value: number): void {
    if (this.count === OPERAND_STACK_SIZE) {
      this.load.fail('operand stack overflow');
      return;
    }
    this.values[this.count] = value;
    this.types[this.count++] = FIXED;
  }

  /** Pops an integer; a 16.16 number on top is an error and stays. */
  private popInt(): number {
    if (this.count === 0) {
      this.load.fail('operand stack underflow');
      return 0;
    }
    if (this.types[this.count - 1] !== INT) {
      this.load.fail('an integer operand was expected');
      return 0;
    }
    return this.values[--this.count]!;
  }

  private popFixed(): number {
    if (this.count === 0) {
      this.load.fail('operand stack underflow');
      return 0;
    }
    this.count--;
    return this.types[this.count] === INT ? intToFixed(this.values[this.count]!) : this.values[this.count]!;
  }

  /** The operand `index` from the bottom, as 16.16; one that is not there is an error. */
  private real(index: number): number {
    if (index >= this.count) {
      this.load.fail('an operand below the stack was read');
      return 0;
    }
    return this.types[index] === INT ? intToFixed(this.values[index]!) : this.values[index]!;
  }

  private setReal(index: number, value: number): void {
    if (index > this.count) {
      this.load.fail('an operand below the stack was written');
      return;
    }
    if (index >= OPERAND_STACK_SIZE) return;
    this.values[index] = value;
    this.types[index] = FIXED;
  }

  private pop(count: number): void {
    if (count > this.count) {
      this.load.fail('operand stack underflow');
      return;
    }
    this.count -= count;
  }

  // ----- hints (psintrp.c, pshints.c): only what decides bytes and errors -----

  private setMaskCounts(mask: HintMask, bitCount: number): number {
    if (bitCount > MAX_HINTS) {
      this.load.fail('more than 96 stem hints');
      return 0;
    }
    mask.bitCount = bitCount;
    mask.isValid = true;
    mask.isNew = true;
    return bitCount;
  }

  /** `cf2_hintmask_read`: the mask's bytes follow the operator. */
  private readMask(mask: HintMask, buffer: Buffer): void {
    const bitCount = this.hStems + this.vStems;
    if (this.setMaskCounts(mask, bitCount) === 0) return;
    for (let i = (bitCount + 7) >> 3; i > 0; i--) readByte(buffer);
  }

  /** `cf2_hintmap_build` for the initial map, which is built once, from every hint. */
  private buildInitialMap(): void {
    const mask = newHintMask();
    this.setMaskCounts(mask, this.hStems + this.vStems);
    if (!mask.isValid) {
      // Too many hints. A Type 1 glyph goes on unhinted, with the error
      // (any error) cleared; a Type 2 glyph fails.
      if (this.load.font.type1) this.load.error = null;
      return;
    }
    this.initialMapValid = true;
  }

  /**
   * `cf2_hintmap_build` for `mask`: whether a map was built. A map that is
   * not built keeps whatever validity it had.
   */
  private buildMap(mask: HintMask): boolean {
    if (!this.initialMapValid) this.buildInitialMap();
    if (!mask.isValid) {
      this.setMaskCounts(mask, this.hStems + this.vStems);
      if (!mask.isValid) {
        if (this.load.font.type1) this.load.error = null;
        return false;
      }
    }
    if (this.hStems > mask.bitCount) return false;
    mask.isNew = false;
    return true;
  }

  /** Builds the glyph path's own map from the current mask. */
  private buildPathMap(): void {
    if (this.buildMap(this.hintMask)) this.hintMapValid = true;
  }

  /** `cf2_doStems`: each pair of operands is a stem; an odd count leads with a width. */
  private stems(horizontal: boolean): void {
    const pairs = this.count >> 1;
    if (horizontal) this.hStems += pairs;
    else this.vStems += pairs;
    this.count = 0;
  }

  // ----- path (pshints.c, cf2_glyphpath_*), without stem darkening -----

  private pushQueued(nextX: number, nextY: number): void {
    const q = this.queued;
    if (q.length === 2) {
      const x = toDeviceSpace(q[0]!);
      const y = toDeviceSpace(q[1]!);
      if (x !== this.deviceX || y !== this.deviceY) {
        this.load.lineTo(this.deviceX, this.deviceY, x, y);
        this.deviceX = x;
        this.deviceY = y;
      }
    } else {
      const x3 = toDeviceSpace(q[4]!);
      const y3 = toDeviceSpace(q[5]!);
      this.load.cubeTo(
        this.deviceX, this.deviceY, toDeviceSpace(q[0]!), toDeviceSpace(q[1]!), toDeviceSpace(q[2]!), toDeviceSpace(q[3]!), x3, y3,
      );
      this.deviceX = x3;
      this.deviceY = y3;
    }
    // A line joins the element to the start of the next when they do not meet.
    const x = toDeviceSpace(nextX);
    const y = toDeviceSpace(nextY);
    if (x !== this.deviceX || y !== this.deviceY) {
      this.load.lineTo(this.deviceX, this.deviceY, x, y);
      this.deviceX = x;
      this.deviceY = y;
    }
  }

  /** `cf2_glyphpath_pushMove`: the contour starts at `(x, y)`, the point its first segment leaves from. */
  private pushMove(x: number, y: number): void {
    if (!this.hintMapValid) this.moveTo(this.startX, this.startY);
    this.load.moveTo();
    this.deviceX = toDeviceSpace(x);
    this.deviceY = toDeviceSpace(y);
  }

  private moveTo(x: number, y: number): void {
    this.closeOpenPath();
    this.currentX = this.startX = x;
    this.currentY = this.startY = y;
    this.moveIsPending = true;
    if (!this.hintMapValid || this.hintMask.isNew) this.buildPathMap();
  }

  private lineTo(x: number, y: number): void {
    const newHintMap = this.hintMask.isNew && !this.pathIsClosing;
    // A line of no length is dropped, unless a new hint map could give it one.
    if (this.currentX === x && this.currentY === y && !newHintMap) return;
    const fromX = this.currentX;
    const fromY = this.currentY;
    if (this.moveIsPending) {
      this.pushMove(fromX, fromY);
      this.moveIsPending = false;
      this.pathIsOpen = true;
    }
    if (this.elemIsQueued) this.pushQueued(fromX, fromY);
    this.elemIsQueued = true;
    this.queued = [x, y];
    if (newHintMap) this.buildPathMap();
    this.currentX = x;
    this.currentY = y;
  }

  private curveTo(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
    const fromX = this.currentX;
    const fromY = this.currentY;
    if (this.moveIsPending) {
      this.pushMove(fromX, fromY);
      this.moveIsPending = false;
      this.pathIsOpen = true;
    }
    if (this.elemIsQueued) this.pushQueued(fromX, fromY);
    this.elemIsQueued = true;
    this.queued = [x1, y1, x2, y2, x3, y3];
    if (this.hintMask.isNew) this.buildPathMap();
    this.currentX = x3;
    this.currentY = y3;
  }

  private closeOpenPath(): void {
    if (!this.pathIsOpen) return;
    this.pathIsClosing = true;
    this.lineTo(this.startX, this.startY);
    if (this.elemIsQueued) this.pushQueued(this.startX, this.startY);
    this.moveIsPending = true;
    this.pathIsOpen = false;
    this.pathIsClosing = false;
    this.elemIsQueued = false;
  }

  // ----- operators -----

  /** `cf2_doFlex`. */
  private flex(curX: number, curY: number, readFromStack: readonly boolean[], conditionalLastRead: boolean): [number, number] {
    const vals = new Array<number>(14).fill(0);
    vals[0] = curX;
    vals[1] = curY;
    let index = 0;
    const isHFlex = !readFromStack[9];
    const top = isHFlex ? 9 : 10;
    for (let i = 0; i < top; i++) {
      vals[i + 2] = vals[i]!;
      if (readFromStack[i]) vals[i + 2] = add32(vals[i + 2]!, this.real(index++));
    }
    if (isHFlex) vals[11] = curY;
    if (conditionalLastRead) {
      const lastIsX = Math.abs(sub32(vals[10]!, curX)) > Math.abs(sub32(vals[11]!, curY));
      const last = this.real(index);
      const asPdfjs = this.load.font.flex1AsPdfjs === true;
      if (lastIsX) {
        vals[12] = add32(vals[10]!, last);
        vals[13] = asPdfjs ? vals[11]! : curY;
      } else {
        vals[12] = asPdfjs ? vals[10]! : curX;
        vals[13] = add32(vals[11]!, last);
      }
    } else {
      vals[12] = readFromStack[10] ? add32(vals[10]!, this.real(index++)) : curX;
      vals[13] = readFromStack[11] ? add32(vals[11]!, this.real(index)) : curY;
    }
    for (let j = 0; j < 2; j++) {
      this.curveTo(vals[j * 6 + 2]!, vals[j * 6 + 3]!, vals[j * 6 + 4]!, vals[j * 6 + 5]!, vals[j * 6 + 6]!, vals[j * 6 + 7]!);
    }
    this.count = 0;
    return [vals[12]!, vals[13]!];
  }

  /** Runs `charstring` from `(curX, curY)`; `doingSeac` when it is a glyph another glyph composes. */
  run(charstring: Uint8Array, doingSeac: boolean, curX: number, curY: number): void {
    const load = this.load;
    const font = load.font;
    const type1 = font.type1;
    const storage = new Int32Array(STORAGE_SIZE);
    const flexStore = new Int32Array(6);
    const results = new Int32Array(3);
    let knownOtherSubrResults = 0;
    let resultCount = 0;
    let largeInt = false;
    let initialMapReady = false;
    let haveWidth = false;

    // The charstring and the subroutines it is inside of. FreeType holds 17.
    const buffers: Buffer[] = [{ data: charstring, at: 0 }];
    let depth = 0;
    let buffer = buffers[0]!;

    for (;;) {
      let op: number;
      if (buffer.at >= buffer.data.length) op = depth > 0 ? 11 : 14;
      else op = buffer.data[buffer.at++]!;

      // Every byte read is charged, the ones the first pass of a Type 1
      // charstring steps over included: a subroutine of path operators
      // called over and over would otherwise cost its calls and nothing for
      // its length, and a few kilobytes of font run for minutes.
      if (load.error !== null) return;
      spendSteps(load.budget, 1);

      if (type1) {
        if (!initialMapReady && !(op === 1 || op === 3 || op === 13 || op === 10 || op === 11 || op === 12 || op === 14 || op >= 32)) {
          // The first pass reads hints only; path operators wait for the second.
          this.count = 0;
          continue;
        }
        if (resultCount > 0 && !(op === 10 || op === 11 || op === 12 || op >= 32)) resultCount = 0;
        if (largeInt && !(op >= 32 || op === 12)) largeInt = false;
      }

      switch (op) {
        case 0: case 2: case 9: case 13: case 15: case 16: case 17:
          if (op === 9 && type1) {
            // closepath
            this.closeOpenPath();
            haveWidth = true;
          } else if (op === 13 && type1) {
            // hsbw
            this.popFixed(); // the advance width
            const lsb = this.popFixed();
            load.leftBearingX = add32(load.leftBearingX, lsb);
            haveWidth = true;
            if (initialMapReady) curX = add32(curX, lsb);
          }
          // Reserved operators, and CFF2's vsindex and blend, clear the stack.
          break;

        case 1: case 18: // hstem, hstemhm
          if (!type1 && this.hintMask.isValid) break;
          this.stems(true);
          haveWidth = true;
          break;

        case 3: case 23: // vstem, vstemhm
          if (!type1 && this.hintMask.isValid) break;
          this.stems(false);
          haveWidth = true;
          break;

        case 4: // vmoveto
          haveWidth = true;
          curY = add32(curY, this.popFixed());
          if (!load.flexState) this.moveTo(curX, curY);
          break;

        case 5: { // rlineto
          const count = this.count;
          for (let i = 0; i < count; i += 2) {
            curX = add32(curX, this.real(i));
            curY = add32(curY, this.real(i + 1));
            this.lineTo(curX, curY);
          }
          this.count = 0;
          continue;
        }

        case 6: case 7: { // hlineto, vlineto
          const count = this.count;
          let isX = op === 6;
          for (let i = 0; i < count; i++) {
            const v = this.real(i);
            if (isX) curX = add32(curX, v);
            else curY = add32(curY, v);
            isX = !isX;
            this.lineTo(curX, curY);
          }
          this.count = 0;
          continue;
        }

        case 8: case 24: { // rrcurveto, rcurveline
          const count = this.count;
          let i = 0;
          while (i + 6 <= count) {
            const x1 = add32(this.real(i), curX);
            const y1 = add32(this.real(i + 1), curY);
            const x2 = add32(this.real(i + 2), x1);
            const y2 = add32(this.real(i + 3), y1);
            const x3 = add32(this.real(i + 4), x2);
            const y3 = add32(this.real(i + 5), y2);
            this.curveTo(x1, y1, x2, y2, x3, y3);
            curX = x3;
            curY = y3;
            i += 6;
          }
          if (op === 24) {
            curX = add32(curX, this.real(i));
            curY = add32(curY, this.real(i + 1));
            this.lineTo(curX, curY);
          }
          this.count = 0;
          continue;
        }

        case 10: case 29: { // callsubr, callgsubr
          // FreeType holds 17 buffers: a charstring, and 16 subroutines inside one another.
          if (depth >= MAX_SUBR) {
            load.fail('subroutines nested too deep');
            return;
          }
          let number = this.popInt();
          if (type1 && font.localSubrNumbers) number = font.localSubrNumbers.get(number) ?? -1;
          let subr: Uint8Array | undefined;
          if (op === 29) {
            const index = number + font.globalBias;
            subr = index >= 0 && index < font.globalSubrs.length ? font.globalSubrs[index] : undefined;
          } else {
            const index = number + font.localBias;
            subr = index >= 0 && index < font.localSubrs.length ? font.localSubrs[index] ?? EMPTY : undefined;
          }
          if (!subr) {
            load.fail('a call to a subroutine the font does not have');
            return;
          }
          depth++;
          buffer = buffers[depth] = { data: subr, at: 0 };
          continue;
        }

        case 11: // return
          if (depth < 1) {
            load.fail('a return outside a subroutine');
            return;
          }
          buffer = buffers[--depth]!;
          continue;

        case 12: {
          const op2 = readByte(buffer);
          switch (op2) {
            case 34: // hflex
              [curX, curY] = this.flex(curX, curY, HFLEX, false);
              continue;
            case 35: // flex
              [curX, curY] = this.flex(curX, curY, FLEX, false);
              break;
            case 36: // hflex1
              [curX, curY] = this.flex(curX, curY, HFLEX1, false);
              continue;
            case 37: // flex1
              [curX, curY] = this.flex(curX, curY, FLEX1, true);
              continue;
            case 8: case 13: case 19: case 25: case 31: case 32:
              break;
            default:
              if (op2 >= 38) break;
              if (type1 && resultCount > 0 && op2 !== 17) {
                resultCount = 0;
                break;
              }
              switch (op2) {
                case 0: // dotsection
                  break;
                case 1: case 2: // vstem3, hstem3
                  if (type1) {
                    const v0 = this.real(0);
                    const v1 = this.real(2);
                    const v2 = this.real(4);
                    this.setReal(2, sub32(sub32(v1, v0), this.real(1)));
                    this.setReal(4, sub32(sub32(v2, v1), this.real(3)));
                    this.stems(op2 === 2);
                    haveWidth = true;
                  }
                  break;
                case 3: { // and
                  const b = this.popFixed();
                  const a = this.popFixed();
                  this.pushInt(a && b ? 1 : 0);
                  continue;
                }
                case 4: { // or
                  const b = this.popFixed();
                  const a = this.popFixed();
                  this.pushInt(a || b ? 1 : 0);
                  continue;
                }
                case 5: // not
                  this.pushInt(this.popFixed() ? 0 : 1);
                  continue;
                case 6: // seac
                  if (type1) {
                    const achar = this.popInt();
                    const bchar = this.popInt();
                    const ady = this.popFixed();
                    let adx = this.popFixed();
                    const asb = this.popFixed();
                    if (doingSeac) {
                      load.fail('a seac inside a seac');
                      return;
                    }
                    adx = add32(adx, load.leftBearingX);
                    const base = bchar >= 0 && bchar <= 255 ? font.seacComponent(bchar) : undefined;
                    const accent = achar >= 0 && achar <= 255 ? font.seacComponent(achar) : undefined;
                    if (!base || !accent) {
                      load.fail('a seac naming a glyph the font does not have');
                      return;
                    }
                    // What this glyph drew before its seac is dropped.
                    load.path = [];
                    load.points = 0;
                    let bearingX = load.leftBearingX;
                    let bearingY = load.leftBearingY;
                    new Interpreter(load).run(base, true, 0, 0);
                    if (!haveWidth) {
                      bearingX = load.leftBearingX;
                      bearingY = load.leftBearingY;
                    }
                    load.leftBearingX = 0;
                    load.leftBearingY = 0;
                    new Interpreter(load).run(accent, true, sub32(adx, asb), ady);
                    load.leftBearingX = bearingX;
                    load.leftBearingY = bearingY;
                    return;
                  }
                  break;
                case 7: // sbw
                  if (type1) {
                    this.popFixed();
                    this.popFixed();
                    const lsbY = this.popFixed();
                    const lsbX = this.popFixed();
                    load.leftBearingX = add32(load.leftBearingX, lsbX);
                    load.leftBearingY = add32(load.leftBearingY, lsbY);
                    haveWidth = true;
                    if (initialMapReady) {
                      curX = add32(curX, lsbX);
                      curY = add32(curY, lsbY);
                    }
                  }
                  break;
                case 9: { // abs
                  const a = this.popFixed();
                  this.pushFixed(a < -FIXED_MAX ? FIXED_MAX : Math.abs(a));
                  continue;
                }
                case 10: { // add
                  const b = this.popFixed();
                  const a = this.popFixed();
                  this.pushFixed(add32(a, b));
                  continue;
                }
                case 11: { // sub
                  const b = this.popFixed();
                  const a = this.popFixed();
                  this.pushFixed(sub32(a, b));
                  continue;
                }
                case 12: { // div
                  let divisor: number;
                  let dividend: number;
                  if (type1 && largeInt) {
                    divisor = this.popInt();
                    dividend = this.popInt();
                    largeInt = false;
                  } else {
                    divisor = this.popFixed();
                    dividend = this.popFixed();
                  }
                  this.pushFixed(divFix(dividend, divisor));
                  continue;
                }
                case 14: { // neg
                  const a = this.popFixed();
                  this.pushFixed(a < -FIXED_MAX ? FIXED_MAX : -a | 0);
                  continue;
                }
                case 15: { // eq
                  const b = this.popFixed();
                  const a = this.popFixed();
                  this.pushInt(a === b ? 1 : 0);
                  continue;
                }
                case 16: // callothersubr
                  if (type1) {
                    const subrNo = this.popInt();
                    const argCount = this.popInt();
                    const count = this.count;
                    // A negative count is a large unsigned one to FreeType.
                    if (argCount < 0 || argCount > count) {
                      load.fail('a callothersubr with more arguments than operands');
                      return;
                    }
                    knownOtherSubrResults = 0;
                    resultCount = 0;
                    switch (subrNo) {
                      case 0: // end flex
                        if (argCount !== 3) {
                          load.fail('an othersubr with the wrong argument count');
                          return;
                        }
                        if (initialMapReady && (!load.flexState || load.flexVectors !== 7)) {
                          load.fail('a flex that ends before its seven points');
                          return;
                        }
                        this.pushFixed(curX);
                        this.pushFixed(curY);
                        knownOtherSubrResults = 2;
                        break;
                      case 1: // start flex
                        if (argCount !== 0) {
                          load.fail('an othersubr with the wrong argument count');
                          return;
                        }
                        if (!initialMapReady) break;
                        load.flexState = 1;
                        load.flexVectors = 0;
                        break;
                      case 2: { // add flex vector
                        if (argCount !== 0) {
                          load.fail('an othersubr with the wrong argument count');
                          return;
                        }
                        if (!initialMapReady) break;
                        if (!load.flexState) {
                          load.fail('a flex point outside a flex');
                          return;
                        }
                        const index = load.flexVectors++;
                        if (index > 0 && index < 7) {
                          const slot = (index > 3 ? index - 3 : index) * 2;
                          flexStore[slot - 2] = curX;
                          flexStore[slot - 1] = curY;
                          if (index === 3 || index === 6) {
                            this.curveTo(flexStore[0]!, flexStore[1]!, flexStore[2]!, flexStore[3]!, flexStore[4]!, flexStore[5]!);
                          }
                        }
                        break;
                      }
                      case 3: // change hints
                        if (argCount !== 1) {
                          load.fail('an othersubr with the wrong argument count');
                          return;
                        }
                        if (initialMapReady) {
                          this.hStems = 0;
                          this.vStems = 0;
                          this.hintMask = { isValid: false, isNew: true, bitCount: 0 };
                        }
                        knownOtherSubrResults = 1;
                        break;
                      case 12: case 13: // counter control
                        this.count = 0;
                        break;
                      case 14: case 15: case 16: case 17: case 18: case 19: case 24: case 25:
                        // Multiple-master blending: FreeType fails these in a font with no blend.
                        load.fail('a multiple master operator in a font that is not one');
                        return;
                      case 20: case 21: case 22: case 23: { // add, sub, mul, div
                        if (argCount !== 2) {
                          load.fail('an othersubr with the wrong argument count');
                          return;
                        }
                        const b = this.popFixed();
                        const a = this.popFixed();
                        if (subrNo === 23 && b === 0) {
                          load.fail('an othersubr division by zero');
                          return;
                        }
                        this.pushFixed(subrNo === 20 ? add32(a, b) : subrNo === 21 ? sub32(a, b) : subrNo === 22 ? mulFix(a, b) : divFix(a, b));
                        knownOtherSubrResults = 1;
                        break;
                      }
                      case 27: { // ifelse
                        if (argCount !== 4) {
                          load.fail('an othersubr with the wrong argument count');
                          return;
                        }
                        const cond2 = this.popFixed();
                        const cond1 = this.popFixed();
                        const arg2 = this.popFixed();
                        const arg1 = this.popFixed();
                        this.pushFixed(cond1 <= cond2 ? arg1 : arg2);
                        knownOtherSubrResults = 1;
                        break;
                      }
                      case 28:
                        throw new FontProgramError('a charstring that draws from a random number');
                      default: {
                        if (subrNo < 0) {
                          load.fail('an unknown othersubr');
                          return;
                        }
                        // An othersubr FreeType does not know: its arguments come back through `pop`.
                        const kept = Math.min(argCount, 3);
                        resultCount = kept;
                        for (let i = 1; i <= kept; i++) results[resultCount - i] = this.popFixed();
                        break;
                      }
                    }
                    continue;
                  }
                  break;
                case 17: // pop
                  if (type1) {
                    if (knownOtherSubrResults > 0) {
                      knownOtherSubrResults--;
                      continue;
                    }
                    if (resultCount === 0) {
                      load.fail('a pop with no othersubr result');
                      return;
                    }
                    resultCount--;
                    this.pushFixed(results[resultCount]!);
                    continue;
                  }
                  break;
                case 18: // drop
                  this.popFixed();
                  continue;
                case 20: { // put
                  const index = this.popInt() >>> 0;
                  const value = this.popFixed();
                  if (index < STORAGE_SIZE) storage[index] = value;
                  continue;
                }
                case 21: { // get
                  const index = this.popInt() >>> 0;
                  if (index < STORAGE_SIZE) this.pushFixed(storage[index]!);
                  continue;
                }
                case 22: { // ifelse
                  const cond2 = this.popFixed();
                  const cond1 = this.popFixed();
                  const arg2 = this.popFixed();
                  const arg1 = this.popFixed();
                  this.pushFixed(cond1 <= cond2 ? arg1 : arg2);
                  continue;
                }
                case 23: // random
                  throw new FontProgramError('a charstring that draws from a random number');
                case 24: { // mul
                  const b = this.popFixed();
                  const a = this.popFixed();
                  this.pushFixed(mulFix(a, b));
                  continue;
                }
                case 26: { // sqrt
                  const a = this.popFixed();
                  this.pushFixed(a > 0 ? Math.floor(Math.sqrt(a * 65536)) | 0 : 0);
                  continue;
                }
                case 27: { // dup
                  const a = this.popFixed();
                  this.pushFixed(a);
                  this.pushFixed(a);
                  continue;
                }
                case 28: { // exch
                  const b = this.popFixed();
                  const a = this.popFixed();
                  this.pushFixed(b);
                  this.pushFixed(a);
                  continue;
                }
                case 29: { // index
                  const index = this.popInt();
                  const size = this.count;
                  if (size > 0) {
                    const from = index < 0 ? size - 1 : index >= size ? 0 : size - 1 - index;
                    this.pushFixed(this.real(from));
                  }
                  continue;
                }
                case 30: // roll
                  // FreeType 2.13 turns the bottom of the stack, later versions the top.
                  throw new FontProgramError('a charstring that rolls its stack, which FreeType versions do differently');
                case 33: // setcurrentpoint
                  if (type1) {
                    if (!initialMapReady) break;
                    curY = this.popFixed();
                    curX = this.popFixed();
                    load.flexState = 0;
                  }
                  break;
                default:
                  break;
              }
          }
          break;
        }

        case 14: { // endchar
          if (type1 && !initialMapReady) {
            // The end of the first pass: build the hint map and read the charstring again.
            this.moveTo(curX, curY);
            initialMapReady = true;
            this.hStems = 0;
            this.vStems = 0;
            this.hintMask = { isValid: false, isNew: true, bitCount: 0 };
            depth = 0;
            buffer = buffers[0]!;
            buffer.at = 0;
            break;
          }
          haveWidth = true;
          this.closeOpenPath();
          if (!type1 && this.count > 1) {
            // Four or five operands: the deprecated `seac` form of endchar.
            if (doingSeac) {
              load.fail('a seac inside a seac');
              return;
            }
            const achar = this.popInt();
            const bchar = this.popInt();
            curY = this.popFixed();
            curX = this.popFixed();
            const accent = achar >= 0 && achar <= 255 ? font.seacComponent(achar) : undefined;
            if (!accent) {
              load.fail('a seac naming a glyph the font does not have');
              return;
            }
            new Interpreter(load).run(accent, true, curX, curY);
            const base = bchar >= 0 && bchar <= 255 ? font.seacComponent(bchar) : undefined;
            if (!base) {
              load.fail('a seac naming a glyph the font does not have');
              return;
            }
            new Interpreter(load).run(base, true, 0, 0);
          }
          return;
        }

        case 19: case 20: { // hintmask, cntrmask
          // Hints added once a mask is known are an error FreeType steps
          // over, without reading the mask's bytes.
          if (this.count > 1 && this.hintMask.isValid) break;
          this.stems(false);
          haveWidth = true;
          if (op === 19) {
            this.readMask(this.hintMask, buffer);
          } else {
            // The counter mask gets a map of its own, built and dropped here.
            const counterMask = newHintMask();
            this.readMask(counterMask, buffer);
            this.buildMap(counterMask);
          }
          break;
        }

        case 21: // rmoveto
          haveWidth = true;
          curY = add32(curY, this.popFixed());
          curX = add32(curX, this.popFixed());
          if (!load.flexState) this.moveTo(curX, curY);
          break;

        case 22: // hmoveto
          haveWidth = true;
          curX = add32(curX, this.popFixed());
          if (!load.flexState) this.moveTo(curX, curY);
          break;

        case 25: { // rlinecurve
          const count = this.count;
          let i = 0;
          while (i + 6 < count) {
            curX = add32(curX, this.real(i));
            curY = add32(curY, this.real(i + 1));
            this.lineTo(curX, curY);
            i += 2;
          }
          while (i < count) {
            const x1 = add32(this.real(i), curX);
            const y1 = add32(this.real(i + 1), curY);
            const x2 = add32(this.real(i + 2), x1);
            const y2 = add32(this.real(i + 3), y1);
            const x3 = add32(this.real(i + 4), x2);
            const y3 = add32(this.real(i + 5), y2);
            this.curveTo(x1, y1, x2, y2, x3, y3);
            curX = x3;
            curY = y3;
            i += 6;
          }
          this.count = 0;
          continue;
        }

        case 26: case 27: { // vvcurveto, hhcurveto
          const count1 = this.count;
          // A count that is neither 4n nor 4n+1 loses its second bit, and
          // the operands under it.
          const count = count1 & ~2;
          let i = count1 - count;
          while (i < count) {
            let x1: number;
            let y1: number;
            let x2: number;
            let y2: number;
            let x3: number;
            let y3: number;
            if (op === 26) {
              if ((count - i) & 1) x1 = add32(this.real(i++), curX);
              else x1 = curX;
              y1 = add32(this.real(i), curY);
              x2 = add32(this.real(i + 1), x1);
              y2 = add32(this.real(i + 2), y1);
              x3 = x2;
              y3 = add32(this.real(i + 3), y2);
            } else {
              if ((count - i) & 1) y1 = add32(this.real(i++), curY);
              else y1 = curY;
              x1 = add32(this.real(i), curX);
              x2 = add32(this.real(i + 1), x1);
              y2 = add32(this.real(i + 2), y1);
              x3 = add32(this.real(i + 3), x2);
              y3 = y2;
            }
            this.curveTo(x1, y1, x2, y2, x3, y3);
            curX = x3;
            curY = y3;
            i += 4;
          }
          this.count = 0;
          continue;
        }

        case 28: { // a 16-bit integer
          const high = readByte(buffer);
          const low = readByte(buffer);
          this.pushInt(((high << 8) | low) << 16 >> 16);
          continue;
        }

        case 30: case 31: { // vhcurveto, hvcurveto
          const count1 = this.count;
          const count = count1 & ~2;
          let i = count1 - count;
          let alternate = op === 31;
          while (i < count) {
            let x1: number;
            let y1: number;
            let x2: number;
            let y2: number;
            let x3: number;
            let y3: number;
            if (alternate) {
              x1 = add32(this.real(i), curX);
              y1 = curY;
              x2 = add32(this.real(i + 1), x1);
              y2 = add32(this.real(i + 2), y1);
              y3 = add32(this.real(i + 3), y2);
              if (count - i === 5) x3 = add32(this.real(i++ + 4), x2);
              else x3 = x2;
              alternate = false;
            } else {
              x1 = curX;
              y1 = add32(this.real(i), curY);
              x2 = add32(this.real(i + 1), x1);
              y2 = add32(this.real(i + 2), y1);
              x3 = add32(this.real(i + 3), x2);
              if (count - i === 5) y3 = add32(this.real(i++ + 4), y2);
              else y3 = y2;
              alternate = true;
            }
            this.curveTo(x1, y1, x2, y2, x3, y3);
            curX = x3;
            curY = y3;
            i += 4;
          }
          this.count = 0;
          continue;
        }

        default:
          if (op <= 246) {
            this.pushInt(op - 139);
          } else if (op <= 250) {
            this.pushInt((op - 247) * 256 + readByte(buffer) + 108);
          } else if (op <= 254) {
            this.pushInt(-((op - 251) * 256 + readByte(buffer)) - 108);
          } else {
            const value = ((readByte(buffer) << 24) | (readByte(buffer) << 16) | (readByte(buffer) << 8) | readByte(buffer)) | 0;
            if (type1) {
              if ((value > 32000 || value < -32000) && !largeInt) largeInt = true;
              this.pushInt(value);
            } else {
              this.pushFixed(value);
            }
          }
          continue;
      }
      this.count = 0;
    }
  }
}

const EMPTY = new Uint8Array(0);

/** `cf2_buf_readByte`: a read past the end gives 0 and is no error. */
function readByte(buffer: Buffer): number {
  return buffer.at < buffer.data.length ? buffer.data[buffer.at++]! : 0;
}

const T = true;
const F = false;
// Which of a flex's twelve deltas come from the stack (psintrp.c).
const HFLEX = [T, F, T, T, T, F, T, F, T, F, T, F];
const FLEX = [T, T, T, T, T, T, T, T, T, T, T, T];
const HFLEX1 = [T, T, T, T, T, F, T, F, T, T, T, F];
const FLEX1 = [T, T, T, T, T, T, T, T, T, T, F, F];

/**
 * The outline FreeType builds from `charstring`, in font units, or
 * `GlyphLoadFailure` when it fails the glyph. `budget` is charged for every
 * operator read.
 */
export function charstringPath(charstring: Uint8Array, font: CharstringFont, budget: FontReadBudget): GlyphPath {
  const load = new GlyphLoad(font, budget);
  new Interpreter(load).run(charstring, false, 0, 0);
  if (load.error !== null) throw new GlyphLoadFailure(load.error);
  return load.path;
}
