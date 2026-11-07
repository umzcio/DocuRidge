import { describe, expect, it } from 'vitest';
import { graphicsStateBalance } from './content-lexer';

const balance = (content: string | Uint8Array) =>
  graphicsStateBalance(typeof content === 'string' ? Buffer.from(content, 'latin1') : content);

describe('graphicsStateBalance (pdf.js 4.10 operator reading)', () => {
  it('accepts nested and unclosed saves', () => {
    expect(balance('q 1 0 0 1 5 5 cm q 0 g 0 0 10 10 re f Q Q')).toBe('balanced');
    expect(balance('q q 0 g')).toBe('balanced');
    expect(balance('')).toBe('balanced');
  });

  it('flags a restore with no save of its own', () => {
    expect(balance('Q')).toBe('restores_below_start');
    expect(balance('q Q Q 0 0 0 0 re W n')).toBe('restores_below_start');
    expect(balance('1 0 0 1 0 0 cm Q')).toBe('restores_below_start');
  });

  it('splits run-together operators as pdf.js does', () => {
    // `QQQ` is three restores to pdf.js; `qQ` a save and a restore.
    expect(balance('q QQ')).toBe('restores_below_start');
    expect(balance('qQ')).toBe('balanced');
    expect(balance('BT ET BTQ')).toBe('restores_below_start');
    expect(balance('q 0 0 m 10 10 lSQ')).toBe('balanced');
    // A word that starts with an operator is split after it (`Q` then `uux`);
    // one that does not stays one unknown word.
    expect(balance('Quux')).toBe('restores_below_start');
    expect(balance('xQ')).toBe('balanced');
  });

  it('runs nothing inside strings, names, comments, arrays or dictionaries', () => {
    expect(balance('BT (Q\\) Q \\(Q) Tj <51> Tj ET')).toBe('balanced');
    expect(balance('/Q Do')).toBe('balanced');
    expect(balance('% Q Q\n0 g')).toBe('balanced');
    expect(balance('BT [ Q (x) Q ] TJ ET')).toBe('balanced');
    expect(balance('/P << /Q Q /R [Q] >> BDC EMC')).toBe('balanced');
    // Only the comment's own line is skipped.
    expect(balance('% note\rQ')).toBe('restores_below_start');
  });

  it('skips inline image data as pdf.js finds its end', () => {
    // The data is "Q ": pdf.js accepts the first `EI` followed by operators.
    expect(balance('q BI /W 1 /H 1 /CS /G /BPC 8 ID Q EI Q')).toBe('balanced');
    // An `EI` inside the data that is not followed by operators is data.
    expect(balance('q BI /W 1 /H 1 /CS /G /BPC 8 ID QQ EI \xff\xfe Q EI Q')).toBe('balanced');
    // ASCIIHex data ends at `>`, so a later EI is the operator.
    expect(balance('q BI /W 1 /H 1 /F /AHx ID 51>EI Q')).toBe('balanced');
    // But a restore after the image is still read.
    expect(balance('BI /W 1 /H 1 ID x EI Q')).toBe('restores_below_start');
  });

  it('reports a stream pdf.js stops reading', () => {
    expect(balance('q ) Q')).toBe('unreadable');
    expect(balance('[ 1 2')).toBe('unreadable');
    expect(balance('-x')).toBe('unreadable');
    expect(balance(`${'1 '.repeat(34)}m`)).toBe('unreadable');
    expect(balance('['.repeat(300) + ']'.repeat(300))).toBe('unreadable');
    // An unterminated string just ends at the end of the stream.
    expect(balance('q (abc')).toBe('balanced');
  });

  it('stops where pdf.js stops: a restore after the error does not run', () => {
    expect(balance('0 g ) Q')).toBe('unreadable');
  });

  it('accepts every path painted or ended before the end of the stream', () => {
    expect(balance('100 100 200 200 re n')).toBe('balanced');
    expect(balance('0 g 100 100 200 200 re f')).toBe('balanced');
    expect(balance('100 100 200 200 re W n 0 g 0 0 1 1 re f')).toBe('balanced');
    expect(balance('0 0 m 1 1 l 2 2 3 3 4 4 c 5 5 6 6 v 7 7 8 8 y h S')).toBe('balanced');
    for (const paint of ['s', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'W* n']) {
      expect(balance(`0 0 1 1 re ${paint}`)).toBe('balanced');
    }
    expect(balance('0 0 1 1 re n /F1 Do')).toBe('balanced');
    // `re` then `n`, split as pdf.js splits them.
    expect(balance('0 0 1 1 ren')).toBe('balanced');
    // A path operator pdf.js drops for want of operands builds nothing.
    expect(balance('0 0 1 re')).toBe('balanced');
  });

  it('flags a path still open at the end of the stream', () => {
    // pdf.js clears the path only in a painting operator or `n`, so it
    // carries into the caller and joins the caller's next clip.
    expect(balance('100 300 200 -200 re')).toBe('path_left_open');
    expect(balance('0 0 m 10 10 l')).toBe('path_left_open');
    // A clip is applied only by the painting operator or `n` after it.
    expect(balance('0 0 1 1 re W')).toBe('path_left_open');
    expect(balance('0 0 1 1 re W*')).toBe('path_left_open');
    // Restoring a state does not end the path.
    expect(balance('q 0 0 1 1 re Q')).toBe('path_left_open');
    expect(balance('0 0 1 1 re f 0 0 1 1 re')).toBe('path_left_open');
  });

  it('flags any operator but path construction or clipping while a path is open', () => {
    // ISO 32000 8.5.1: between building a path and painting it come only
    // more path construction and `W`/`W*`. pdf.js 4.10 consumes or moves the
    // open path at many of the rest, where other viewers do not.
    // `Do`: pdf.js clips the form to its /BBox with the open path added.
    expect(balance('100 300 200 -200 re /F1 Do')).toBe('path_left_open');
    expect(balance('0 0 1 1 re /F1 Do 0 0 1 1 re f')).toBe('path_left_open');
    // Text shown: a Type3 glyph's procedure paints the open path, in a text
    // object or outside one, after a clip marked but not yet applied too.
    expect(balance('0 0 1 1 re BT /T3 1 Tf (a) Tj ET n')).toBe('path_left_open');
    expect(balance('0 0 1 1 re BT [(a)] TJ ET n')).toBe('path_left_open');
    expect(balance("0 0 1 1 re BT (a) ' ET n")).toBe('path_left_open');
    expect(balance('0 0 1 1 re BT 1 2 (a) " ET n')).toBe('path_left_open');
    expect(balance('0 0 m 1 1 l (a) Tj n')).toBe('path_left_open');
    expect(balance('0 0 1 1 re W BT (a) Tj ET n')).toBe('path_left_open');
    // `ET`: pdf.js's endText begins a new path, dropping the open one.
    expect(balance('0 0 1 1 re BT ET f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re ET f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re W ET 0 0 9 9 re f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re BT /F1 10 Tf 1 0 0 1 5 5 Tm ET f')).toBe('path_left_open');
    // `cm`: pdf.js paints the path where it was built; other viewers
    // transform it by the new matrix.
    expect(balance('0 0 1 1 re 0.5 0 0 0.5 0 0 cm f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re W 2 0 0 2 0 0 cm n')).toBe('path_left_open');
    // `gs` (a soft mask moves drawing to a scratch canvas), and a Type3
    // glyph's `d1`, which clips to the glyph box and ends the path.
    expect(balance('0 0 1 1 re /GS1 gs f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re 1 0 0 0 1 1 d1 f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re 1 0 d0 f')).toBe('path_left_open');
    // State, colour and marked-content operators.
    expect(balance('0 0 1 1 re q Q f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re 0 g f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re 2 w S')).toBe('path_left_open');
    expect(balance('0 0 1 1 re /P BMC EMC f')).toBe('path_left_open');
    // pdf.js's evaluator drops these four, but ISO 32000 allows none of
    // them inside a path, so they are refused too.
    expect(balance('0 0 1 1 re /P MP f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re /P <<>> DP f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re BX f EX')).toBe('path_left_open');
    expect(balance('0 0 1 1 re EX f')).toBe('path_left_open');
    // The same operators before the path, or after it ends, are fine.
    expect(balance('0 0 1 1 re n BT (a) Tj ET')).toBe('balanced');
    expect(balance('0 0 1 1 re W n BT (a) Tj ET')).toBe('balanced');
    expect(balance('BT (a) Tj ET 0 0 1 1 re f')).toBe('balanced');
    expect(balance('1 0 0 0 1 1 d1 0.5 0 0 0.5 0 0 cm /GS1 gs q 0 g 2 w 0 0 1 1 re W n /F1 Do Q')).toBe('balanced');
    // Operators pdf.js does not know, or drops for want of operands, run nothing.
    expect(balance('0 0 1 1 re foo f')).toBe('balanced');
    expect(balance('0 0 1 1 re 0.5 cm f')).toBe('balanced');
  });

  it('reads an open path past operands and comments, but not past an inline image', () => {
    // An inline image is an operator like any other inside a path.
    expect(balance('0 0 1 1 re BI /W 1 /H 1 /CS /G /BPC 8 ID x EI f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re n BI /W 1 /H 1 /CS /G /BPC 8 ID x EI')).toBe('balanced');
    // Operator names inside a string, an array, a dictionary or a comment
    // are no operators: they neither end the path nor trip the check.
    for (const operand of ['(f)', '(BT)', '(Q)', '[(f) (ET)]', '[/n]', '<< /a (cm) /b [(Do)] >>', '% f ET Q\n']) {
      expect(balance(`0 0 1 1 re ${operand} n`)).toBe('balanced');
      expect(balance(`0 0 1 1 re ${operand}`)).toBe('path_left_open');
    }
    // An escaped `)` keeps the string open past the `f` after it.
    expect(balance('0 0 1 1 re (\\) f) n')).toBe('balanced');
  });

  it('flags path construction inside a text object', () => {
    // ISO 32000 allows no path inside BT ... ET. pdf.js 4.10 runs each such
    // path operator between a save and a restore of its own (buildPath with
    // parsingText), which drops a clip marked on it and its current point.
    expect(balance('BT 400 400 50 50 re W 400 400 10 10 re n ET')).toBe('path_in_text_object');
    expect(balance('BT 400 400 m W 450 400 l 450 450 l h n ET')).toBe('path_in_text_object');
    expect(balance('BT 100 100 m 300 100 l 300 300 100 300 v h f ET')).toBe('path_in_text_object');
    for (const build of ['0 0 m', '1 1 l', '1 2 3 4 5 6 c', '1 2 3 4 v', '1 2 3 4 y', 'h', '0 0 1 1 re']) {
      expect(balance(`BT ${build} n ET`)).toBe('path_in_text_object');
    }
    // A path built before `BT` or after `ET` is outside the text object.
    expect(balance('0 0 1 1 re f BT ET 0 0 1 1 re f')).toBe('balanced');
    // pdf.js tracks only `BT` ... `ET`: text shown outside a text object
    // does not start one, and an `ET` ends it.
    expect(balance('(a) Tj ET 0 0 1 1 re f')).toBe('balanced');
    expect(balance('BT ET ET 0 0 1 1 re f')).toBe('balanced');
    // Painting operators with no path build nothing.
    expect(balance('BT n f ET')).toBe('balanced');
  });

  it('flags text left open at the end of the stream', () => {
    // pdf.js adds text shown in a clipping mode to a clip it applies at the
    // next `ET` it runs, which may be the caller's.
    expect(balance('BT')).toBe('text_left_open');
    expect(balance('BT /F1 10 Tf 7 Tr 500 750 Td (x) Tj')).toBe('text_left_open');
    // pdf.js shows text outside a text object too.
    expect(balance('/F1 10 Tf 7 Tr (x) Tj')).toBe('text_left_open');
    expect(balance('BT ET [(x)] TJ')).toBe('text_left_open');
    expect(balance("BT ET (x) '")).toBe('text_left_open');
    expect(balance('BT ET 1 2 (x) "')).toBe('text_left_open');
    expect(balance('BT /F1 10 Tf 7 Tr (x) Tj ET')).toBe('balanced');
    expect(balance('BT ET BT ET')).toBe('balanced');
    expect(balance('(x) Tj ET')).toBe('balanced');
    // An `ET` in a string ends nothing.
    expect(balance('BT (ET) Tj')).toBe('text_left_open');
  });
});
