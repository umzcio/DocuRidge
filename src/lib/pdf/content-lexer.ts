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
 * operators, the inline-image end search, the one-token lookahead and the
 * argument bookkeeping that can end the stream.
 *
 * Only what decides the operator sequence is kept: values are reduced to
 * what pdf.js later branches on (a string's emptiness, a name, an integer),
 * and the image data itself is never decoded.
 *
 * Worker-side and pure: no imports at all.
 */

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

/** An inline image, as an operand of `EI`. */
class InlineImage {}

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

class Lexer {
  currentChar = -1;
  beginInlineImagePos = -1;
  constructor(readonly stream: ByteStream) {
    this.nextChar();
  }

  nextChar(): number {
    return (this.currentChar = this.stream.getByte());
  }

  peekChar(): number {
    return this.stream.peekByte();
  }

  getNumber(): number {
    let ch = this.currentChar;
    let eNotation = false;
    let divideBy = 0;
    let sign = 1;
    if (ch === 0x2d) {
      sign = -1;
      ch = this.nextChar();
      if (ch === 0x2d) ch = this.nextChar();
    } else if (ch === 0x2b) {
      ch = this.nextChar();
    }
    if (ch === 0x0a || ch === 0x0d) {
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
      } else if (ch === 0x45 || ch === 0x65) {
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
    if (str === 'true') return true;
    if (str === 'false') return false;
    if (str === 'null') return null;
    if (str === 'BI') this.beginInlineImagePos = this.stream.pos;
    return Cmd.get(str);
  }
}

class Parser {
  buf1: Token = EOF;
  buf2: Token | null = EOF;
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

  makeInlineImage(depth: number): InlineImage {
    const stream = this.lexer.stream;
    const dict = new Map<string, Value>();
    while (!isCmd(this.buf1, 'ID') && this.buf1 !== EOF) {
      if (!(this.buf1 instanceof Name)) throw new Stop('Dictionary key must be a name object');
      const key = this.buf1.name;
      this.shift();
      if ((this.buf1 as Token) === EOF) break;
      dict.set(key, this.getObj(depth + 1) as Value);
    }
    switch (Parser.inlineFilterName(dict)) {
      case 'DCT':
      case 'DCTDecode':
        this.findDCTDecodeInlineStreamEnd(stream);
        break;
      case 'A85':
      case 'ASCII85Decode':
        this.findASCII85DecodeInlineStreamEnd(stream);
        break;
      case 'AHx':
      case 'ASCIIHexDecode':
        this.findASCIIHexDecodeInlineStreamEnd(stream);
        break;
      default:
        this.findDefaultInlineStreamEnd(stream);
    }
    Parser.checkInlineFilter(dict);
    this.buf2 = Cmd.get('EI');
    this.shift();
    return new InlineImage();
  }

  findDefaultInlineStreamEnd(stream: ByteStream): void {
    const E = 0x45, I = 0x49, SPACE = 0x20, LF = 0x0a, CR = 0x0d, NUL = 0x00;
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
          const tmpLexer = new Lexer(new ByteStream(followingBytes.slice()));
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
    // pdf.js then steps back four bytes to measure the data, and forward again.
    stream.skip(-4);
    stream.skip(4);
  }

  findDCTDecodeInlineStreamEnd(stream: ByteStream): void {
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
    if (b === -1) {
      stream.skip(-(stream.pos - startPos));
      this.findDefaultInlineStreamEnd(stream);
      return;
    }
    this.inlineStreamSkipEI(stream);
  }

  findASCII85DecodeInlineStreamEnd(stream: ByteStream): void {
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
    if (ch === -1) {
      stream.skip(-(stream.pos - startPos));
      this.findDefaultInlineStreamEnd(stream);
      return;
    }
    this.inlineStreamSkipEI(stream);
  }

  findASCIIHexDecodeInlineStreamEnd(stream: ByteStream): void {
    const startPos = stream.pos;
    let ch = 0;
    while ((ch = stream.getByte()) !== -1) {
      if (ch === 0x3e) break;
    }
    if (ch === -1) {
      stream.skip(-(stream.pos - startPos));
      this.findDefaultInlineStreamEnd(stream);
      return;
    }
    this.inlineStreamSkipEI(stream);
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

/** EvaluatorPreprocessor.read: the next operator pdf.js runs, or undefined at the end. */
class Preprocessor {
  private readonly parser: Parser;
  private nonProcessedArgs: Value[] = [];
  private isPathOp = false;
  private numInvalidPathOps = 0;
  constructor(bytes: Uint8Array) {
    this.parser = new Parser(new Lexer(new ByteStream(bytes)));
  }

  read(): string | undefined {
    let args: Value[] | null = null;
    for (;;) {
      const obj = this.parser.getObj();
      if (obj instanceof Cmd) {
        const spec = OP_MAP[obj.cmd];
        if (!spec) continue;
        let argsLength = args !== null ? args.length : 0;
        if (!this.isPathOp) this.numInvalidPathOps = 0;
        this.isPathOp = spec.path;
        if (!spec.variableArgs) {
          if (argsLength !== spec.numArgs) {
            while (argsLength > spec.numArgs) {
              this.nonProcessedArgs.push(args!.shift()!);
              argsLength--;
            }
            while (argsLength < spec.numArgs && this.nonProcessedArgs.length !== 0) {
              if (args === null) args = [];
              args.unshift(this.nonProcessedArgs.pop()!);
              argsLength++;
            }
          }
          if (argsLength < spec.numArgs) {
            if (this.isPathOp && ++this.numInvalidPathOps > 10) throw new Stop('Invalid path operator arguments');
            if (args !== null) args.length = 0;
            continue;
          }
        }
        return obj.cmd;
      }
      if (obj === EOF) return undefined;
      if (obj !== null) {
        if (args === null) args = [];
        args.push(obj);
        if (args.length > 33) throw new Stop('Too many arguments');
      }
    }
  }
}

export type GraphicsStateBalance =
  | 'balanced'
  | 'restores_below_start'
  | 'path_left_open'
  | 'path_in_text_object'
  | 'text_left_open'
  | 'unreadable';

/** Operators that start or extend the current path. */
const PATH_CONSTRUCTION = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
/** Operators that mark the current path as a clip, applied when it is painted or ended. */
const PATH_CLIP = new Set(['W', 'W*']);
/** Operators that paint or end the current path, so pdf.js begins a new one (`consumePath`). */
const PATH_END = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);
/** Operators that show text. pdf.js runs them outside a text object too. */
const TEXT_SHOW = new Set(['Tj', 'TJ', "'", '"']);

/**
 * How pdf.js runs one content stream (a page's `/Contents` joined as pdf.js
 * joins them, a Form XObject, a Type3 glyph, a soft mask's /G, a tiling
 * pattern's cell) in what it leaves to the content that runs after it, or
 * where it parts ways with other viewers inside the stream:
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
 *     32000 allows none of them inside a path either. An operator outside
 *     that map, or one pdf.js drops for want of operands, counts as nothing;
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
 *   - `'unreadable'`: pdf.js stops reading the stream before its end (it
 *     cannot tokenize something), or this port does (nesting deeper than it
 *     follows, an inline image whose filter is an indirect reference). What
 *     pdf.js runs up to that point had no such `Q`;
 *   - `'balanced'` otherwise. Unclosed `q`s are fine: pdf.js closes them at
 *     the end of the stream.
 *
 * Text is judged only at the end of the stream, where a text object left
 * open would carry a held clip into the content that runs next.
 */
export function graphicsStateBalance(bytes: Uint8Array): GraphicsStateBalance {
  let depth = 0;
  let pathOpen = false;
  // pdf.js's `parsingText`: from `BT` to `ET` only, unlike `textOpen`.
  let inTextObject = false;
  let textOpen = false;
  try {
    const preprocessor = new Preprocessor(bytes);
    for (let operator = preprocessor.read(); operator !== undefined; operator = preprocessor.read()) {
      if (pathOpen) {
        if (PATH_END.has(operator)) pathOpen = false;
        else if (!PATH_CONSTRUCTION.has(operator) && !PATH_CLIP.has(operator)) return 'path_left_open';
      } else if (PATH_CONSTRUCTION.has(operator)) {
        if (inTextObject) return 'path_in_text_object';
        pathOpen = true;
      } else if (operator === 'q') {
        depth++;
      } else if (operator === 'Q') {
        if (depth === 0) return 'restores_below_start';
        depth--;
      } else if (operator === 'BT') {
        inTextObject = true;
        textOpen = true;
      } else if (TEXT_SHOW.has(operator)) {
        textOpen = true;
      } else if (operator === 'ET') {
        inTextObject = false;
        textOpen = false;
      }
    }
  } catch (err) {
    if (err instanceof Stop || err instanceof RangeError) return 'unreadable';
    throw err;
  }
  if (pathOpen) return 'path_left_open';
  if (textOpen) return 'text_left_open';
  return 'balanced';
}
