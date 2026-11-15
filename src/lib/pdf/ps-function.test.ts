import { describe, expect, it } from 'vitest';
import { postScriptFunctionFault } from './ps-function';

const fault = (program: string, inputs = 1, outputs = 1, domain?: number[], range?: number[]) => postScriptFunctionFault(
  new TextEncoder().encode(program),
  domain ?? Array.from({ length: inputs }, () => [0, 1]).flat(),
  range ?? Array.from({ length: outputs }, () => [0, 1]).flat(),
);

describe('postScriptFunctionFault: programs both viewers provably compute alike', () => {
  it.each<[string, string, number, number]>([
    ['a constant', '{ pop 0 }', 1, 1],
    ['a spot colour to CMYK', '{dup 0 mul exch dup 0.91 mul exch dup 0.76 mul exch 0 mul }', 1, 4],
    ['an inverted tint', '{1 exch sub}', 1, 1],
    ['numbers with no leading zero, as Chrome writes them', '{ .5 mul -.25 add 5. mul }', 1, 1],
    ['`cvr`, which changes nothing', '{ 1.000000 cvr exch sub }', 1, 1],
    ['Ghostscript\'s clamp', '{dup 1.5 mul dup 1 gt {pop 1 } if exch dup 0.5 mul exch 0.2 mul }', 1, 3],
    ['a clamp from below', '{ 0.7 sub dup 0 lt { pop 0 } if 3 mul }', 1, 1],
    ['`copy`, `roll` and `index` with written counts', '{ 2 copy add 3 1 roll mul exch 0 index 3 1 roll pop pop }', 2, 1],
    ['a negative roll', '{ 3 -1 roll add add }', 3, 1],
    ['a division by a number', '{ 2 div 0.25 add }', 1, 1],
    ['a division by a value that cannot be zero', '{ 1 add 1 exch div }', 1, 1],
    ['more values left than outputs: both take the top ones', '{ dup dup }', 1, 2],
    ['tabs, carriage returns and newlines between tokens', '{\tdup\r\n0.5 mul\nexch pop}', 1, 1],
    // PostScript tint transforms Ghostscript copies into a Type 4 function.
    ['a gamma: a power of a value that cannot be negative', '{1 exch sub 2.2 exp}', 1, 1],
    ['a whole power', '{ 3 exp }', 1, 1],
    ['a root of the inverted tint', '{ 1 exch sub sqrt }', 1, 1],
    ['a root of the tint itself, which spreads a rounding at zero by its own root', '{ sqrt }', 1, 1],
    ['a power below one', '{ 0.5 exp }', 1, 1],
    ['a root of a value clamped from below', '{ 0.5 sub dup 0 lt { pop 0 } if sqrt }', 1, 1],
    ['a root of a product of values that cannot be negative', '{ mul sqrt }', 2, 1],
  ])('%s', (_name, program, inputs, outputs) => {
    expect(fault(program, inputs, outputs)).toBeUndefined();
  });
});

describe('postScriptFunctionFault: programs the viewers may compute differently', () => {
  it.each<[string, string, RegExp]>([
    ['`not`: bitwise in pdf.js, logical in PDFium', '{ pop 0 not }', /the word not/],
    ['`bitshift`', '{ pop 2 -1 bitshift }', /the word bitshift/],
    ['`round`: half away from zero in one, towards plus infinity in the other', '{ pop -0.5 round neg }', /the word round/],
    ['`truncate`, `cvi`, `floor`, `ceiling`: steps', '{ 3 mul truncate 3 div }', /the word truncate/],
    ['a root of a value that may be negative, which is no number in either and a rounding from one in each', '{ 0.5 sub sqrt }', /a root of a value that may be negative/],
    ['a root of a difference a rounding may take below zero', '{ dup 0.1 add 0.1 sub sub sqrt }', /a root of a value that may be negative/],
    ['a power of a value that may be negative', '{ 1 sub 2 exp }', /a power of a value that may be negative/],
    ['a power the program computes', '{ dup exp }', /a power that is not a positive number written/],
    ['a power the stack happens to hold as a number', '{ 2 exch exp }', /a power that is not a positive number written/],
    ['a negative power, which has no value at zero', '{ -1 exp }', /a power that is not a positive number written/],
    ['the power 0', '{ 0 exp }', /a power that is not a positive number written/],
    ['a power far past any gamma', '{ 64 exp }', /a power that is not a positive number written/],
    ['a root so deep that a rounding at zero shows', '{ 0.01 exp }', /round too differently/],
    ['`ln`, `log`, `sin`, `cos`, `atan`', '{ 1 add ln }', /the word ln/],
    ['booleans', '{ pop true }', /the word true/],
    ['a comparison left on the stack', '{ 0.5 gt }', /the word gt/],
    ['`if` on a computed condition', '{ dup 0.5 gt { pop 0 } if }', /conditional other than a clamp/],
    ['`ifelse`', '{ dup 0.5 lt { pop 0 } { pop 1 } ifelse }', /conditional other than a clamp/],
    ['a clamp to another number than it compares with', '{ dup 0.5 gt { pop 1 } if }', /conditional other than a clamp/],
    ['a procedure with no `if`, which PDFium skips and pdf.js refuses', '{ { pop 0 } }', /conditional other than a clamp/],
    ['a stack that runs dry, which throws in pdf.js alone', '{ pop pop }', /runs dry/],
    ['an unknown word, 0 to PDFium', '{ pop foo }', /the word foo/],
    ['an operator in capitals', '{ POP 0 }', /the word POP/],
    ['a number and an operator run together', '{ 1exch sub }', /the word 1exch/],
    ['an exponent', '{ 1e2 mul }', /the word 1e2/],
    ['a radix number', '{ pop 16#FF }', /the word 16#FF/],
    ['a leading plus', '{ +1 mul }', /the word \+1/],
    ['two signs', '{ pop --1 }', /the word --1/],
    ['a comment', '{ pop 0 % not\n}', /split differently/],
    ['a form feed, whitespace to PDFium only', '{ pop\f0 }', /split differently/],
    ['a NUL', '{ pop\x000 }', /split differently/],
    ['a name', '{ pop /x }', /split differently/],
    ['no braces', 'pop 0', /no braces/],
    ['text after the closing brace', '{ pop 0 } 1', /no braces/],
    ['an unclosed brace', '{ pop 0', /no braces/],
    ['a count the program computes', '{ 1 1 add index }', /count the program computes/],
    ['an index past the stack', '{ 3 index }', /index past the stack/],
    ['a copy past the stack', '{ 2 copy }', /copy past the stack/],
    ['a roll of more than the stack holds', '{ 3 1 roll }', /roll past the stack/],
    ['a division by the input, which may be zero', '{ 1 exch div }', /may be zero/],
    ['a division by a value that spans zero', '{ 0.5 sub 1 exch div }', /may be zero/],
    ['a sum a float cancels and a double keeps', '{ 100000000 add 100000000 sub }', /round too differently/],
    ['an error blown up by a large factor', '{ 0.1 add 0.1 sub 100000 mul }', /round too differently/],
    ['a value past any float', '{ pop 9999999999999999999999 }', /the word 9999999999999999,/],
    ['fewer values than outputs', '{ pop }', /fewer values left/],
  ])('%s', (_name, program, expected) => {
    expect(fault(program)).toMatch(expected);
  });

  it('refuses a stack past pdf.js\'s 100 values', () => {
    expect(fault(`{ ${'dup '.repeat(98)}}`, 1, 1)).toBeUndefined();
    expect(fault(`{ ${'dup '.repeat(99)}}`, 1, 1)).toMatch(/past 100 values/);
    expect(fault(`{ ${'dup '.repeat(49)} 50 copy }`, 1, 1)).toMatch(/copy past the stack/);
  });

  // pdf.js runs a clamp word by word: its `dup` is a copy, which throws at
  // 99 values although the clamp leaves no more than it found.
  it.each(['gt', 'ge', 'lt', 'le'])('refuses a `%s` clamp reached with the stack full, whose `dup` pdf.js throws on', (compare) => {
    const clamp = `dup 0.5 ${compare} { pop 0.5 } if`;
    expect(fault(`{ ${'dup '.repeat(97)}${clamp} }`, 1, 1)).toBeUndefined();
    expect(fault(`{ ${'dup '.repeat(98)}${clamp} }`, 1, 1)).toMatch(/past 100 values/);
    // The same, the stack filled by the function's inputs and by a `copy`.
    expect(fault(`{ ${clamp} }`, 98, 1)).toBeUndefined();
    expect(fault(`{ ${clamp} }`, 99, 1)).toMatch(/past 100 values/);
    expect(fault(`{ ${'dup '.repeat(48)}49 copy ${clamp} }`, 1, 1)).toBeUndefined();
    expect(fault(`{ ${'dup '.repeat(48)}49 copy dup ${clamp} }`, 1, 1)).toMatch(/past 100 values/);
  });

  it('refuses a /Domain or /Range that is not pairs in order', () => {
    expect(fault('{ }', 1, 1, [0])).toMatch(/\/Domain or \/Range/);
    expect(fault('{ }', 1, 1, [1, 0])).toMatch(/\/Domain or \/Range/);
    expect(fault('{ }', 1, 1, [0, 1], [])).toMatch(/\/Domain or \/Range/);
    expect(fault('{ }', 1, 1, [0, Number.NaN])).toMatch(/\/Domain or \/Range/);
  });

  it('scales the tolerance with an output\'s /Range, as a Lab alternate has', () => {
    // 100 times the input: a float and a double differ by more than a thousandth, far less than a thousandth of 0..100.
    expect(fault('{ 100 mul 0.1 add 0.1 sub 30 mul }', 1, 1, [0, 1], [0, 1])).toMatch(/round too differently/);
    expect(fault('{ 100 mul 0.1 add 0.1 sub 30 mul }', 1, 1, [0, 1], [0, 3000])).toBeUndefined();
  });
});
