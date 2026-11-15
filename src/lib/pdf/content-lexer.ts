/**
 * Which operators pdf.js 4.10 runs in a content stream: a port
 * of the parts of its Lexer, Parser and EvaluatorPreprocessor
 * (pdfjs-dist/build/pdf.worker.mjs) that decide which bytes are operators.
 *
 * pdf.js keeps ONE graphics-state stack for a whole page: a Form XObject is
 * a save on that stack, not a fence, so a `Q` with no `q` of its own in the
 * same stream pops whatever its caller saved (the form's own matrix and
 * clip, the canonical copy's wrappers, and in a sealed file the isolation of
 * the stamps). The current path, and text held for a text clip, live
 * outside that stack, on the canvas, so a stream that leaves either open
 * hands it to whatever runs next. Where a byte-level guess differs from pdf.js (`QQQ` is three
 * operators to pdf.js, a `Q` inside an inline image or a string is none), it
 * either refuses a good file or misses a bad one, so the lexing here follows
 * pdf.js step for step, including its quirks: the greedy split of known
 * operators, the inline-image end search and the one-token lookahead. Where
 * pdf.js itself reads on but pairs operands with operators otherwise than
 * PDFium (a keyword it does not know after operands, an operator with too
 * few or too many, an operand of the wrong kind: `Preprocessor`), the stream
 * counts as one it cannot read.
 *
 * Only what decides the operator sequence is kept: values are reduced to
 * what pdf.js later branches on (a string's emptiness, a name, an integer),
 * and the image data itself is never decoded.
 *
 * Worker-side and pure: no imports at all.
 */

/**
 * The longest side an image may have, an Image XObject as well as an inline
 * one. In a browser pdf.js scales a large image down before it draws it
 * (`ImageResizer`), through a bitmap the browser will not make of an image
 * with a side of 65536 pixels or more: such an image is dropped there with
 * `InvalidStateError: The source image could not be decoded`, while PDFium
 * draws one up to 131071 on a side. The pdf.js the upload check runs, under
 * Node, has no such step and draws it, so no warning of its tells. No
 * scanner or printer driver comes near it: 65535 pixels are 109 inches at
 * 600 dpi.
 */
export const MAX_IMAGE_SIDE = 65535;

/** pdf.js threw (FormatError, ParserEOFException, ...): it runs nothing after this point. */
class Stop extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContentLexerStop';
  }
}

const EOF = Symbol('EOF');

class Cmd {
  private static readonly interned = new Map<string, Cmd>();
  private constructor(readonly cmd: string) {}
  static get(cmd: string): Cmd {
    let value = Cmd.interned.get(cmd);
    if (!value) {
      value = new Cmd(cmd);
      Cmd.interned.set(cmd, value);
    }
    return value;
  }
}

class Name {
  constructor(readonly name: string) {}
}

class Ref {
  constructor(readonly num: number, readonly gen: number) {}
}

/** An inline image, as an operand of `EI`, with the colour space its dictionary gives (`/CS`, else `/ColorSpace`). */
class InlineImage {
  constructor(readonly colourSpace?: Value) {}
}

type Value = number | string | boolean | null | Cmd | Name | Ref | InlineImage | Value[] | Map<string, Value>;
type Token = Value | typeof EOF;

const isCmd = (value: Token, cmd: string) => value instanceof Cmd && value.cmd === cmd;

interface OpSpec {
  numArgs: number;
  variableArgs: boolean;
  /** pdf.js's `fn >= OPS.moveTo && fn <= OPS.endPath`. */
  path: boolean;
}

const op = (numArgs: number, variableArgs = false, path = false): OpSpec => ({ numArgs, variableArgs, path });

/**
 * EvaluatorPreprocessor.opMap. The `null` entries are prefixes pdf.js lists
 * so the greedy split keeps reading (`BM` before `BMC`); as operators they
 * are unknown.
 */
const OP_MAP: Record<string, OpSpec | null> = Object.assign(Object.create(null) as Record<string, OpSpec | null>, {
  w: op(1), J: op(1), j: op(1), M: op(1), d: op(2), ri: op(1), i: op(1), gs: op(1),
  q: op(0), Q: op(0), cm: op(6),
  m: op(2, false, true), l: op(2, false, true), c: op(6, false, true), v: op(4, false, true),
  y: op(4, false, true), h: op(0, false, true), re: op(4, false, true), S: op(0, false, true),
  s: op(0, false, true), f: op(0, false, true), F: op(0, false, true), 'f*': op(0, false, true),
  B: op(0, false, true), 'B*': op(0, false, true), b: op(0, false, true), 'b*': op(0, false, true),
  n: op(0, false, true),
  W: op(0), 'W*': op(0),
  BT: op(0), ET: op(0), Tc: op(1), Tw: op(1), Tz: op(1), TL: op(1), Tf: op(2), Tr: op(1), Ts: op(1),
  Td: op(2), TD: op(2), Tm: op(6), 'T*': op(0), Tj: op(1), TJ: op(1), "'": op(1), '"': op(3),
  d0: op(2), d1: op(6),
  CS: op(1), cs: op(1), SC: op(4, true), SCN: op(33, true), sc: op(4, true), scn: op(33, true),
  G: op(1), g: op(1), RG: op(3), rg: op(3), K: op(4), k: op(4),
  sh: op(1),
  BI: op(0), ID: op(0), EI: op(1),
  Do: op(1),
  MP: op(1), DP: op(2), BMC: op(1), BDC: op(2), EMC: op(0),
  BX: op(0), EX: op(0),
  BM: null, BD: null, true: null, fa: null, fal: null, fals: null, false: null, nu: null, nul: null, null: null,
});

/** pdf.js's specialChars: 1 whitespace, 2 delimiter. */
function special(ch: number): 0 | 1 | 2 {
  switch (ch) {
    case 0x00: case 0x09: case 0x0a: case 0x0c: case 0x0d: case 0x20:
      return 1;
    case 0x25: case 0x28: case 0x29: case 0x2f: case 0x3c: case 0x3e: case 0x5b: case 0x5d: case 0x7b: case 0x7d:
      return 2;
    default:
      return 0;
  }
}

/** pdf.js's isWhiteSpace (narrower than specialChars). */
const isWhiteSpace = (ch: number) => ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a;

function toHexDigit(ch: number): number {
  if (ch >= 0x30 && ch <= 0x39) return ch & 0x0f;
  if ((ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66)) return (ch & 0x0f) + 9;
  return -1;
}

/** pdf.js's Stream over the decoded bytes (BaseStream's helpers included). */
class ByteStream {
  pos = 0;
  constructor(readonly bytes: Uint8Array) {}
  get end() {
    return this.bytes.length;
  }
  getByte(): number {
    if (this.pos >= this.end) return -1;
    return this.bytes[this.pos++]!;
  }
  peekByte(): number {
    const byte = this.getByte();
    if (byte !== -1) this.pos--;
    return byte;
  }
  getBytes(length: number): Uint8Array {
    const pos = this.pos;
    if (!length) return this.bytes.subarray(pos, this.end);
    const end = Math.min(pos + length, this.end);
    this.pos = end;
    return this.bytes.subarray(pos, end);
  }
  peekBytes(length: number): Uint8Array {
    const bytes = this.getBytes(length);
    this.pos -= bytes.length;
    return bytes;
  }
  getUint16(): number {
    const b0 = this.getByte();
    const b1 = this.getByte();
    return b0 === -1 || b1 === -1 ? -1 : (b0 << 8) + b1;
  }
  skip(n?: number): void {
    this.pos += n || 1;
  }
}

/** Nesting of arrays and dictionaries past which this port gives up (pdf.js would recurse on). */
const MAX_NESTING = 256;

/**
 * pdf.js's Lexer. A `strict` one (every one but the inline-image end
 * search's) stops (`Stop`) where pdf.js reads a token otherwise than
 * PDFium, which takes a whole run of regular characters (neither
 * whitespace nor a delimiter) as one token: a number or a known operator
 * that runs straight into more regular characters (`0g`, `200re`, `gq`,
 * `ref`: pdf.js splits them, PDFium reads one unknown keyword and drops
 * the operands), and the number spellings getNumber lists. The end search
 * reads as pdf.js does, so that it ends an inline image where pdf.js does;
 * what follows that end is then read strictly.
 */
class Lexer {
  currentChar = -1;
  beginInlineImagePos = -1;
  constructor(readonly stream: ByteStream, readonly strict = true) {
    this.nextChar();
  }

  nextChar(): number {
    return (this.currentChar = this.stream.getByte());
  }

  peekChar(): number {
    return this.stream.peekByte();
  }

  /**
   * pdf.js reads some spellings leniently that PDFium reads otherwise: an
   * exponent (`2e2` is 200 to pdf.js), a minus sign in the middle (`2-00`
   * is 200), a doubled sign (`--200` is -200), a sign followed by a
   * newline (`-` then `200` on the next line is -200), and a second point,
   * a `+` or any other regular character, where pdf.js ends the number and
   * reads on with a new token (`1.2.3` is 1.2 and 0.3, `0g` is 0 and `g`).
   * And PDFium reads a number written without a point as a 32-bit
   * integer, and as 0 once it is past what one holds: above 4294967295,
   * above 2147483647 after a `+`, below -2147483648 (`4294967296 0 Td` moves
   * the text out of sight in pdf.js and nowhere in PDFium; with a point,
   * `4294967296.0`, both read the number).
   * A strict lexer stops at each (`Stop`), so the stream is refused as one
   * pdf.js cannot be shown to read as other viewers do. Like
   * upload-syntax.ts for an upload's objects, but stricter: there pdf-lib's
   * own reading is the other side, here every viewer's.
   */
  getNumber(): number {
    const strict = this.strict;
    let ch = this.currentChar;
    let eNotation = false;
    let divideBy = 0;
    let sign = 1;
    // The largest whole number PDFium reads from a token of this sign.
    let wholeLimit = 4294967295;
    if (ch === 0x2d) {
      sign = -1;
      wholeLimit = 2147483648;
      ch = this.nextChar();
      if (ch === 0x2d) {
        if (strict) throw new Stop('Doubled sign in a number');
        ch = this.nextChar();
      }
    } else if (ch === 0x2b) {
      wholeLimit = 2147483647;
      ch = this.nextChar();
    }
    if (ch === 0x0a || ch === 0x0d) {
      if (strict) throw new Stop('Newline after the sign of a number');
      do {
        ch = this.nextChar();
      } while (ch === 0x0a || ch === 0x0d);
    }
    if (ch === 0x2e) {
      divideBy = 10;
      ch = this.nextChar();
    }
    if (ch < 0x30 || ch > 0x39) {
      if (isWhiteSpace(ch) || ch === -1) return 0;
      throw new Stop('Invalid number');
    }
    let baseValue = ch - 0x30;
    let powerValue = 0;
    let powerValueSign = 1;
    while ((ch = this.nextChar()) >= 0) {
      if (ch >= 0x30 && ch <= 0x39) {
        const digit = ch - 0x30;
        if (eNotation) {
          powerValue = powerValue * 10 + digit;
        } else {
          if (divideBy !== 0) divideBy *= 10;
          baseValue = baseValue * 10 + digit;
        }
      } else if (ch === 0x2e) {
        if (divideBy === 0) divideBy = 1;
        else break;
      } else if (ch === 0x2d) {
        // pdf.js warns and reads on.
        if (strict) throw new Stop('Sign inside a number');
      } else if (ch === 0x45 || ch === 0x65) {
        if (strict) throw new Stop('Exponent in a number');
        ch = this.peekChar();
        if (ch === 0x2b || ch === 0x2d) {
          powerValueSign = ch === 0x2d ? -1 : 1;
          this.nextChar();
        } else if (ch < 0x30 || ch > 0x39) {
          break;
        }
        eNotation = true;
      } else {
        break;
      }
    }
    // A second point, a `+` or any other regular character: pdf.js starts a new token.
    if (strict && ch >= 0 && !special(ch)) throw new Stop('A number runs into the next token');
    if (strict && divideBy === 0 && baseValue > wholeLimit) throw new Stop('A whole number past what PDFium reads, which reads it as 0');
    if (divideBy !== 0) baseValue /= divideBy;
    if (eNotation) baseValue *= 10 ** (powerValueSign * powerValue);
    return sign * baseValue;
  }

  /** A literal string; only whether it is empty is kept. */
  getString(): string {
    let numParen = 1;
    let length = 0;
    let ch = this.nextChar();
    for (;;) {
      let charBuffered = false;
      let done = false;
      switch (ch | 0) {
        case -1:
          done = true;
          break;
        case 0x28:
          ++numParen;
          length++;
          break;
        case 0x29:
          if (--numParen === 0) {
            this.nextChar();
            done = true;
          } else {
            length++;
          }
          break;
        case 0x5c:
          ch = this.nextChar();
          switch (ch) {
            case -1:
              done = true;
              break;
            case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: case 0x36: case 0x37:
              ch = this.nextChar();
              charBuffered = true;
              if (ch >= 0x30 && ch <= 0x37) {
                ch = this.nextChar();
                if (ch >= 0x30 && ch <= 0x37) charBuffered = false;
              }
              length++;
              break;
            case 0x0d:
              if (this.peekChar() === 0x0a) this.nextChar();
              break;
            case 0x0a:
              break;
            default:
              length++;
              break;
          }
          break;
        default:
          length++;
          break;
      }
      if (done) break;
      if (!charBuffered) ch = this.nextChar();
    }
    return length > 0 ? 's' : '';
  }

  getName(): Name {
    let name = '';
    let ch: number;
    while ((ch = this.nextChar()) >= 0 && !special(ch)) {
      if (ch === 0x23) {
        ch = this.nextChar();
        if (special(ch)) {
          name += '#';
          break;
        }
        const x = toHexDigit(ch);
        if (x !== -1) {
          const previousCh = ch;
          ch = this.nextChar();
          const x2 = toHexDigit(ch);
          if (x2 === -1) {
            name += '#' + String.fromCharCode(previousCh);
            if (special(ch)) break;
            name += String.fromCharCode(ch);
            continue;
          }
          name += String.fromCharCode((x << 4) | x2);
        } else {
          name += '#' + String.fromCharCode(ch);
        }
      } else {
        name += String.fromCharCode(ch);
      }
    }
    return new Name(name);
  }

  /** A hex string; only whether it is empty is kept. */
  getHexString(): string {
    let ch = this.currentChar;
    let digits = 0;
    for (;;) {
      if (ch < 0) break;
      if (ch === 0x3e) {
        this.nextChar();
        break;
      }
      if (special(ch) === 1) {
        ch = this.nextChar();
        continue;
      }
      if (toHexDigit(ch) !== -1) digits++;
      ch = this.nextChar();
    }
    return digits > 0 ? 's' : '';
  }

  getObj(): Token {
    let comment = false;
    let ch = this.currentChar;
    for (;;) {
      if (ch < 0) return EOF;
      if (comment) {
        if (ch === 0x0a || ch === 0x0d) comment = false;
      } else if (ch === 0x25) {
        comment = true;
      } else if (special(ch) !== 1) {
        break;
      }
      ch = this.nextChar();
    }
    switch (ch | 0) {
      case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: case 0x36: case 0x37: case 0x38: case 0x39:
      case 0x2b: case 0x2d: case 0x2e:
        return this.getNumber();
      case 0x28:
        return this.getString();
      case 0x2f:
        return this.getName();
      case 0x5b:
        this.nextChar();
        return Cmd.get('[');
      case 0x5d:
        this.nextChar();
        return Cmd.get(']');
      case 0x3c:
        ch = this.nextChar();
        if (ch === 0x3c) {
          this.nextChar();
          return Cmd.get('<<');
        }
        return this.getHexString();
      case 0x3e:
        ch = this.nextChar();
        if (ch === 0x3e) {
          this.nextChar();
          return Cmd.get('>>');
        }
        return Cmd.get('>');
      case 0x7b:
        this.nextChar();
        return Cmd.get('{');
      case 0x7d:
        this.nextChar();
        return Cmd.get('}');
      case 0x29:
        this.nextChar();
        throw new Stop('Illegal character )');
    }
    let str = String.fromCharCode(ch);
    if (ch < 0x20 || ch > 0x7f) {
      const nextCh = this.peekChar();
      if (nextCh >= 0x20 && nextCh <= 0x7f) {
        // pdf.js ends this one-byte token there; PDFium reads on.
        if (this.strict && !special(nextCh)) throw new Stop('A control or non-ASCII byte runs into the next token');
        this.nextChar();
        return Cmd.get(str);
      }
    }
    let knownCommandFound = OP_MAP[str] !== undefined;
    while ((ch = this.nextChar()) >= 0 && !special(ch)) {
      const possibleCommand = str + String.fromCharCode(ch);
      if (knownCommandFound && OP_MAP[possibleCommand] === undefined) break;
      if (str.length === 128) throw new Stop('Command token too long');
      str = possibleCommand;
      knownCommandFound = OP_MAP[str] !== undefined;
    }
    // pdf.js splits a known operator from the regular characters after it
    // (`gq` is `g` then `q`); PDFium reads the run as one unknown keyword.
    if (this.strict && ch >= 0 && !special(ch)) throw new Stop('An operator runs into the next token');
    if (str === 'true') return true;
    if (str === 'false') return false;
    if (str === 'null') return null;
    if (str === 'BI') this.beginInlineImagePos = this.stream.pos;
    return Cmd.get(str);
  }
}

/** An inline image's abbreviated keys and the full names pdf.js falls back to (`dict.get("IM", "ImageMask")`). */
const INLINE_IMAGE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['IM', 'ImageMask'], ['D', 'Decode'], ['CS', 'ColorSpace'], ['BPC', 'BitsPerComponent'], ['W', 'Width'], ['H', 'Height'],
  ['F', 'Filter'], ['DP', 'DecodeParms'], ['I', 'Interpolate'],
];
/**
 * Colour-space component counts: a copy of DEVICE_COMPONENTS and
 * ARRAY_COMPONENTS in resource-check.ts, kept here because this module has
 * no imports. A test (resource-check.test.ts) holds the two copies equal.
 */
export const INLINE_DEVICE_COMPONENTS: ReadonlyMap<string, number> = new Map([
  ['DeviceGray', 1], ['G', 1], ['DeviceRGB', 3], ['RGB', 3], ['DeviceCMYK', 4], ['CMYK', 4],
]);
export const INLINE_ARRAY_COMPONENTS: ReadonlyMap<string, number> = new Map([
  ['CalGray', 1], ['Indexed', 1], ['I', 1], ['Separation', 1], ['CalRGB', 3], ['Lab', 3],
]);

/** The sample sizes PDFium draws: a copy of IMAGE_BITS in resource-check.ts (a test holds them equal). */
export const INLINE_IMAGE_BITS: ReadonlySet<number> = new Set([1, 2, 4, 8, 16]);
/**
 * Names an inline image may not give its colour space, because the viewers
 * would not look up the same resource: the values PDFium's inline parser
 * expands (`kInlineValueAbbr`, the device ones aside), and the names pdf.js
 * reads as spaces of its own.
 */
const INLINE_UNSHARED_SPACE_NAMES = new Set(['I', 'AHx', 'A85', 'LZW', 'Fl', 'RL', 'CCF', 'DCT', 'Pattern', 'DeviceRGBA']);
/** An inline image's filters, by the names both viewers read them under, as their full names. */
const INLINE_FILTERS: ReadonlyMap<string, string> = new Map([
  ['Fl', 'FlateDecode'], ['FlateDecode', 'FlateDecode'], ['LZW', 'LZWDecode'], ['LZWDecode', 'LZWDecode'],
  ['AHx', 'ASCIIHexDecode'], ['ASCIIHexDecode', 'ASCIIHexDecode'], ['A85', 'ASCII85Decode'], ['ASCII85Decode', 'ASCII85Decode'],
  ['RL', 'RunLengthDecode'], ['RunLengthDecode', 'RunLengthDecode'],
  ['DCT', 'DCTDecode'], ['DCTDecode', 'DCTDecode'], ['CCF', 'CCITTFaxDecode'], ['CCITTFaxDecode', 'CCITTFaxDecode'],
]);
/** The image filters among them, which decode to pixels and so come last. */
const INLINE_CODECS = new Set(['DCTDecode', 'CCITTFaxDecode']);

/**
 * Whether a predictor of these parameters is one pdf.js and PDFium undo
 * alike. A PNG predictor works on bytes, and both pair a byte with the one
 * `ceil(colors x bits / 8)` before it. A TIFF predictor works on samples:
 * pdf.js adds each to the same component of the pixel before it at any
 * size, PDFium only at 8 and 16 bits, and at 1 bit takes every bit with the
 * bit before it, to the last sample of the row, where pdf.js goes on to the
 * end of the byte; at 2 and 4 bits it adds whole bytes (a white image in
 * one viewer is black in the other). So TIFF only at 8 or 16 bits, or at 1
 * bit with one colour and rows that end on a byte.
 *
 * And either only over a row of fewer than 2^31 bits. pdf.js works out a
 * row's bytes in 32 bits (`columns * colors * bits + 7 >> 3`), so a row of
 * 2^32 + 800 bits is 100 bytes to it; PDFium refuses parameters whose
 * product, with those 7, does not fit a signed integer
 * (`CheckFlateDecodeParams`) and decodes nothing: an image the signer sees
 * is blank in Chrome. For every stream's /DecodeParms (resource-check.ts,
 * `stagePredictor`) and an inline image's.
 */
export function predictorUndoneAlike(png: boolean, colors: number, bits: number, columns: number): boolean {
  if (!INLINE_IMAGE_BITS.has(bits)) return false;
  // Each factor first, so that no product is past what a double holds exactly.
  if (colors > PREDICTOR_ROW_BITS || columns > PREDICTOR_ROW_BITS || colors * bits * columns > PREDICTOR_ROW_BITS) return false;
  return png || bits === 8 || bits === 16 || (bits === 1 && colors === 1 && columns % 8 === 0);
}

/** The most bits a predictor's row may hold: PDFium's `INT_MAX - 7`. */
const PREDICTOR_ROW_BITS = 0x7fffffff - 7;

/**
 * An inline image as pdf.js reads it, for the checks that need more than
 * this module has (its data decoded, its colour space looked up):
 * stream-data-check.ts.
 */
export interface InlineImageRead {
  /** Offset in the content stream of the image's first data byte. */
  start: number;
  /** The bytes pdf.js takes as its data, from `start`. */
  length: number;
  /** Offset of the `EI` that ends it. */
  end: number;
  /** Its filters in order, by their full names; none when the data is stored as it is. */
  filters: string[];
  /** The /EarlyChange of each filter (1 for any but LZW). */
  early: Array<0 | 1>;
  /** The predictor of its last filter, when it has one: PNG or TIFF, and the bytes in one of its rows (before a PNG row's tag). */
  predictor?: { png: boolean; row: number };
  /** /Width, /Height and the bits per component (1 for an image mask). */
  width: number;
  height: number;
  bits: number;
  /** Whether it is an image mask. */
  mask: boolean;
  /**
   * The parameters of the image filter (DCT, CCITT) that ends its filters,
   * when one does: numbers and booleans as they are, `null` for any other
   * value (a PDF null is left out). image-codec.ts says what they are held to.
   */
  codecParams?: Map<string, number | boolean | null>;
  /** The components of its colour space (1 for an image mask); undefined when `space` names a resource. */
  components?: number;
  /** The name of the /ColorSpace resource it is in, when it is in one. */
  space?: string;
}

/** Whether an inline image's colour space is a device space, by name or as a one-element array. */
function inlineDeviceSpace(space: Value | undefined): boolean {
  const family = Array.isArray(space) ? space[0] : space;
  return family instanceof Name && INLINE_DEVICE_COMPONENTS.has(family.name) && (!Array.isArray(space) || space.length === 1);
}

/**
 * The number of components of an inline image's colour space, as pdf.js
 * and PDFium both count them, or undefined (a named resource, which this
 * check cannot read, /ICCBased, whose profile cannot be inline, anything
 * malformed).
 */
function inlineComponentCount(space: Value | undefined): number | undefined {
  const family = Array.isArray(space) ? space[0] : space;
  if (!(family instanceof Name)) return undefined;
  const device = INLINE_DEVICE_COMPONENTS.get(family.name);
  if (device !== undefined) return Array.isArray(space) && space.length !== 1 ? undefined : device;
  if (!Array.isArray(space)) return undefined;
  const parameterised = INLINE_ARRAY_COMPONENTS.get(family.name);
  if (parameterised !== undefined) return parameterised;
  if (family.name === 'DeviceN') return Array.isArray(space[1]) && space[1].length > 0 ? space[1].length : undefined;
  return undefined;
}

/**
 * An inline image's dictionary must read alike in pdf.js and PDFium, by
 * the rules resource-check.ts (`checkImageDictionary`) holds an Image
 * XObject to, read through the inline abbreviations, and two of its own:
 *
 *   - no indirect reference anywhere in it (pdf.js follows one through
 *     the file; PDFium's inline parser cannot read one), and no /SMask
 *     (pdf.js applies one, PDFium ignores it);
 *   - no key given both abbreviated and in full, nor any key twice;
 *   - /ImageMask, if present, a boolean (pdf.js takes any truthy value);
 *   - a /ColorSpace unless it is an image mask (pdf.js drops an image with
 *     none, PDFium paints it as a stencil);
 *   - an image mask's /Decode exactly [0 1] or [1 0] (pdf.js inverts when
 *     the first value is above 0, PDFium when its integer part is not 0);
 *   - another image's /Decode numbers, two per component of its colour
 *     space (pdf.js ignores a map of any other length, PDFium reads what is
 *     there), exactly 0 and 1 in either order at one bit per component, and
 *     only [0 2^bpc-1] for an /Indexed space;
 *   - /Mask, if present, an array of 2 x components integers, each pair
 *     0 <= min <= max <= 2^bpc-1 (a stream cannot be inline), and none on
 *     an image mask: pdf.js and PDFium handle any other colour-key mask
 *     differently (`/Mask []` hides the image in pdf.js alone);
 *   - a colour space both count without the resources, or else a name both
 *     look up there under that name (not one of INLINE_UNSHARED_SPACE_NAMES);
 *   - /W and /H positive integers, and /BPC one of INLINE_IMAGE_BITS, or on
 *     an image mask absent or 1 (PDFium draws no image of 3 bits per
 *     component, which pdf.js draws).
 *
 * Its filters are read by `Parser.inlineStages`, where it ends by
 * `Parser.inlineImageRead`. Kept here rather than imported, as this module
 * has no imports.
 */
function checkInlineImageDictionary(dict: Map<string, Value>): void {
  function bad(what: string): never {
    throw new Stop(`An inline image has ${what} viewers read differently`);
  }
  for (const [short, full] of INLINE_IMAGE_KEYS) if (dict.has(short) && dict.has(full)) bad(`/${short} and /${full}`);
  // pdf.js follows a reference through the file; PDFium's inline-image
  // parser cannot read one.
  const holdsReference = (value: Value | undefined): boolean => value instanceof Ref
    || (Array.isArray(value) && value.some(holdsReference))
    || (value instanceof Map && [...value.values()].some(holdsReference));
  for (const [key, value] of dict) if (holdsReference(value)) bad(`an indirect reference under /${key}`);
  // pdf.js applies an inline image's /SMask (by reference); PDFium ignores it.
  if (dict.has('SMask')) bad('an /SMask');
  const get = (short: string, full: string) => (dict.has(short) ? dict.get(short) : dict.get(full));
  const imageMask = get('IM', 'ImageMask');
  if (imageMask !== undefined && typeof imageMask !== 'boolean') bad('an /ImageMask');
  const space = get('CS', 'ColorSpace');
  // pdf.js drops an image that is not a mask and has no colour space,
  // PDFium paints it as a stencil (JPX, which carries one, is not inline).
  if (imageMask !== true && (space === undefined || space === null)) bad('no /ColorSpace');
  const components = inlineComponentCount(space);
  // A colour space neither viewer can count here is read through the
  // content stream's resources, by its name: pdf.js looks up the name as
  // written, PDFium the name its abbreviation table turns it into (`/CS /I`
  // is /Indexed there), and pdf.js keeps /Pattern and /DeviceRGBA for itself.
  if (imageMask !== true && components === undefined && !(space instanceof Name && !INLINE_UNSHARED_SPACE_NAMES.has(space.name))) {
    bad('a /ColorSpace');
  }
  // PDFium sizes the data by /Width and /Height as integers; pdf.js drops
  // an image with either below 1 and reads a fraction as it is. Nor may a
  // side be past MAX_IMAGE_SIDE.
  for (const [short, full] of [['W', 'Width'], ['H', 'Height']] as const) {
    const side = get(short, full);
    if (!(typeof side === 'number' && Number.isInteger(side) && side > 0 && side <= MAX_IMAGE_SIDE)) bad(`a /${full}`);
  }
  // Colour spaces viewers convert differently unless their parameters are
  // ones colour-check.ts passes (a /CalRGB space's numbers, a /Lab space's
  // white, a /Separation or /DeviceN space's alternate and tint transform),
  // and /CalGray, which they always do: none of them written out in the
  // image, anywhere in its space, where those rules do not reach (they read
  // the file's objects, not its content). An inline image may be in such a
  // space by the name its content's resources hold it under, which is the
  // one way the PDF format has for it and the way producers write it.
  const holdsFamily = (value: Value | undefined, family: string): boolean => Array.isArray(value) &&
    ((value[0] instanceof Name && value[0].name === family) || value.some((v) => holdsFamily(v, family)));
  for (const family of ['CalGray', 'CalRGB', 'Lab', 'Separation', 'DeviceN']) {
    if (holdsFamily(space, family)) bad(`a /${family} colour space written out in it, which`);
  }
  const bpc = get('BPC', 'BitsPerComponent');
  // PDFium drops an image whose sample size is not 1, 2, 4, 8 or 16, pdf.js
  // unpacks any; a mask is 1 bit to both, and may say so or nothing
  // (resource-check.ts, `checkImageBits`).
  if (imageMask === true ? bpc !== undefined && bpc !== 1 : !(typeof bpc === 'number' && INLINE_IMAGE_BITS.has(bpc))) {
    bad('a /BitsPerComponent');
  }
  const bits = typeof bpc === 'number' && Number.isInteger(bpc) && bpc > 0 ? bpc : undefined;
  const numbers = (value: Value | undefined): number[] | undefined =>
    Array.isArray(value) && value.every((v) => typeof v === 'number') ? (value as number[]) : undefined;

  const decode = get('D', 'Decode');
  if (decode !== undefined) {
    const values = numbers(decode);
    const invertsOrNot = (pairs: number[]) => pairs.length % 2 === 0 &&
      pairs.every((value, i) => (i % 2 === 0 ? value === 0 || value === 1 : value === 1 - pairs[i - 1]!));
    if (!values || values.length === 0) bad('a /Decode');
    if (imageMask === true) {
      if (values.length !== 2 || !invertsOrNot(values)) bad('a /Decode');
    } else {
      if (components === undefined || values.length !== 2 * components) bad('a /Decode');
      const indexed = Array.isArray(space) && space[0] instanceof Name && (space[0].name === 'Indexed' || space[0].name === 'I');
      if (indexed) {
        if (bits === undefined || values[0] !== 0 || values[1] !== 2 ** bits - 1) bad('a /Decode');
      } else if (bits === 1 && !invertsOrNot(values)) {
        bad('a /Decode');
      } else if (!inlineDeviceSpace(space) && values.some((value) => !(value >= 0 && value <= 1))) {
        // Outside 0 to 1, in a space that computes with the decoded value:
        // pdf.js bounds the value first, PDFium leaves it to the space
        // (colour-check.ts holds an Image XObject to the same).
        bad('a /Decode');
      }
    }
  }

  if (dict.has('Mask')) {
    const values = numbers(dict.get('Mask'));
    if (imageMask === true || !values || components === undefined || bits === undefined || values.length !== 2 * components) bad('a /Mask');
    const max = 2 ** bits - 1;
    for (let i = 0; i < values.length; i += 2) {
      const [min, top] = [values[i]!, values[i + 1]!];
      if (!Number.isInteger(min) || !Number.isInteger(top) || min < 0 || min > top || top > max) bad('a /Mask');
    }
  }
}

class Parser {
  buf1: Token = EOF;
  buf2: Token | null = EOF;
  /** Every inline image read so far, in order. */
  readonly inlineImages: InlineImageRead[] = [];
  constructor(readonly lexer: Lexer) {
    this.buf1 = this.lexer.getObj();
    this.buf2 = this.lexer.getObj();
  }

  shift(): void {
    if (this.buf2 instanceof Cmd && this.buf2.cmd === 'ID') {
      this.buf1 = this.buf2;
      this.buf2 = null;
    } else {
      this.buf1 = this.buf2 as Token;
      this.buf2 = this.lexer.getObj();
    }
  }

  getObj(depth = 0): Token {
    if (depth > MAX_NESTING) throw new Stop('Nesting too deep for this check');
    const buf1 = this.buf1;
    this.shift();
    if (buf1 instanceof Cmd) {
      switch (buf1.cmd) {
        case 'BI':
          return this.makeInlineImage(depth);
        case '[': {
          const array: Value[] = [];
          while (!isCmd(this.buf1, ']') && this.buf1 !== EOF) array.push(this.getObj(depth + 1) as Value);
          if (this.buf1 === EOF) throw new Stop('End of file inside array');
          this.shift();
          return array;
        }
        case '<<': {
          const dict = new Map<string, Value>();
          while (!isCmd(this.buf1, '>>') && this.buf1 !== EOF) {
            if (!(this.buf1 instanceof Name)) {
              this.shift();
              continue;
            }
            const key = this.buf1.name;
            this.shift();
            if ((this.buf1 as Token) === EOF) break;
            dict.set(key, this.getObj(depth + 1) as Value);
          }
          if (this.buf1 === EOF) throw new Stop('End of file inside dictionary');
          // pdf.js returns the dictionary without consuming `>>` when
          // `stream` follows (streams are not allowed in content).
          if (isCmd(this.buf2 as Token, 'stream')) return dict;
          this.shift();
          return dict;
        }
        default:
          return buf1;
      }
    }
    if (typeof buf1 === 'number' && Number.isInteger(buf1)) {
      if (typeof this.buf1 === 'number' && Number.isInteger(this.buf1) && isCmd(this.buf2 as Token, 'R')) {
        const ref = new Ref(buf1, this.buf1);
        this.shift();
        this.shift();
        return ref;
      }
      return buf1;
    }
    return buf1;
  }

  /** The filter's first name, as makeInlineImage reads it (`F || Filter`). */
  private static inlineFilterName(dict: Map<string, Value>): string | undefined {
    const filter = dict.get('F') || dict.get('Filter');
    if (filter instanceof Ref) throw new Stop('Inline image filter is an indirect reference');
    if (filter instanceof Name) return filter.name;
    if (Array.isArray(filter)) {
      const first = filter[0];
      if (first instanceof Ref) throw new Stop('Inline image filter is an indirect reference');
      if (first instanceof Name) return first.name;
    }
    return undefined;
  }

  /** Parser.filter: only whether it throws matters here. */
  private static checkInlineFilter(dict: Map<string, Value>): void {
    const get = (a: string, b: string) => (dict.get(a) !== undefined ? dict.get(a) : dict.get(b));
    const filter = get('F', 'Filter');
    const params = get('DP', 'DecodeParms');
    if (filter instanceof Ref || params instanceof Ref) throw new Stop('Inline image filter is an indirect reference');
    if (Array.isArray(filter)) {
      for (let i = 0; i < filter.length; i++) {
        const name = filter[i];
        if (name instanceof Ref) throw new Stop('Inline image filter is an indirect reference');
        if (!(name instanceof Name)) throw new Stop('Bad filter name');
        if (Array.isArray(params) && i in params && params[i] instanceof Ref) {
          throw new Stop('Inline image filter is an indirect reference');
        }
      }
    }
  }

  /**
   * An inline image's filters as both viewers must read them, by their full
   * names, each with its /EarlyChange. Stops (`Stop`) at anything they read
   * differently, by the rules an Image XObject's filters are held to
   * (resource-check.ts) and those of an inline image's own:
   *
   *   - /F (/Filter) a name or an array of names, each a filter both decode
   *     inline (INLINE_FILTERS): pdf.js draws an inline image through a
   *     filter it does not know as if it were not there, or through
   *     /JBIG2Decode and /JPXDecode, where PDFium, which cannot size such
   *     data, draws no image;
   *   - an image filter (DCT, CCITT) only in the last place (PDFium decodes
   *     nothing of a chain with one anywhere else);
   *   - /DP (/DecodeParms) shaped like /F: a dictionary for a name, an array
   *     for an array, each entry a dictionary or null;
   *   - an LZW /EarlyChange only 0 or 1 (pdf.js takes any value as it finds
   *     it, PDFium reads all but 0 as 1);
   *   - a /Predictor only as an Image XObject may have one
   *     (resource-check.ts, `stagePredictor`): a whole number, at most 1
   *     (none), 2 or 10 to 15, on the last filter, without /BPC, its
   *     /Colors, /BitsPerComponent and /Columns absent or positive integers,
   *     and one both undo alike (`predictorUndoneAlike`). Ghostscript writes
   *     every small image inline, under Flate with a PNG predictor. The
   *     data under it is checked by stream-data-check.ts.
   */
  private static inlineStages(dict: Map<string, Value>): {
    filters: string[]; early: Array<0 | 1>; predictor?: { png: boolean; row: number }; codecParams?: Map<string, number | boolean | null>;
  } {
    function bad(what: string): never {
      throw new Stop(`An inline image has ${what} viewers read differently`);
    }
    const get = (short: string, full: string) => (dict.has(short) ? dict.get(short) : dict.get(full));
    const filter = get('F', 'Filter');
    const params = get('DP', 'DecodeParms');
    const names = filter === undefined || filter === null ? [] : Array.isArray(filter) ? filter : [filter];
    if (params !== undefined && params !== null && (Array.isArray(filter) ? !Array.isArray(params) : !(params instanceof Map))) bad('a /DecodeParms');
    const filters: string[] = [];
    const early: Array<0 | 1> = [];
    let predictor: { png: boolean; row: number } | undefined;
    let codecParams: Map<string, number | boolean | null> | undefined;
    for (const [i, entry] of names.entries()) {
      const full = entry instanceof Name ? INLINE_FILTERS.get(entry.name) : undefined;
      if (full === undefined || (INLINE_CODECS.has(full) && i !== names.length - 1)) bad('a /Filter');
      const param = Array.isArray(filter) ? (Array.isArray(params) ? params[i] : undefined) : params;
      let change: 0 | 1 = 1;
      if (INLINE_CODECS.has(full)) codecParams = new Map();
      if (param !== undefined && param !== null) {
        if (!(param instanceof Map)) bad('a /DecodeParms');
        for (const [key, value] of codecParams ? param : []) {
          if (value !== null) codecParams!.set(key, typeof value === 'number' || typeof value === 'boolean' ? value : null);
        }
        if (full === 'LZWDecode' || full === 'FlateDecode') {
          const p = param.has('Predictor') ? param.get('Predictor') : 1;
          if (typeof p !== 'number' || !Number.isInteger(p) || (p > 2 && (p < 10 || p > 15))) bad('a /Predictor');
          if (p > 1) {
            const size = (key: string, fallback: number): number => {
              const value = param.has(key) ? param.get(key) : fallback;
              return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : bad('a /Predictor');
            };
            const [colors, bits, columns] = [size('Colors', 1), size('BitsPerComponent', 8), size('Columns', 1)];
            if (i !== names.length - 1 || param.has('BPC') || !predictorUndoneAlike(p >= 10, colors, bits, columns)) bad('a /Predictor');
            predictor = { png: p >= 10, row: Math.ceil((columns * colors * bits) / 8) };
          }
        }
        if (full === 'LZWDecode' && param.has('EarlyChange')) {
          const value = param.get('EarlyChange');
          if (value !== 0 && value !== 1) bad('an /EarlyChange');
          change = value;
        }
      }
      filters.push(full);
      early.push(change);
    }
    return { filters, early, ...(predictor ? { predictor } : {}), ...(codecParams ? { codecParams } : {}) };
  }

  makeInlineImage(depth: number): InlineImage {
    const stream = this.lexer.stream;
    const dict = new Map<string, Value>();
    while (!isCmd(this.buf1, 'ID') && this.buf1 !== EOF) {
      if (!(this.buf1 instanceof Name)) throw new Stop('Dictionary key must be a name object');
      const key = this.buf1.name;
      this.shift();
      if ((this.buf1 as Token) === EOF) break;
      // Which of two values a viewer keeps is not known.
      if (dict.has(key)) throw new Stop(`Inline image key /${key} given twice`);
      dict.set(key, this.getObj(depth + 1) as Value);
    }
    checkInlineImageDictionary(dict);
    const { filters, early, predictor, codecParams } = Parser.inlineStages(dict);
    // The data starts one byte after `ID`: pdf.js leaves that byte out
    // whatever it is, PDFium only when it is white space.
    const start = stream.pos;
    if (start < 1 || special(stream.bytes[start - 1]!) !== 1) throw new Stop('An inline image\'s data does not start one white-space byte after ID');
    let length: number;
    switch (Parser.inlineFilterName(dict)) {
      case 'DCT':
      case 'DCTDecode':
        length = this.findDCTDecodeInlineStreamEnd(stream);
        break;
      case 'A85':
      case 'ASCII85Decode':
        length = this.findASCII85DecodeInlineStreamEnd(stream);
        break;
      case 'AHx':
      case 'ASCIIHexDecode':
        length = this.findASCIIHexDecodeInlineStreamEnd(stream);
        break;
      default:
        length = this.findDefaultInlineStreamEnd(stream);
    }
    Parser.checkInlineFilter(dict);
    const read = this.inlineImageRead(dict, filters, early, start, length);
    this.inlineImages.push({ ...read, ...(predictor ? { predictor } : {}), ...(codecParams ? { codecParams } : {}) });
    this.buf2 = Cmd.get('EI');
    this.shift();
    return new InlineImage(dict.has('CS') ? dict.get('CS') : dict.get('ColorSpace'));
  }

  /**
   * The inline image pdf.js has just read, once it ends where every viewer
   * ends it. pdf.js ends an inline image where its search stops (the first
   * `EI` that white space and something like an operator follow, the
   * encoded data's own end mark, or, finding neither, the end of the
   * stream), and takes the bytes up to there as data. PDFium takes as many
   * bytes as the dictionary sizes (stored data) or as its decoder consumes
   * (filtered data), then skips to the next word that is exactly `EI`. An
   * `EI` planted inside the sized bytes, with operators after it, is the end
   * of the image and the start of those operators to pdf.js alone. So:
   *
   *   - after the data pdf.js takes come only white space, the `EI`, and one
   *     byte of white space or the end of the stream: an `EI` pdf.js made
   *     up at the end of a stream that has none, or one run into the next
   *     token (`EIQ`), is no `EI` to PDFium;
   *   - stored data whose size this module can tell (`W`, `H`, `BPC` and a
   *     colour space counted without resources) is exactly that many bytes,
   *     with only white space between them and the `EI`
   *     (`storedInlineDataEnds`).
   *
   * Filtered data, and stored data in a colour space named through the
   * resources, are held to the same by stream-data-check.ts, which can
   * decode the one and look up the other.
   */
  private inlineImageRead(dict: Map<string, Value>, filters: string[], early: Array<0 | 1>, start: number, length: number): InlineImageRead {
    const { bytes, pos: after, end: streamEnd } = this.lexer.stream;
    let end = start + length;
    if (length < 0) throw new Stop('An inline image has no data');
    while (end < after && special(bytes[end]!) === 1) end++;
    const closed = bytes[end] === 0x45 && bytes[end + 1] === 0x49
      && (end + 2 === after ? after === streamEnd : end + 3 === after && special(bytes[end + 2]!) === 1);
    if (!closed) throw new Stop('An inline image does not end at an EI every viewer finds');
    const get = (short: string, full: string) => (dict.has(short) ? dict.get(short) : dict.get(full));
    const mask = get('IM', 'ImageMask') === true;
    const space = get('CS', 'ColorSpace');
    const components = mask ? 1 : inlineComponentCount(space);
    const read: InlineImageRead = {
      start, length, end, filters, early,
      width: get('W', 'Width') as number,
      height: get('H', 'Height') as number,
      bits: mask ? 1 : get('BPC', 'BitsPerComponent') as number,
      mask,
      ...(components !== undefined ? { components } : { space: (space as Name).name }),
    };
    if (filters.length === 0 && components !== undefined && !storedInlineDataEnds(bytes, read, components)) {
      throw new Stop('An inline image\'s data is not the bytes its dictionary sizes');
    }
    return read;
  }

  /** Each of the four searches gives, as in pdf.js, the length of the data it found. */
  findDefaultInlineStreamEnd(stream: ByteStream): number {
    const E = 0x45, I = 0x49, SPACE = 0x20, LF = 0x0a, CR = 0x0d, NUL = 0x00;
    const startPos = stream.pos;
    const n = 15;
    let state = 0;
    let ch = 0;
    let maybeEIPos: number | undefined;
    while ((ch = stream.getByte()) !== -1) {
      if (state === 0) {
        state = ch === E ? 1 : 0;
      } else if (state === 1) {
        state = ch === I ? 2 : 0;
      } else {
        if (ch === SPACE || ch === LF || ch === CR) {
          maybeEIPos = stream.pos;
          const followingBytes = stream.peekBytes(n);
          const ii = followingBytes.length;
          if (ii === 0) break;
          for (let i = 0; i < ii; i++) {
            ch = followingBytes[i]!;
            if (ch === NUL && followingBytes[i + 1] !== NUL) continue;
            if (ch !== LF && ch !== CR && (ch < SPACE || ch > 0x7f)) {
              state = 0;
              break;
            }
          }
          if (state !== 2) continue;
          // pdf.js lexes what follows with a fresh lexer; a throw there
          // ends the content stream, as here.
          const tmpLexer = new Lexer(new ByteStream(followingBytes.slice()), false);
          let numArgs = 0;
          for (;;) {
            const nextObj = tmpLexer.getObj();
            if (nextObj === EOF) {
              state = 0;
              break;
            }
            if (nextObj instanceof Cmd) {
              const knownCommand = OP_MAP[nextObj.cmd];
              if (!knownCommand) {
                state = 0;
                break;
              } else if (knownCommand.variableArgs ? numArgs <= knownCommand.numArgs : numArgs === knownCommand.numArgs) {
                break;
              }
              numArgs = 0;
              continue;
            }
            numArgs++;
          }
          if (state === 2) break;
        } else {
          state = 0;
        }
      }
    }
    if (ch === -1 && maybeEIPos) stream.skip(-(stream.pos - maybeEIPos));
    // pdf.js measures the data back from there: without `EI` and the byte
    // after it, and without the byte before them when that is white space.
    let endOffset = 4;
    stream.skip(-endOffset);
    ch = stream.peekByte();
    stream.skip(endOffset);
    if (!isWhiteSpace(ch)) endOffset--;
    return stream.pos - endOffset - startPos;
  }

  findDCTDecodeInlineStreamEnd(stream: ByteStream): number {
    const startPos = stream.pos;
    let foundEOI = false;
    let b = 0;
    while ((b = stream.getByte()) !== -1) {
      if (b !== 0xff) continue;
      switch (stream.getByte()) {
        case 0x00:
          break;
        case 0xff:
          stream.skip(-1);
          break;
        case 0xd9:
          foundEOI = true;
          break;
        case 0xc0: case 0xc1: case 0xc2: case 0xc3: case 0xc5: case 0xc6: case 0xc7: case 0xc9: case 0xca:
        case 0xcb: case 0xcd: case 0xce: case 0xcf: case 0xc4: case 0xcc: case 0xda: case 0xdb: case 0xdc:
        case 0xdd: case 0xde: case 0xdf: case 0xe0: case 0xe1: case 0xe2: case 0xe3: case 0xe4: case 0xe5:
        case 0xe6: case 0xe7: case 0xe8: case 0xe9: case 0xea: case 0xeb: case 0xec: case 0xed: case 0xee:
        case 0xef: case 0xfe: {
          const markerLength = stream.getUint16();
          if (markerLength > 2) stream.skip(markerLength - 2);
          else stream.skip(-2);
          break;
        }
      }
      if (foundEOI) break;
    }
    const length = stream.pos - startPos;
    if (b === -1) {
      stream.skip(-length);
      return this.findDefaultInlineStreamEnd(stream);
    }
    this.inlineStreamSkipEI(stream);
    return length;
  }

  findASCII85DecodeInlineStreamEnd(stream: ByteStream): number {
    const TILDE = 0x7e, GT = 0x3e;
    const startPos = stream.pos;
    let ch = 0;
    while ((ch = stream.getByte()) !== -1) {
      if (ch === TILDE) {
        const tildePos = stream.pos;
        ch = stream.peekByte();
        while (isWhiteSpace(ch)) {
          stream.skip();
          ch = stream.peekByte();
        }
        if (ch === GT) {
          stream.skip();
          break;
        }
        if (stream.pos > tildePos) {
          const maybeEI = stream.peekBytes(2);
          if (maybeEI[0] === 0x45 && maybeEI[1] === 0x49) break;
        }
      }
    }
    const length = stream.pos - startPos;
    if (ch === -1) {
      stream.skip(-length);
      return this.findDefaultInlineStreamEnd(stream);
    }
    this.inlineStreamSkipEI(stream);
    return length;
  }

  findASCIIHexDecodeInlineStreamEnd(stream: ByteStream): number {
    const startPos = stream.pos;
    let ch = 0;
    while ((ch = stream.getByte()) !== -1) {
      if (ch === 0x3e) break;
    }
    const length = stream.pos - startPos;
    if (ch === -1) {
      stream.skip(-length);
      return this.findDefaultInlineStreamEnd(stream);
    }
    this.inlineStreamSkipEI(stream);
    return length;
  }

  inlineStreamSkipEI(stream: ByteStream): void {
    let state = 0;
    let ch = 0;
    while ((ch = stream.getByte()) !== -1) {
      if (state === 0) state = ch === 0x45 ? 1 : 0;
      else if (state === 1) state = ch === 0x49 ? 2 : 0;
      else if (state === 2) break;
    }
  }
}

/** An operator pdf.js runs, with the operands it runs it with. */
interface Operation {
  operator: string;
  operands: Value[];
}

/**
 * What a fixed-arity operator's operands are, where they are not all
 * numbers: `n` a number, `N` a name, `s` a string, `a` an array (a dash
 * pattern, or the strings and numbers of `TJ`; what it may hold is
 * `arrayOperandFault`'s), `p` a name or a dictionary (marked-content
 * properties), `i` an inline image, `c` a colour space's name, or a whole
 * number of 0 or more in its place: LaTeX's colorspace package writes
 * `0 cs` for a spot colour at full tint, which both viewers take for no
 * space at all, and which the colour rules allow only where that leaves
 * the two in one space (`colourOperandFault`).
 */
const OPERAND_KINDS: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  d: 'an', ri: 'N', gs: 'N', Tf: 'Nn', Tj: 's', TJ: 'a', "'": 's', '"': 'nns', CS: 'c', cs: 'c', sh: 'N', Do: 'N',
  MP: 'N', DP: 'Np', BMC: 'N', BDC: 'Np', EI: 'i',
});

/** Whether `value` is an operand of `kind` (see OPERAND_KINDS). */
function isOperandKind(value: Value | undefined, kind: string): boolean {
  switch (kind) {
    case 'n': return typeof value === 'number';
    case 'N': return value instanceof Name;
    case 's': return typeof value === 'string';
    case 'a': return Array.isArray(value);
    case 'p': return value instanceof Name || value instanceof Map;
    case 'c': return value instanceof Name || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
    default: return value instanceof InlineImage;
  }
}

/**
 * What is wrong with the array `TJ` or `d` is given, or undefined when
 * pdf.js and PDFium read it alike.
 *
 * PDFium takes no array inside an array in content: at the inner `[` it
 * ends the outer one, and what follows is so many more operands, with which
 * it runs neither operator. pdf.js builds the nested array and goes on:
 * `[(H) [-5000] (I)] TJ` shows `HI` to the signer and nothing in Chrome,
 * and `[[0] 5000] 0 d` strokes a line only Chrome draws. So neither may
 * hold an array.
 *
 * Of what else `TJ` holds, both show the strings, move by the numbers and
 * skip a keyword; a name, a boolean, a dictionary, a null or a reference
 * there is something no producer writes, and is refused with the arrays.
 *
 * A dash array is numbers of 0 or more. pdf.js hands the array to the
 * canvas, which ignores the whole of a list with an entry that is no
 * number, or a negative one, and keeps the dash it had; PDFium reads such
 * an entry as 0, and a dash of no length as a tenth of a unit. `[/x 5000]`
 * is a solid line to the signer and no line in Chrome, `[-3 2]` a solid
 * line and a row of dots.
 */
function arrayOperandFault(operator: string, array: Value[]): string | undefined {
  if (operator === 'TJ') {
    const shown = array.every((entry) => typeof entry === 'string' || typeof entry === 'number' || entry instanceof Cmd);
    return shown ? undefined : 'A TJ array that holds something other than strings and numbers';
  }
  const lengths = array.every((entry) => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0);
  return lengths ? undefined : 'A dash array that holds something other than numbers of 0 or more';
}

/**
 * What is wrong with the number `J`, `j`, `M` or `Tr` is given, or
 * undefined when pdf.js and PDFium draw with it alike.
 *
 * pdf.js sets a canvas's line cap and join by name (`LINE_CAP_STYLES[v]`),
 * which is undefined for anything but 0, 1 and 2, and hands it a miter
 * limit as written; a canvas ignores a value it does not take (a miter
 * limit of 0 or less among them) and keeps the one it had. PDFium takes
 * the integer part of a cap or join, draws one past 2 as butt or miter,
 * and takes any miter limit. `1.7 J` is a butt cap to the signer and a
 * round one in Chrome (a dot of the line's width, drawn there alone),
 * `1 J 5 J` the other way round.
 *
 * pdf.js fills and strokes text by `mode & 3` and adds it to the clip by
 * `mode & 4`; PDFium ignores a `Tr` outside 0 to 7 and keeps the mode it
 * had. `3 Tr 8 Tr` is filled text to the signer and invisible in Chrome,
 * `11 Tr` the other way round.
 */
function operandValueFault(operator: string, operands: Value[]): string | undefined {
  const value = operands[0] as number;
  switch (operator) {
    case 'J':
    case 'j':
      return value === 0 || value === 1 || value === 2 ? undefined : 'A line cap or join that is not 0, 1 or 2';
    case 'M':
      return value > 0 ? undefined : 'A miter limit that is not above 0';
    case 'Tr':
      return Number.isInteger(value) && value >= 0 && value <= 7 ? undefined : 'A text rendering mode that is not a whole number from 0 to 7';
    default:
      return undefined;
  }
}

/**
 * EvaluatorPreprocessor.read: the next operator pdf.js runs, or undefined at
 * the end. It stops (`Stop`) wherever pdf.js pairs operands with an operator
 * otherwise than PDFium, which starts every keyword with the operands since
 * the keyword before, reads a missing one as 0, and takes a name for a
 * string and a string for a name:
 *
 *   - a keyword outside pdf.js's operator map that has operands before it.
 *     pdf.js skips the keyword and keeps the operands for the next operator
 *     (`1 zz g` is `1 g`); PDFium drops them with the keyword (`g` alone,
 *     which it runs as `0 g`). A keyword with no operand before it is
 *     skipped by both, and is read on past: real files hold some;
 *   - a fixed-arity operator with fewer operands than it takes, or more.
 *     pdf.js skips one with too few, where PDFium runs it with zeros, and
 *     keeps the surplus of one with too many for a later operator that is
 *     short (`1 0 g ... g` runs the second `g` with the 1), where PDFium
 *     never does;
 *   - an operand of another kind than its operator takes (OPERAND_KINDS).
 *     pdf.js coerces a string to a number (`/F1 (12) Tf` sets 12 points,
 *     `(1) g` white) and wants a name where PDFium also takes a string
 *     (`(GS0) gs`, `(Fx) Do`) and a string where PDFium also takes a name
 *     (`/H Tj`);
 *   - a `null` among the operands, which pdf.js drops and PDFium counts
 *     (`1 null g` is `1 g` to pdf.js, and `g` of a null, 0, to PDFium);
 *   - an array for `TJ` or `d` that holds what the two read differently
 *     (`arrayOperandFault`);
 *   - a number for `J`, `j`, `M` or `Tr` that the canvas pdf.js draws on
 *     does not take, or that pdf.js masks and PDFium ignores
 *     (`operandValueFault`).
 *
 * The colour operators that take a varying number of operands (`sc`, `scn`
 * and their stroking forms) are returned with whatever they were given.
 */
class Preprocessor {
  private readonly parser: Parser;
  constructor(bytes: Uint8Array) {
    this.parser = new Parser(new Lexer(new ByteStream(bytes)));
  }

  /** Every inline image read so far (`Parser.inlineImages`). */
  get inlineImages(): InlineImageRead[] {
    return this.parser.inlineImages;
  }

  read(): Operation | undefined {
    let args: Value[] | null = null;
    for (;;) {
      const obj = this.parser.getObj();
      if (obj instanceof Cmd) {
        const spec = OP_MAP[obj.cmd];
        if (!spec) {
          if (args !== null && args.length > 0) throw new Stop('Operands before a keyword pdf.js does not know');
          continue;
        }
        const operands = args ?? [];
        if (!spec.variableArgs) {
          if (operands.length !== spec.numArgs) throw new Stop('An operator with fewer operands than it takes, or more');
          const kinds = OPERAND_KINDS[obj.cmd];
          if (!operands.every((operand, i) => isOperandKind(operand, kinds === undefined ? 'n' : kinds[i]!))) {
            throw new Stop('An operand of another kind than its operator takes');
          }
          if (obj.cmd === 'TJ' || obj.cmd === 'd') {
            const fault = arrayOperandFault(obj.cmd, operands[0] as Value[]);
            if (fault) throw new Stop(fault);
          }
          const value = operandValueFault(obj.cmd, operands);
          if (value) throw new Stop(value);
        }
        return { operator: obj.cmd, operands };
      }
      if (obj === EOF) return undefined;
      if (obj === null) throw new Stop('A null operand');
      if (args === null) args = [];
      args.push(obj);
      if (args.length > 33) throw new Stop('Too many arguments');
    }
  }
}

export type GraphicsStateBalance =
  | 'balanced'
  | 'restores_below_start'
  | 'path_left_open'
  | 'path_in_text_object'
  | 'text_left_open'
  | 'clip_without_path'
  | 'xobject_in_text_object'
  | 'text_end_without_begin'
  | 'text_object_in_glyph'
  | 'glyph_metrics_misplaced'
  | 'glyph_marks_outside_box'
  | 'unreadable';

/** Operators that start or extend the current path. */
const PATH_CONSTRUCTION = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
/** Operators that mark the current path as a clip, applied when it is painted or ended. */
const PATH_CLIP = new Set(['W', 'W*']);
/** Operators that paint or end the current path, so pdf.js begins a new one (`consumePath`). */
const PATH_END = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);
/** Operators that show text. pdf.js runs them outside a text object too. */
const TEXT_SHOW = new Set(['Tj', 'TJ', "'", '"']);
/** Painting operators that stroke the path (`B`, `b` and their `*` forms fill it too). */
const PATH_STROKE = new Set(['S', 's', 'B', 'B*', 'b', 'b*']);
/**
 * Operators whose marks a `d1` glyph's bound cannot follow: text, an XObject
 * or a shading (whose extent lives in resources this check does not read),
 * and an ExtGState, which can set the line width, miter limit or a soft mask.
 */
const GLYPH_UNBOUNDED = new Set([...TEXT_SHOW, 'Do', 'sh', 'gs']);

/** A PDF matrix `[a b c d e f]`: (x, y) maps to (a x + c y + e, b x + d y + f). */
type Matrix = readonly [number, number, number, number, number, number];
/** An axis-aligned box: [minX, minY, maxX, maxY]. */
type Box = readonly [number, number, number, number];

/** `m` then `n`, as `cm` concatenates `m` onto the current matrix `n`. */
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];

/** The box holding `box` mapped by `m`. */
function transformBox(box: Box, m: Matrix): Box {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]] as const) {
    xs.push(m[0] * x + m[2] * y + m[4]);
    ys.push(m[1] * x + m[3] * y + m[5]);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The operands as `count` finite numbers, or undefined. */
function finiteNumbers(operands: Value[], count: number): number[] | undefined {
  if (operands.length !== count) return undefined;
  return operands.every((value) => typeof value === 'number' && Number.isFinite(value)) ? (operands as number[]) : undefined;
}

/** What a `d1` glyph's marks are bounded with: its matrix, and the line width and miter limit it set itself. */
interface BoundState {
  ctm: Matrix;
  /** Undefined until the glyph sets it: the caller's carries into the glyph. */
  lineWidth: number | undefined;
  miterLimit: number | undefined;
}

/**
 * Follows a Type3 glyph whose first operator is `d1`, and tells whether
 * every mark it makes lies inside the box `d1` declares, in glyph space. A
 * mark's bound is conservative: a path's points with its curves' control
 * points (a Bézier curve lies in their hull), padded for a stroke by half
 * the line width times the larger of the miter limit and √2 (no miter
 * join, square cap or round one reaches further from the path), and an
 * inline image's unit square, each mapped by the glyph's own `cm`s. pdf.js
 * clips the glyph to the box; PDFium does not, and MuPDF only to a
 * /FontBBox that holds it, so a mark past the box shows only there.
 */
class GlyphBounds {
  private state: BoundState = { ctm: [1, 0, 0, 1, 0, 0], lineWidth: undefined, miterLimit: undefined };
  private readonly saved: BoundState[] = [];
  /** The open path's points, in the space they were built in. */
  private path: [number, number, number, number] | undefined;
  /** Rounding slack, a millionth of the box. */
  private readonly slack: number;

  private constructor(private readonly box: Box) {
    this.slack = 1e-6 * Math.max(1, box[2] - box[0], box[3] - box[1]);
  }

  /** The bound for the box `d1`'s operands declare, or undefined when they are not six finite numbers. */
  static from(operands: Value[]): GlyphBounds | undefined {
    const n = finiteNumbers(operands, 6);
    if (!n) return undefined;
    return new GlyphBounds([Math.min(n[2]!, n[4]!), Math.min(n[3]!, n[5]!), Math.max(n[2]!, n[4]!), Math.max(n[3]!, n[5]!)]);
  }

  /** Runs one operator after `d1`; false when it may mark outside the box, or its bound cannot be followed. */
  run(operator: string, operands: Value[]): boolean {
    if (GLYPH_UNBOUNDED.has(operator)) return false;
    switch (operator) {
      case 'q':
        this.saved.push(this.state);
        return true;
      case 'Q':
        // A `Q` with no `q` of its own is refused by the caller.
        this.state = this.saved.pop() ?? this.state;
        return true;
      case 'cm': {
        const m = finiteNumbers(operands, 6);
        if (!m) return false;
        this.state = { ...this.state, ctm: multiply(m as [number, number, number, number, number, number], this.state.ctm) };
        return true;
      }
      case 'w':
      case 'M': {
        // A canvas ignores a negative width or a miter limit below 1 and
        // keeps the one before, which may be the caller's.
        const value = finiteNumbers(operands, 1)?.[0];
        if (value === undefined || value < (operator === 'w' ? 0 : 1)) return false;
        this.state = operator === 'w' ? { ...this.state, lineWidth: value } : { ...this.state, miterLimit: value };
        return true;
      }
      case 'm': case 'l': case 'c': case 'v': case 'y': {
        const n = finiteNumbers(operands, operator === 'c' ? 6 : operator === 'v' || operator === 'y' ? 4 : 2);
        if (!n) return false;
        for (let i = 0; i < n.length; i += 2) this.addPoint(n[i]!, n[i + 1]!);
        return true;
      }
      case 're': {
        const n = finiteNumbers(operands, 4);
        if (!n) return false;
        const [x, y, w, h] = n as [number, number, number, number];
        this.addPoint(x, y);
        this.addPoint(x + w, y + h);
        return true;
      }
      case 'n':
        this.path = undefined;
        return true;
      case 'EI':
        return this.inside(transformBox([0, 0, 1, 1], this.state.ctm));
      default:
        if (!PATH_END.has(operator)) return true;
    }
    // A painting operator.
    const path = this.path;
    this.path = undefined;
    if (!path) return true;
    let pad = 0;
    if (PATH_STROKE.has(operator)) {
      const { lineWidth, miterLimit } = this.state;
      if (lineWidth === undefined || miterLimit === undefined) return false;
      pad = (lineWidth / 2) * Math.max(miterLimit, Math.SQRT2);
    }
    return this.inside(transformBox([path[0] - pad, path[1] - pad, path[2] + pad, path[3] + pad], this.state.ctm));
  }

  private addPoint(x: number, y: number): void {
    const p = this.path;
    this.path = p ? [Math.min(p[0], x), Math.min(p[1], y), Math.max(p[2], x), Math.max(p[3], y)] : [x, y, x, y];
  }

  /**
   * Whether a mark bounded by `mark` lies inside the box. Any mark is
   * outside a box of no area: pdf.js then drops the `d1` and clips nothing,
   * where Ghostscript clips the glyph away.
   */
  private inside(mark: Box): boolean {
    const [x0, y0, x1, y1] = this.box;
    if (!(x1 > x0 && y1 > y0)) return false;
    const s = this.slack;
    // Written so that a NaN bound is outside.
    return mark[0] >= x0 - s && mark[1] >= y0 - s && mark[2] <= x1 + s && mark[3] <= y1 + s;
  }
}

/**
 * Whether pdf.js runs a `Do` in the stream, before any point where it
 * stops reading it (a stream it cannot read is refused on its own).
 */
export function runsXObject(bytes: Uint8Array): boolean {
  return runsOperator(bytes, RUNS_XOBJECT);
}

/**
 * How pdf.js runs one content stream (a page's `/Contents` joined as pdf.js
 * joins them, a Form XObject, a Type3 glyph with `glyph`, a soft mask's
 * /G, a tiling pattern's cell) in what it leaves to the content that runs
 * after it, or where it parts ways with other viewers inside the stream:
 *
 *   - `'restores_below_start'`: some `Q` comes when every `q` of the stream
 *     is already closed, so pdf.js pops a state its caller saved;
 *   - `'path_left_open'`: a path the stream built is neither painted nor
 *     ended with `n` before some other operator runs, or before the stream
 *     ends. ISO 32000 (8.5.1) allows only more path construction and `W` or
 *     `W*` (which only mark the path as a clip) between building a path and
 *     painting it, and viewers part ways on anything else. pdf.js keeps the
 *     current path on its canvas, outside the graphics state, and 4.10
 *     treats it otherwise than other viewers at many operators: `ET`
 *     begins a new path; after `cm`, pdf.js paints the path where it was
 *     built, where other viewers transform it by the new matrix; a `gs`
 *     with a soft mask draws on to a scratch canvas; a Type3 glyph's `d1` clips and ends it; a Type3 glyph shown
 *     runs its procedure on the same canvas, so the glyph's own `f` paints
 *     it; a `Do` clips the form to its /BBox with the path added to it. At
 *     the end of a form, ending it only restores the state, so the path
 *     joins the caller's next clip; a clockwise rectangle there cancels the
 *     counter-clockwise one after it, and what is drawn under that clip
 *     disappears in pdf.js alone. So while a path is open, any other
 *     operator in pdf.js's operator map is refused, `MP`, `DP`, `BX` and
 *     `EX` included: pdf.js's evaluator then drops those four, but ISO
 *     32000 allows none of them inside a path either. A keyword outside
 *     that map, with no operand before it, counts as nothing;
 *   - `'path_in_text_object'`: a path operator comes between `BT` and `ET`,
 *     which ISO 32000 does not allow. pdf.js (buildPath, while
 *     `parsingText`) runs each such operator between a save and a restore
 *     of its own, so a clip marked on that path is dropped and the current
 *     point is reset, where other viewers keep both. Only `BT` starts a text
 *     object here, as in pdf.js: text shown outside one does not;
 *   - `'text_left_open'`: the stream ends inside a text object (after `BT`,
 *     or after text shown outside one, which pdf.js runs too) with no `ET`.
 *     Text shown in a clipping mode (`Tr` 4 to 7) is held for a clip that
 *     pdf.js applies at the next `ET` it runs, even one of the caller's;
 *   - `'clip_without_path'`: `W` or `W*` comes with no path open. pdf.js
 *     drops such a pending clip at the next restore (`Q`, and the ones it
 *     runs itself around `Do`, `sh`, inline images and Type3 glyphs), where
 *     PDFium keeps it for the next painted path; `W n` alone clips pdf.js
 *     to its empty canvas path;
 *   - `'xobject_in_text_object'`: a `Do` comes inside a text object, or
 *     after text shown outside one with no `ET` since. ISO 32000 allows no
 *     `Do` there, and pdf.js hands the text held for a clip to the form,
 *     whose own `ET` applies it;
 *   - `'text_end_without_begin'`: an `ET` comes with no `BT` of the same
 *     stream open. pdf.js applies the clip held for text at any `ET`, so
 *     the stream would end its caller's text object;
 *   - `'text_object_in_glyph'`: a Type3 glyph (`glyph`), or a stream pdf.js
 *     can run inside its caller's text object (`runByGlyph`: a form a glyph
 *     can run, a soft mask's /G set by a `gs` between `BT` and `ET`, and
 *     what those run), runs `BT` or `ET`. pdf.js runs each in line, so
 *     their `ET` would apply the clip held for the caller's text;
 *   - `'glyph_metrics_misplaced'`: `d0` or `d1` comes anywhere but as the
 *     first operator of a Type3 glyph. pdf.js runs `d1` as a clip to the box
 *     it declares in any stream, where other viewers read it as glyph
 *     metrics only, and strips a glyph's colour operators only when `d1` is
 *     its first;
 *   - `'glyph_marks_outside_box'`: a glyph whose first operator is `d1` may
 *     mark outside the box `d1` declares, which pdf.js alone clips away
 *     (GlyphBounds), or draws with an operator whose marks cannot be
 *     bounded here;
 *   - `'unreadable'`: pdf.js stops reading the stream before its end (it
 *     cannot tokenize something), or this port does (nesting deeper than it
 *     follows, an inline image whose filter is an indirect reference), or
 *     pdf.js reads on where PDFium reads otherwise: tokens run together, a
 *     number spelled leniently (`Lexer`), an inline image dictionary the
 *     two read differently, or operands they pair with operators
 *     differently (`Preprocessor`: a keyword pdf.js does not know after
 *     operands, a fixed-arity operator with too few or too many, an operand
 *     of another kind than the operator takes, a `null`). What pdf.js runs
 *     up to that point had no such `Q`;
 *   - `'balanced'` otherwise. Unclosed `q`s are fine: pdf.js closes them at
 *     the end of the stream.
 *
 * Text is judged only at the end of the stream, where a text object left
 * open would carry a held clip into the content that runs next.
 */
export function graphicsStateBalance(
  bytes: Uint8Array,
  options: { glyph?: boolean; runByGlyph?: boolean } = {},
): GraphicsStateBalance {
  return balanceOf(bytes, options, undefined);
}

/**
 * `graphicsStateBalance`, and from the same reading of the stream its
 * `contentFacts`, for a caller that needs both: lexing is most of what a
 * content check costs, and a stream read once for its balance need not be
 * read again for what else it holds. `facts` is given only for a stream
 * that is `'balanced'`.
 */
export function readContent(
  bytes: Uint8Array,
  options: { glyph?: boolean; runByGlyph?: boolean } = {},
): { balance: GraphicsStateBalance; facts?: ContentFacts } {
  const collector = new FactsCollector();
  const balance = balanceOf(bytes, options, collector);
  return balance === 'balanced' ? { balance, facts: collector.facts() } : { balance };
}

function balanceOf(
  bytes: Uint8Array,
  options: { glyph?: boolean; runByGlyph?: boolean },
  collector: FactsCollector | undefined,
): GraphicsStateBalance {
  const glyph = options.glyph === true;
  const noTextObjects = glyph || options.runByGlyph === true;
  let depth = 0;
  let pathOpen = false;
  // pdf.js's `parsingText`: from `BT` to `ET` only, unlike `textOpen`.
  let inTextObject = false;
  let textOpen = false;
  // Set by a glyph's first operator when it is `d1`.
  let bounds: GlyphBounds | undefined;
  try {
    const preprocessor = new Preprocessor(bytes);
    collector?.reading(preprocessor);
    let first = true;
    for (let operation = preprocessor.read(); operation !== undefined; operation = preprocessor.read(), first = false) {
      const { operator, operands } = operation;
      collector?.see(operator, operands);
      if (pathOpen) {
        if (PATH_END.has(operator)) pathOpen = false;
        else if (!PATH_CONSTRUCTION.has(operator) && !PATH_CLIP.has(operator)) return 'path_left_open';
      } else if (PATH_CONSTRUCTION.has(operator)) {
        if (inTextObject) return 'path_in_text_object';
        pathOpen = true;
      } else if (PATH_CLIP.has(operator)) {
        return 'clip_without_path';
      } else if (operator === 'd0' || operator === 'd1') {
        if (!glyph || !first) return 'glyph_metrics_misplaced';
        if (operator === 'd1' && !(bounds = GlyphBounds.from(operands))) return 'glyph_marks_outside_box';
        continue;
      } else if (operator === 'q') {
        depth++;
      } else if (operator === 'Q') {
        if (depth === 0) return 'restores_below_start';
        depth--;
      } else if (operator === 'BT') {
        if (noTextObjects) return 'text_object_in_glyph';
        inTextObject = true;
        textOpen = true;
      } else if (TEXT_SHOW.has(operator)) {
        textOpen = true;
      } else if (operator === 'ET') {
        if (noTextObjects) return 'text_object_in_glyph';
        if (!inTextObject) return 'text_end_without_begin';
        inTextObject = false;
        textOpen = false;
      } else if (operator === 'Do') {
        if (textOpen) return 'xobject_in_text_object';
      }
      if (bounds && !bounds.run(operator, operands)) return 'glyph_marks_outside_box';
    }
  } catch (err) {
    if (err instanceof Stop || err instanceof RangeError) return 'unreadable';
    throw err;
  }
  if (pathOpen) return 'path_left_open';
  if (textOpen) return 'text_left_open';
  return 'balanced';
}

/**
 * Whether an inline image's stored (unfiltered) data is exactly the bytes
 * its dictionary sizes, in a colour space of `components`: pdf.js took at
 * least that many as its data, and between them and the `EI` it stopped at
 * is only white space. PDFium takes that many bytes and then the next `EI`,
 * so both end the image at one place and draw from the same bytes.
 */
export function storedInlineDataEnds(bytes: Uint8Array, image: InlineImageRead, components: number): boolean {
  const size = Math.ceil((image.width * components * image.bits) / 8) * image.height;
  if (image.length < size) return false;
  for (let i = image.start + size; i < image.end; i++) if (special(bytes[i]!) !== 1) return false;
  return true;
}

/**
 * Every inline image pdf.js reads in a content stream, in order, each
 * ending where every viewer ends it (`Parser.inlineImageRead`). Undefined
 * when the stream cannot be read to its end as `graphicsStateBalance` reads
 * it, which refuses such a stream on its own.
 */
export function inlineImagesOf(bytes: Uint8Array): InlineImageRead[] | undefined {
  return contentFacts(bytes)?.inlineImages;
}

/** A category of a /Resources dictionary that content names things in. */
export type ResourceCategory = 'XObject' | 'ExtGState' | 'Shading' | 'Font' | 'ColorSpace' | 'Pattern' | 'Properties';

/** The colour spaces `cs` and `CS` name that neither viewer looks up in /Resources /ColorSpace. */
const SPACES_WITHOUT_RESOURCES = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Pattern']);
/** Colour-space families whose parameters name no other colour space. */
const SELF_CONTAINED_FAMILIES = new Set(['CalGray', 'CalRGB', 'Lab', 'ICCBased']);

/**
 * Whether an inline image's colour space names one in the content's
 * /Resources /ColorSpace: a name that is no device space (or abbreviation
 * of one), on its own or as the base of an /Indexed space or the alternate
 * of a /Separation or /DeviceN one. A family this does not know counts.
 */
function inlineSpaceNamesResource(space: Value | undefined, depth = 0): boolean {
  if (space instanceof Name) return !INLINE_DEVICE_COMPONENTS.has(space.name) && space.name !== 'Pattern';
  if (!Array.isArray(space) || depth > 8) return false;
  const family = space[0];
  if (!(family instanceof Name)) return false;
  if (family.name === 'Indexed' || family.name === 'I') return inlineSpaceNamesResource(space[1], depth + 1);
  if (family.name === 'Separation' || family.name === 'DeviceN') return inlineSpaceNamesResource(space[2], depth + 1);
  if (family.name === 'Pattern') return space.length > 1 && inlineSpaceNamesResource(space[1], depth + 1);
  return !INLINE_DEVICE_COMPONENTS.has(family.name) && !SELF_CONTAINED_FAMILIES.has(family.name);
}

/**
 * The /Resources categories the operators pdf.js runs in a content stream
 * name things in: `Do` /XObject, `gs` /ExtGState, `sh` /Shading, `Tf` and
 * any text shown /Font, `cs` or `CS` with a name other than a device space
 * or /Pattern /ColorSpace (the inline-image abbreviations too: PDFium looks
 * `/G cs` up), `scn` or `SCN` with a name /Pattern, `BDC` or `DP` with a
 * named property list /Properties, and an inline image whose colour space
 * names one /ColorSpace. Undefined when the stream is one pdf.js cannot be
 * shown to read as other viewers do (`'unreadable'` to
 * `graphicsStateBalance`).
 */
export function resourceCategoriesUsed(bytes: Uint8Array): Set<ResourceCategory> | undefined {
  return contentFacts(bytes)?.categories;
}

const RUNS_XOBJECT: ReadonlySet<string> = new Set(['Do']);

/**
 * Whether pdf.js runs one of `operators` in the stream, before any point
 * where it stops reading it (a stream it cannot read is refused on its own).
 */
export function runsOperator(bytes: Uint8Array, operators: ReadonlySet<string>): boolean {
  try {
    const preprocessor = new Preprocessor(bytes);
    for (let operation = preprocessor.read(); operation !== undefined; operation = preprocessor.read()) {
      if (operators.has(operation.operator)) return true;
    }
  } catch (err) {
    if (err instanceof Stop || err instanceof RangeError) return false;
    throw err;
  }
  return false;
}

/**
 * The names of the ExtGStates a content stream sets (`gs`) while text is
 * open, as `graphicsStateBalance` follows it: from `BT`, or from text shown
 * outside a text object, to the next `ET`. With `always`, every one it sets:
 * for a stream pdf.js runs inside its caller's text object (a Type3 glyph).
 * pdf.js runs the /G of a soft mask such a state carries in line, at the
 * `gs`, so an `ET` in it would apply the clip held for the text shown so
 * far (page-content.ts follows the names). Undefined when the stream is one
 * pdf.js cannot be shown to read as other viewers do.
 */
export function extGStatesSetInText(bytes: Uint8Array, options: { always?: boolean } = {}): Set<string> | undefined {
  const facts = contentFacts(bytes);
  return facts && (options.always === true ? facts.statesSet : facts.statesSetInText);
}

/**
 * A colour space as a colour operator's operands are checked against it:
 * how many it takes, whether they feed a tint transform (a /Separation or
 * /DeviceN space, where each must lie in 0 to 1), for an /Indexed space
 * its highest index (the operand must be an integer up to it), for a
 * /CalRGB space the `bounds` each operand must lie within, a low and a
 * high end for each (one viewer brings an operand outside them back in,
 * the other computes with it as written), and for a /Lab space its white
 * point and /Range (`lab`: the white's X and Z, then the low and high end
 * for a* and for b*), by which the colour each viewer makes of the
 * operands is worked out; `'pattern'` (a /Pattern space with no space
 * under it: its operand is a pattern's name) or `'unknown'` (not checked).
 * `underPattern` marks the space under a /Pattern space (`[/Pattern
 * /DeviceRGB]`), in which an uncoloured tiling pattern is painted: the
 * numbers before the pattern's name are a colour of that space, and are
 * held to it as any colour is. `startSurplus`
 * marks the /DeviceGray a stream starts in where a colour given more
 * operands than that space takes is no difference between the viewers (a
 * Type3 glyph's, and in PDFium's reading an /Alpha soft mask's), for as
 * long as the stream has not set a space or a device colour itself: there a
 * colour may come with up to START_SURPLUS_OPERANDS operands
 * (`colourOperandFault`).
 */
export type OperandSpace =
  | {
    components: number; tint: boolean; high?: number; bounds?: readonly number[]; lab?: readonly number[]; startSurplus?: true; underPattern?: true;
    /** /DeviceGray itself, in both viewers: the space a page starts in, or one `g`, `G` or `/DeviceGray cs` set. */
    gray?: true;
  }
  | 'pattern' | 'unknown';

/**
 * How far apart, in levels of 255 on any of red, green and blue, pdf.js and
 * PDFium may paint one /Lab colour. The two never paint one alike: pdf.js
 * converts from the white the space names and ends with a square root,
 * PDFium from a white of its own and ends with sRGB's curve, which alone
 * puts a mid gray 11 levels apart. Up to this, a /Lab colour is a shade
 * off, as the colours of Tailwind's palette are that WeasyPrint writes for
 * CSS's `oklch()` (9 to 13 apart, 16 at most over what it writes for
 * colours inside sRGB). Past it the two part by more than a shade, and by
 * a hundred for a strong blue: text in `lch(50% 130 300)` on a ground of
 * the colour pdf.js makes of it is not there for the signer and plain in
 * Chrome. What is left under the bound is text 16 levels from its ground
 * in one viewer and level with it in the other.
 */
export const LAB_VIEWERS_APART = 16;

/**
 * How far apart pdf.js and PDFium paint the /Lab colour `l a b`, in levels
 * of 255: the largest difference on red, green or blue. `lab` is the
 * space's white point (its X and Z; Y is 1) and its /Range for a* and b*.
 *
 * pdf.js 4.10 (`LabCS`): a* and b* are brought within the /Range, the
 * colour goes to XYZ against the space's white, then through a matrix for
 * D50 when the white's Z is below 1 and for D65 otherwise, and each
 * component's square root is the level. PDFium (`CPDF_LabCS::GetRGB`)
 * never reads the /Range or the white: XYZ against a white of 0.957, 1,
 * 1.0889, sRGB's matrix, and sRGB's own curve from a table. Each is
 * within a level of what the viewer draws, for every colour measured.
 */
export function labViewersApart(l: number, a: number, b: number, lab: readonly number[]): number {
  const [whiteX, whiteZ, aMin, aMax, bMin, bMax] = lab as [number, number, number, number, number, number];
  const level = (value: number) => Math.min(255, Math.max(0, Math.round(value * 255)));
  const m = (l + 16) / 116;
  // pdf.js.
  const cube = (x: number) => (x >= 6 / 29 ? x ** 3 : (108 / 841) * (x - 4 / 29));
  const x = whiteX * cube(m + Math.min(Math.max(a, aMin), aMax) / 500);
  const y = cube(m);
  const z = whiteZ * cube(m - Math.min(Math.max(b, bMin), bMax) / 200);
  const linear = whiteZ < 1
    ? [x * 3.1339 + y * -1.617 + z * -0.4906, x * -0.9785 + y * 1.916 + z * 0.0333, x * 0.072 + y * -0.229 + z * 1.4057]
    : [x * 3.2406 + y * -1.5372 + z * -0.4986, x * -0.9689 + y * 1.8758 + z * 0.0415, x * 0.0557 + y * -0.204 + z * 1.057];
  const pdfjs = linear.map((value) => (value > 0 ? level(Math.sqrt(value)) : 0));
  // PDFium.
  const curve = (v: number) => (v < 0.2069 ? 0.12842 * (v - 0.1379) : v ** 3);
  const [px, py, pz] = [0.957 * curve(m + a / 500), curve(m), 1.0889 * curve(m - b / 200)];
  const pdfium = [3.241 * px - 1.5374 * py - 0.4986 * pz, -0.9692 * px + 1.876 * py + 0.0416 * pz, 0.0556 * px - 0.204 * py + 1.057 * pz].map((value) => {
    const c = Math.min(Math.max(value, 0), 1);
    return level(c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  });
  // A colour that is no number in either is one no rule here can speak for.
  const apart = Math.max(...pdfjs.map((value, i) => Math.abs(value - pdfium[i]!)));
  return Number.isNaN(apart) ? Infinity : apart;
}

/** The most operands a colour in such a starting space may have: as many as a device or ICC colour. */
const START_SURPLUS_OPERANDS = 4;
/** PDFium keeps the last 16 operands of an operator (`kParamBufSize`); pdf.js keeps them all. */
const PDFIUM_OPERANDS_KEPT = 16;
/** Of the operands of `sc` and `SC` PDFium keeps the last four, as many as a device colour has (`Handle_SetColor_Fill`). */
const PDFIUM_SC_OPERANDS_KEPT = 4;

/**
 * What one content stream does to colour spaces and colours, in order
 * (`colourProgram`); opaque outside this module. `values` holds the
 * operands of the few colours whose numbers matter beyond their count:
 * those of up to four numbers not all within 0 to 1.
 */
export interface ColourProgram {
  readonly codes: number[];
  readonly names: string[];
  readonly values: number[];
}

const COLOUR_SAVE = 0;
const COLOUR_RESTORE = 1;
const COLOUR_DEVICE = 2;
const COLOUR_SPACE = 3;
const COLOUR_SET = 4;
const COLOUR_XOBJECT = 5;
const COLOUR_STATE = 6;
/** `cs` or `CS` given a whole number where a name belongs; its payload names the number as PDF writes it. */
const COLOUR_SPACE_NUMBER = 7;
/**
 * Bits of a COLOUR_SET's payload: the operand count (below COUNT_MASK + 1),
 * whether all are numbers, whether all lie in 0 to 1, a lone index plus one
 * (nine bits from INDEX_SHIFT), whether the operator is `sc` or `SC`, and
 * whether the operands are kept: the next code is then where in `values`.
 */
const COUNT_MASK = 63;
const SET_NUMBERS = 64;
const SET_UNIT = 128;
const INDEX_SHIFT = 8;
const INDEX_MASK = 511;
const SET_BY_SC = 1 << 17;
const SET_VALUES_KEPT = 1 << 18;
/** The last operand is a name, a pattern's: what the other flags say is said of the operands before it. */
const SET_NAMED = 1 << 19;
/** The most operands a colour may have for them to be kept: a /Lab or /CalRGB colour has three. */
const VALUES_KEPT_UP_TO = 4;
/** Colour operators by what they set: [stroke, components]; 0 components for `sc` and `scn`. */
const COLOUR_OPERATORS: Record<string, readonly [boolean, number]> = Object.assign(Object.create(null) as Record<string, readonly [boolean, number]>, {
  g: [false, 1], rg: [false, 3], k: [false, 4], G: [true, 1], RG: [true, 3], K: [true, 4],
  sc: [false, 0], scn: [false, 0], SC: [true, 0], SCN: [true, 0],
});
/** Names pdf.js reads as a device space in `cs` without looking at the resources, where PDFium looks there. */
const PDFJS_ONLY_SPACE_NAMES = new Set(['G', 'RGB', 'CMYK', 'DeviceRGBA']);
const DEVICE_SPACE_NAMES: Record<string, number> = Object.assign(Object.create(null) as Record<string, number>, {
  DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4,
});
/** /DeviceGray, as an operator of the stream's own sets it. */
const DEVICE_GRAY: OperandSpace = { components: 1, tint: false, gray: true };

/**
 * The operators of a content stream that bear on colour, as pdf.js runs
 * them: `q` and `Q`, the device colour operators, `cs` and `CS` with the
 * name they give, `sc`, `SC`, `scn` and `SCN` with what their operands are,
 * and `Do` and `gs` with their names (a form runs in the caller's colour
 * state). Undefined when the stream cannot be read to its end (it is
 * refused as unreadable on its own). Kept packed, an integer an operator:
 * a page of a million coloured paths is a few megabytes.
 */
export function colourProgram(bytes: Uint8Array): ColourProgram | undefined {
  return contentFacts(bytes)?.colour;
}

/**
 * What the checks of a canonical copy read from one content stream besides
 * its balance, all from one reading of it (`contentFacts`, or
 * `readContent` with the balance): each is what the function named gives
 * on its own.
 */
export interface ContentFacts {
  /** Every operator pdf.js runs in the stream (`runsOperator`, for a stream read to its end). */
  operators: Set<string>;
  /** `extGStatesSetInText`. */
  statesSetInText: Set<string>;
  /** `extGStatesSetInText` with `always`: every ExtGState the stream sets. */
  statesSet: Set<string>;
  /** `resourceCategoriesUsed`. */
  categories: Set<ResourceCategory>;
  /** `colourProgram`. */
  colour: ColourProgram;
  /** `inlineImagesOf`. */
  inlineImages: InlineImageRead[];
  /** The names the stream gives `sh`: the shadings it paints outright, not through a pattern. */
  shadingsPainted: Set<string>;
  /**
   * Those of them it paints through a matrix that leaves an area. A `cm`
   * of the stream's own whose determinant is 0 (`1 0 0 0 0 0 cm`) maps
   * everything onto a line, whatever matrix the stream is run under and
   * whatever is concatenated after it, until the `Q` that restores the
   * matrix before it: neither viewer paints anything of a shading there.
   */
  shadingsPaintedThroughArea: Set<string>;
  /** How many operators pdf.js runs in the stream. */
  operatorCount: number;
  /**
   * What the stream runs besides its own operators, and how often: a `Do`
   * or a `gs` by its name (`Do F`, `gs GS0`), and a pattern set as a colour
   * (`scn P0`), whose cell pdf.js reads once for the stream. The name is
   * everything after the first space, and may hold spaces of its own.
   */
  runs: Map<string, number>;
}

/**
 * The facts of a content stream (`ContentFacts`), or undefined when the
 * stream cannot be read to its end as `graphicsStateBalance` reads it,
 * which refuses such a stream on its own.
 */
export function contentFacts(bytes: Uint8Array): ContentFacts | undefined {
  const collector = new FactsCollector();
  try {
    const preprocessor = new Preprocessor(bytes);
    collector.reading(preprocessor);
    for (let operation = preprocessor.read(); operation !== undefined; operation = preprocessor.read()) {
      collector.see(operation.operator, operation.operands);
    }
  } catch (err) {
    if (err instanceof Stop || err instanceof RangeError) return undefined;
    throw err;
  }
  return collector.facts();
}

/** Gathers a stream's `ContentFacts` from its operators, given one at a time in the order pdf.js runs them. */
class FactsCollector {
  private preprocessor: Preprocessor | undefined;
  private readonly operators = new Set<string>();
  private readonly statesSet = new Set<string>();
  private readonly statesSetInText = new Set<string>();
  private readonly categories = new Set<ResourceCategory>();
  private readonly shadingsPainted = new Set<string>();
  private readonly shadingsPaintedThroughArea = new Set<string>();
  /** Whether a `cm` of the stream's own has left the matrix with no area, and what that was at each `q`. */
  private flat = false;
  private readonly flatSaved: boolean[] = [];
  private readonly codes: number[] = [];
  private readonly names: string[] = [];
  private readonly values: number[] = [];
  private readonly nameIndexes = new Map<string, number>();
  private textOpen = false;
  private count = 0;
  private readonly runs = new Map<string, number>();

  /** The reader the operators come from, which holds the inline images it has read. */
  reading(preprocessor: Preprocessor): void {
    this.preprocessor = preprocessor;
  }

  /** The facts, once the stream has been read to its end. */
  facts(): ContentFacts {
    return {
      operators: this.operators,
      statesSet: this.statesSet,
      statesSetInText: this.statesSetInText,
      categories: this.categories,
      colour: { codes: this.codes, names: this.names, values: this.values },
      inlineImages: this.preprocessor?.inlineImages ?? [],
      shadingsPainted: this.shadingsPainted,
      shadingsPaintedThroughArea: this.shadingsPaintedThroughArea,
      operatorCount: this.count,
      runs: this.runs,
    };
  }

  private nameIndex(name: string): number {
    let index = this.nameIndexes.get(name);
    if (index === undefined) {
      index = this.names.push(name) - 1;
      this.nameIndexes.set(name, index);
    }
    return index;
  }

  private emit(code: number, stroke: boolean, payload: number): void {
    this.codes.push(code | (stroke ? 8 : 0) | (payload << 4));
  }

  see(operator: string, operands: Value[]): void {
    this.operators.add(operator);
    this.count++;
    const first = operands[0];
    const last = operands[operands.length - 1];
    if ((operator === 'Do' || operator === 'gs') && first instanceof Name) {
      this.runs.set(`${operator} ${first.name}`, (this.runs.get(`${operator} ${first.name}`) ?? 0) + 1);
    } else if ((operator === 'scn' || operator === 'SCN') && last instanceof Name) {
      this.runs.set(`scn ${last.name}`, 1);
    }
    switch (operator) {
      case 'q':
        this.flatSaved.push(this.flat);
        this.emit(COLOUR_SAVE, false, 0);
        return;
      case 'Q':
        // A `Q` with no `q` of the stream's own brings back a matrix of the caller's.
        this.flat = this.flatSaved.pop() ?? false;
        this.emit(COLOUR_RESTORE, false, 0);
        return;
      case 'cm': {
        // Exactly 0, as the operands are written: one that only rounds to it may leave an area in one viewer.
        const [a, b, c, d] = operands as number[];
        if (a! * d! - b! * c! === 0) this.flat = true;
        return;
      }
      case 'BT':
        this.textOpen = true;
        return;
      case 'ET':
        this.textOpen = false;
        return;
      case 'Tj': case 'TJ': case "'": case '"':
        this.textOpen = true;
        this.categories.add('Font');
        return;
      case 'Tf':
        this.categories.add('Font');
        return;
      case 'Do':
        this.categories.add('XObject');
        if (first instanceof Name) this.emit(COLOUR_XOBJECT, false, this.nameIndex(first.name));
        return;
      case 'gs':
        this.categories.add('ExtGState');
        if (first instanceof Name) {
          this.statesSet.add(first.name);
          if (this.textOpen) this.statesSetInText.add(first.name);
          this.emit(COLOUR_STATE, false, this.nameIndex(first.name));
        }
        return;
      case 'sh':
        this.categories.add('Shading');
        if (first instanceof Name) {
          this.shadingsPainted.add(first.name);
          if (!this.flat) this.shadingsPaintedThroughArea.add(first.name);
        }
        return;
      case 'cs': case 'CS':
        if (!(last instanceof Name) || !SPACES_WITHOUT_RESOURCES.has(last.name)) this.categories.add('ColorSpace');
        if (typeof first === 'number') this.emit(COLOUR_SPACE_NUMBER, operator === 'CS', this.nameIndex(String(first)));
        else this.emit(COLOUR_SPACE, operator === 'CS', first instanceof Name ? this.nameIndex(first.name) + 1 : 0);
        return;
      case 'BDC': case 'DP':
        if (last instanceof Name) this.categories.add('Properties');
        return;
      case 'EI':
        if (last instanceof InlineImage && inlineSpaceNamesResource(last.colourSpace)) this.categories.add('ColorSpace');
        return;
      default:
    }
    const colour = COLOUR_OPERATORS[operator];
    if (!colour) return;
    if (colour[1] > 0) {
      this.emit(COLOUR_DEVICE, colour[0], colour[1]);
      return;
    }
    // `scn` with a pattern's name last: the operands before it are the
    // colour an uncoloured pattern is painted in.
    const named = (operator === 'scn' || operator === 'SCN') && last instanceof Name;
    if (named) this.categories.add('Pattern');
    const colours = named ? operands.slice(0, -1) : operands;
    const numbers = colours.every((value) => typeof value === 'number' && Number.isFinite(value));
    const unit = numbers && colours.every((value) => (value as number) >= 0 && (value as number) <= 1);
    // A lone integer from 0 to 255, as an /Indexed space takes: kept, plus one.
    const index = colours.length === 1 && numbers && Number.isInteger(first) && (first as number) >= 0 && (first as number) <= 255
      ? (first as number) + 1 : 0;
    const bySc = operator === 'sc' || operator === 'SC';
    const kept = numbers && !unit && colours.length > 0 && colours.length <= VALUES_KEPT_UP_TO;
    this.emit(COLOUR_SET, colour[0],
      operands.length | (numbers ? SET_NUMBERS : 0) | (unit ? SET_UNIT : 0) | (index << INDEX_SHIFT) | (bySc ? SET_BY_SC : 0) | (kept ? SET_VALUES_KEPT : 0)
        | (named ? SET_NAMED : 0));
    if (kept) {
      this.codes.push(this.values.length);
      for (const value of colours) this.values.push(value as number);
    }
  }
}

/** Where a stream's colour operators run: the colour spaces it starts in, and what its resources hold. */
export interface ColourContext {
  fill: OperandSpace;
  stroke: OperandSpace;
  /** The colour space the stream's resources give `name`, or undefined when pdf.js and PDFium would not both build one from it. */
  space(name: string): OperandSpace | undefined;
  /**
   * Whether PDFium could find a colour space under `name` where it looks
   * one up for this stream: in the stream's /ColorSpace resources, or, for
   * want of any, in the page's. Without it, it could.
   */
  holds?(name: string): boolean;
  /** Called at each `Do`, with the colour spaces then current. */
  xobject?(name: string, fill: OperandSpace, stroke: OperandSpace): void;
  /** Called at each `gs`, likewise. */
  graphicsState?(name: string, fill: OperandSpace, stroke: OperandSpace): void;
}

export type ColourFault = 'colour_space_unresolved' | 'colour_operands';

/**
 * Follows the current fill and stroke colour spaces through a stream's
 * colour operators (`program`), across `q` and `Q`, and tells where pdf.js
 * and PDFium would part ways:
 *
 *   - `'colour_space_unresolved'`: `cs` or `CS` names a space the stream's
 *     resources do not hold as one both viewers build (pdf.js then paints
 *     in /DeviceGray, PDFium keeps the space it had), or names /G, /RGB,
 *     /CMYK or /DeviceRGBA, which pdf.js reads as device spaces without
 *     looking at the resources; or is given a whole number where a name
 *     belongs (a `cs` given anything else is unreadable to `Preprocessor`,
 *     before this) anywhere but in /DeviceGray. pdf.js builds no space
 *     from a number and goes on in /DeviceGray; PDFium looks the number up
 *     as the empty name, and for want of a space under it keeps the space
 *     it had. In /DeviceGray itself (`gray`) the two are then in one space
 *     with one colour, as LaTeX's colorspace package leaves them when it
 *     writes `0 cs 0 CS 1 sc 1 SC` after `0 g 0 G`; after `1 0 0 rg` the
 *     same `1 sc` is white to pdf.js and leaves PDFium's red. And only
 *     where the resources PDFium looks in hold no space under the empty
 *     name, nor under the number written as one (`holds`);
 *   - `'colour_operands'`: `sc`, `SC`, `scn` or `SCN` in a space that is
 *     not a pattern space, or the colour an uncoloured pattern is given in
 *     the space under one (`[/Pattern /DeviceRGB]`: the numbers before the
 *     pattern's name), comes with operands that are not numbers, one for
 *     each component of the space (`/DeviceRGB cs 1 sc` is red to pdf.js,
 *     which reads the missing components as zero, and no change to PDFium),
 *     or, for a /Separation or /DeviceN space, with a tint outside 0 to 1
 *     (pdf.js runs the tint transform on it, PDFium clamps it first), or,
 *     for an /Indexed space, with anything but an integer up to its highest
 *     index (pdf.js rounds 0.6 to 1 and reads past the table, PDFium
 *     truncates and clamps), or, for a /CalRGB space, with a number
 *     outside the space's `bounds` (pdf.js brings a component back within 0
 *     to 1, PDFium computes with it as written), or, for a /Lab space,
 *     with a colour the two paint more than LAB_VIEWERS_APART apart
 *     (`labViewersApart`, which also brings a* and b* within the /Range as
 *     pdf.js alone does); or, in any space, with more
 *     operands than PDFium keeps: the last 16 for `scn` and `SCN` (for a
 *     /DeviceN space of 17 inks that is too few, and it sets no colour
 *     where pdf.js sets one), the last four for `sc` and `SC` (so it sets
 *     none in a /DeviceN space of five inks).
 *
 * One surplus is taken: in a starting /DeviceGray marked `startSurplus`,
 * `sc` or `scn` with up to four numbers. Ghostscript writes a colour with
 * no `cs` of its own, meant for the page's ICC space (`0 0.6 0 scn`), where
 * the space is already current at the point the stream is run from. In a
 * Type3 glyph both viewers start in /DeviceGray whatever the caller was in,
 * and both take the first operand for the gray. In the group of an /Alpha
 * soft mask pdf.js starts in the caller's space and PDFium in /DeviceGray,
 * and the colour is no part of what the mask does (page-content.ts). No
 * more than four: PDFium keeps an operator's last 16 operands and pdf.js
 * all of them, so past that the first is not the same number in both.
 *
 * Operands in an `'unknown'` space (one the caller could not resolve, in a
 * stream whose resources it does not know) are not checked.
 */
export function colourOperandFault(program: ColourProgram, context: ColourContext): ColourFault | undefined {
  let fill = context.fill;
  let stroke = context.stroke;
  const saved: Array<[OperandSpace, OperandSpace]> = [];
  for (let at = 0; at < program.codes.length; at++) {
    const packed = program.codes[at]!;
    const code = packed & 7;
    const forStroke = (packed & 8) !== 0;
    const payload = packed >> 4;
    let space: OperandSpace | undefined;
    if (code === COLOUR_SAVE) {
      saved.push([fill, stroke]);
      continue;
    } else if (code === COLOUR_RESTORE) {
      // A `Q` with no `q` of its own is refused on its own.
      [fill, stroke] = saved.pop() ?? [fill, stroke];
      continue;
    } else if (code === COLOUR_XOBJECT) {
      context.xobject?.(program.names[payload]!, fill, stroke);
      continue;
    } else if (code === COLOUR_STATE) {
      context.graphicsState?.(program.names[payload]!, fill, stroke);
      continue;
    } else if (code === COLOUR_SET) {
      const named = (payload & SET_NAMED) !== 0;
      // The operands kept for this colour: the code after it says where.
      const valuesAt = (payload & SET_VALUES_KEPT) !== 0 ? program.codes[++at]! : undefined;
      if ((payload & COUNT_MASK) > ((payload & SET_BY_SC) !== 0 ? PDFIUM_SC_OPERANDS_KEPT : PDFIUM_OPERANDS_KEPT)) return 'colour_operands';
      const current = forStroke ? stroke : fill;
      if (current === 'pattern' || current === 'unknown') continue;
      // The operands that are the colour: all of them, or those before a pattern's name.
      const count = (payload & COUNT_MASK) - (named ? 1 : 0);
      if (current.underPattern) {
        // A pattern's name alone is a coloured pattern's, which takes no
        // colour; and numbers with no name are not a pattern's colour.
        if (!named || count === 0) continue;
      } else if (named) {
        return 'colour_operands';
      }
      const numbers = (payload & SET_NUMBERS) !== 0;
      const unit = (payload & SET_UNIT) !== 0;
      const surplus = current.startSurplus === true && count > current.components && count <= START_SURPLUS_OPERANDS;
      if (!numbers || (count !== current.components && !surplus) || (current.tint && !unit)) return 'colour_operands';
      const index = ((payload >> INDEX_SHIFT) & INDEX_MASK) - 1;
      if (current.high !== undefined && (index < 0 || index > current.high)) return 'colour_operands';
      if (current.bounds && !surplus) {
        const bounds = current.bounds;
        // Operands all within 0 to 1 are not kept: they pass where every bound takes that in.
        const within = unit
          ? bounds.every((bound, i) => (i % 2 === 0 ? bound <= 0 : bound >= 1))
          : valuesAt !== undefined && bounds.every((bound, i) => {
            const value = program.values[valuesAt + (i >> 1)]!;
            return i % 2 === 0 ? value >= bound : value <= bound;
          });
        if (!within) return 'colour_operands';
      }
      // A /Lab colour: by how far apart the two paint it. Operands all
      // within 0 to 1 are not kept: they are next to black in both where
      // the /Range takes 0 to 1 in, and not where it does not (pdf.js
      // brings a* and b* within a /Range of [-100 -100 -100 -100], and
      // paints `1 0 0` blue where PDFium paints it black), so there the
      // corners of what they can be are tried.
      if (current.lab && !surplus) {
        const lab = current.lab;
        const colours: number[][] = unit
          ? [0, 1].flatMap((l) => [0, 1].flatMap((a) => [0, 1].map((b) => [l, a, b])))
          : [valuesAt === undefined ? [NaN, NaN, NaN] : program.values.slice(valuesAt, valuesAt + 3)];
        if (colours.some(([l, a, b]) => !(labViewersApart(l!, a!, b!, lab) <= LAB_VIEWERS_APART))) return 'colour_operands';
      }
      continue;
    } else if (code === COLOUR_DEVICE) {
      space = payload === 1 ? DEVICE_GRAY : { components: payload, tint: false };
    } else if (code === COLOUR_SPACE_NUMBER) {
      const current = forStroke ? stroke : fill;
      const inGray = typeof current === 'object' && current.gray === true;
      const found = context.holds === undefined || context.holds('') || context.holds(program.names[payload]!);
      if (!inGray || found) return 'colour_space_unresolved';
      space = DEVICE_GRAY;
    } else {
      const name = payload === 0 ? undefined : program.names[payload - 1]!;
      if (name === undefined || PDFJS_ONLY_SPACE_NAMES.has(name)) return 'colour_space_unresolved';
      const device = DEVICE_SPACE_NAMES[name];
      space = device === 1 ? DEVICE_GRAY : device !== undefined ? { components: device, tint: false } : name === 'Pattern' ? 'pattern' : context.space(name);
      if (space === undefined) return 'colour_space_unresolved';
    }
    if (forStroke) stroke = space;
    else fill = space;
  }
  return undefined;
}
