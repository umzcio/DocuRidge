import { describe, expect, it } from 'vitest';
import {
  contentFacts, extGStatesSetInText, graphicsStateBalance, readContent, resourceCategoriesUsed, runsOperator, runsXObject,
} from './content-lexer';

const balance = (content: string | Uint8Array) =>
  graphicsStateBalance(typeof content === 'string' ? Buffer.from(content, 'latin1') : content);
/** The same check for a Type3 glyph procedure. */
const glyph = (content: string) => graphicsStateBalance(Buffer.from(content, 'latin1'), { glyph: true });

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

  it('refuses tokens run together, which pdf.js splits and PDFium reads as one keyword', () => {
    // `QQQ` is three restores to pdf.js, `gq` a colour and a save, `0g` a
    // number and a colour; PDFium reads each as one unknown keyword and
    // drops the operands before it.
    for (const run of ['q QQ', 'qQ', 'BT ET BTQ', 'q 0 0 m 10 10 lSQ', 'Quux', '1 gq Q', '0g', '1 g 0g 0 0 1 1 re f',
      '0 g 100 100 200 200re f', '0 g 100 100 200 200 ref', '0 0 1 1 ren', 'q1 0 0 1 0 0 cm Q', 'BT/F1 1 Tf(a)Tj ETq Q',
      '0 g 0x1 0 1 1 re f', '\x80q']) {
      expect(balance(run)).toBe('unreadable');
    }
    // A word that starts with no operator is one unknown word to both.
    expect(balance('xQ')).toBe('balanced');
    // Tokens end at whitespace or a delimiter.
    expect(balance('q[1 2]0 d/GS1 gs/P<<>>BDC%c\nEMC Q')).toBe('balanced');
    expect(balance('BT/F1 1 Tf(a)Tj[(b)1]TJ ET')).toBe('balanced');
    expect(balance('0 g\t0\r0\n1\f1\x00re f')).toBe('balanced');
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
    expect(balance('q BI /W 10 /H 1 /CS /G /BPC 8 ID QQ EI \xff\xfe Q EI Q')).toBe('balanced');
    // ASCIIHex data ends at `>`, so a later EI is the operator.
    expect(balance('q BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID 51>EI Q')).toBe('balanced');
    // But a restore after the image is still read.
    expect(balance('BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q')).toBe('restores_below_start');
    // The end search reads what follows an `EI` as pdf.js does, leniently
    // (`1-1` is a number to it, `xy` no operator), so this `EI` is data...
    expect(balance('q BI /W 11 /H 1 /CS /G /BPC 8 ID ab EI 1-1xy EI Q')).toBe('balanced');
    // ...while what follows the `EI` that ends the image is read strictly.
    expect(balance('q BI /W 1 /H 1 /CS /G /BPC 8 ID x EI 1 gq Q')).toBe('unreadable');
  });

  it('refuses an inline image dictionary pdf.js and PDFium read differently', () => {
    const image = (dict: string) => balance(`q BI ${dict} ID ${/RGB/.test(dict) ? '\x00\x00\x00' : '\x00'} EI Q`);
    for (const dict of [
      // An image mask's /Decode other than [0 1] or [1 0], and a non-boolean /IM.
      '/IM true /W 1 /H 1 /D [0.5 0]', '/IM true /W 1 /H 1 /Decode [1 0 1 0]', '/IM 1 /W 1 /H 1', '/ImageMask /true /W 1 /H 1',
      // Another image's /Decode: two values per component, 0/1 at one bit, the default for /Indexed.
      '/W 1 /H 1 /BPC 8 /CS /G /D [1 0 0]', '/W 1 /H 1 /BPC 8 /CS /RGB /D [1 0]', '/W 1 /H 1 /BPC 1 /CS /G /D [0.2 0.8]',
      '/W 1 /H 1 /BPC 8 /CS [/I /RGB 1 <000000ffffff>] /D [0 1]', '/W 1 /H 1 /BPC 8 /CS /CS0 /D [1 0]', '/W 1 /H 1 /BPC 8 /CS /G /D [(a) 1]',
      // /Mask: 2 x components integers within 0 .. 2^bpc - 1, min <= max, none on an image mask.
      '/W 1 /H 1 /BPC 8 /CS /G /Mask []', '/W 1 /H 1 /BPC 8 /CS /G /Mask [0 256]', '/W 1 /H 1 /BPC 8 /CS /G /Mask [20 10]',
      '/W 1 /H 1 /BPC 8 /CS /G /Mask [0.5 10]', '/W 1 /H 1 /BPC 8 /CS /RGB /Mask [0 10]', '/W 1 /H 1 /BPC 8 /CS /G /Mask /M0',
      '/W 1 /H 1 /CS /G /Mask [0 1]', '/IM true /W 1 /H 1 /Mask [0 0]',
      // A key abbreviated and in full, or twice.
      '/IM true /W 1 /H 1 /D [1 0] /Decode [1 0]', '/W 1 /Width 1 /H 1 /BPC 8 /CS /G', '/W 1 /W 2 /H 1 /BPC 8 /CS /G',
      // An indirect reference anywhere (pdf.js follows it, PDFium's inline
      // parser cannot read one), and any /SMask.
      '/W 5 0 R /H 1 /BPC 8 /CS /G', '/W 1 /H 1 /BPC 8 /CS /G /Mask [0 5 0 R]', '/W 1 /H 1 /BPC 8 /CS [/I /G 5 0 R]',
      '/W 1 /H 1 /BPC 8 /CS /G /F /Fl /DP << /Predictor 5 0 R >>', '/IM true /W 1 /H 1 /SMask 5 0 R',
      '/W 1 /H 1 /BPC 8 /CS /G /SMask 5 0 R', '/W 1 /H 1 /BPC 8 /CS /G /SMask /S0', '/W 1 /H 1 /BPC 8 /CS /G /SMask null',
      // No colour space on an image that is not a mask (pdf.js drops it, PDFium paints a stencil).
      '/W 1 /H 1 /BPC 1', '/W 1 /H 1 /BPC 8 /CS null', '/ImageMask false /W 1 /H 1 /BPC 1',
      // A side that is no whole number above 0, or one of 65536 or more, which the browser's pdf.js draws nothing of.
      '/W 1.5 /H 1 /BPC 8 /CS /G', '/W 1 /H 0 /BPC 8 /CS /G', '/IM true /W 65536 /H 1', '/IM true /W 1 /H 65536', '/W 1 /H 131072 /BPC 8 /CS /G',
    ]) {
      expect(image(dict)).toBe('unreadable');
    }
    for (const dict of [
      '/IM true /W 1 /H 1', '/IM true /W 1 /H 1 /D [1 0]', '/ImageMask false /W 1 /H 1 /BPC 8 /CS /G', '/W 1 /H 1 /BPC 8 /CS /G /D [1 0]',
      '/W 1 /H 1 /BPC 8 /CS /DeviceRGB /D [1 0 1 0 1 0]', '/W 1 /H 1 /BPC 8 /CS [/I /RGB 1 <000000ffffff>] /D [0 255]',
      '/W 1 /H 1 /BPC 8 /CS /G /Mask [10 20]', '/W 1 /H 1 /BPC 8 /CS /RGB /Mask [0 0 10 10 255 255]', '/W 1 /H 1 /BPC 8 /CS /CS0',
    ]) {
      expect(image(dict)).toBe('balanced');
    }
    // A side of 65535 is the last a browser's pdf.js draws.
    const sized = (dict: string, bytes: number) => balance(`q BI ${dict} ID ${'\x00'.repeat(bytes)} EI Q`);
    expect(sized('/IM true /W 65535 /H 1', 8192)).toBe('balanced');
    expect(sized('/IM true /W 1 /H 65535', 65535)).toBe('balanced');
    expect(sized('/IM true /W 65536 /H 1', 8192)).toBe('unreadable');
    expect(sized('/IM true /W 1 /H 65536', 65536)).toBe('unreadable');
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

  it('refuses numbers pdf.js reads leniently, where PDFium reads them otherwise', () => {
    // pdf.js reads on through an exponent, a minus sign in the middle, a
    // doubled sign or a newline after the sign, and stops a number at a
    // second point or a `+`, starting another; other viewers read the run
    // of characters as one number, or none.
    for (const number of ['2e2', '2E2', '1e0', '1e', '1e+2', '2-00', '1.5-', '--200', '-\n200', '+\r\n2', '2+00', '1.2.3']) {
      expect(balance(`0 g 100 100 200 ${number} re f`)).toBe('unreadable');
    }
    expect(balance('q 1e0 0 0 1e0 0 0 cm Q')).toBe('unreadable');
    // A number without a point is a 32-bit integer to PDFium, and 0 once
    // it does not fit one: past 4294967295, past 2147483647 after a `+`,
    // below -2147483648. pdf.js reads its value.
    for (const number of ['4294967296', '99999999999', '+2147483648', '+4294967295', '-2147483649', '-4294967296', '00000000004294967296']) {
      expect(balance(`0 g 100 100 200 ${number} re f`)).toBe('unreadable');
    }
    expect(balance('BT [(I will ) -42949672960 (not) 42949672960 ( pay)] TJ ET')).toBe('unreadable');
    for (const number of ['4294967295', '+2147483647', '-2147483648', '00000000004294967295', '4294967296.0', '4294967296.', '-99999999999.5']) {
      expect(balance(`0 g 100 100 200 ${number} re f`)).toBe('balanced');
    }
    // A number run into an operator that starts with `E` reads on into it.
    expect(balance('BT (a) Tj 0ET')).toBe('unreadable');
    // Plain spellings read as before.
    for (const number of ['200', '-200', '+200', '200.', '.5', '-.5', '+.5', '0.000001', '007']) {
      expect(balance(`0 g 100 100 200 ${number} re f`)).toBe('balanced');
    }
    // A number ends at a delimiter, as before.
    expect(balance('0 g 0 0 1 1 re f BT [1(a)2] TJ ET')).toBe('balanced');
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
    // A path operator short of operands, which pdf.js drops and PDFium runs with zeros, is unreadable.
    expect(balance('0 0 1 re')).toBe('unreadable');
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
    expect(balance('0.5 0 0 0.5 0 0 cm /GS1 gs q 0 g 2 w 0 0 1 1 re W n /F1 Do Q')).toBe('balanced');
    // A keyword pdf.js does not know, with no operand before it, runs nothing.
    expect(balance('0 0 1 1 re xyz f')).toBe('balanced');
    // An operator short of operands, which pdf.js drops, is unreadable instead.
    expect(balance('0 0 1 1 re 0.5 cm f')).toBe('unreadable');
  });

  it('reads an open path past operands and comments, but not past an inline image', () => {
    // An inline image is an operator like any other inside a path.
    expect(balance('0 0 1 1 re BI /W 1 /H 1 /CS /G /BPC 8 ID x EI f')).toBe('path_left_open');
    expect(balance('0 0 1 1 re n BI /W 1 /H 1 /CS /G /BPC 8 ID x EI')).toBe('balanced');
    // Operator names inside a string, an array, a dictionary or a comment
    // are no operators: they neither end the path nor trip the check. As an
    // operand of `n`, which takes none, each makes the stream unreadable.
    for (const operand of ['(f)', '(BT)', '(Q)', '[(f) (ET)]', '[/n]', '<< /a (cm) /b [(Do)] >>']) {
      expect(balance(`0 0 1 1 re ${operand} n`)).toBe('unreadable');
      expect(balance(`0 0 1 1 re ${operand}`)).toBe('path_left_open');
      expect(balance(`0 0 1 1 re n /P ${operand.startsWith('<<') ? operand : `<< /a ${operand} >>`} BDC EMC`)).toBe('balanced');
    }
    expect(balance('0 0 1 1 re % f ET Q\n n')).toBe('balanced');
    expect(balance('0 0 1 1 re % f ET Q\n')).toBe('path_left_open');
    // An escaped `)` keeps the string open past the `f` after it.
    expect(balance('0 0 1 1 re (\\) f)')).toBe('path_left_open');
    expect(balance('0 0 1 1 re n BT (\\) f) Tj ET')).toBe('balanced');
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
    // does not start one.
    expect(balance('(a) Tj BT ET 0 0 1 1 re f')).toBe('balanced');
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
    expect(balance('(x) Tj BT ET')).toBe('balanced');
    // An `ET` in a string ends nothing.
    expect(balance('BT (ET) Tj')).toBe('text_left_open');
  });

  it('flags a clip marked with no path open', () => {
    // pdf.js drops such a pending clip at the next `Q`, `Do`, `sh`, inline
    // image or Type3 glyph, PDFium keeps it for the next painted path; and
    // `W n` alone clips pdf.js to its empty canvas path.
    for (const after of ['n', 'q Q 0 0 1 1 re f', '/F1 Do', '/Sh sh', 'BI /W 1 /H 1 /CS /G /BPC 8 ID x EI', 'BT /T3 1 Tf (a) Tj ET']) {
      expect(balance(`0 g 100 500 200 200 re f W ${after}`)).toBe('clip_without_path');
      expect(balance(`W* ${after}`)).toBe('clip_without_path');
    }
    expect(balance('q W n Q')).toBe('clip_without_path');
    // A path painted or ended is no longer open.
    expect(balance('0 0 1 1 re f W n')).toBe('clip_without_path');
    expect(balance('0 0 1 1 re W n')).toBe('balanced');
    expect(balance('0 0 1 1 re W* f')).toBe('balanced');
    expect(balance('BT (W) Tj ET /W Do')).toBe('balanced');
  });

  it('flags a form run inside a text object', () => {
    // ISO 32000 allows no `Do` there. pdf.js keeps text shown in a clipping
    // mode for the next `ET` it runs, which may be the form's.
    expect(balance('BT /F 1 Tf 7 Tr 0 0 Td (.) Tj /F1 Do ET')).toBe('xobject_in_text_object');
    expect(balance('BT /F1 Do ET')).toBe('xobject_in_text_object');
    // Text shown outside a text object is held for a clip as well.
    expect(balance('7 Tr (.) Tj /F1 Do BT ET')).toBe('xobject_in_text_object');
    expect(balance('BT 7 Tr (.) Tj ET /F1 Do')).toBe('balanced');
    expect(balance('BT (/F1 Do) Tj ET')).toBe('balanced');
  });

  it('flags an `ET` with no `BT` before it', () => {
    // pdf.js applies the clip held for text at any `ET`, so a stream that
    // ends a text object it never began ends its caller's.
    expect(balance('ET')).toBe('text_end_without_begin');
    expect(balance('ET 0 g 100 100 200 200 re f')).toBe('text_end_without_begin');
    expect(balance('BT ET ET')).toBe('text_end_without_begin');
    expect(balance('(a) Tj ET')).toBe('text_end_without_begin');
    expect(balance('BT ET BT ET')).toBe('balanced');
  });

  it('flags `d0` and `d1` anywhere but as the first operator of a Type3 glyph', () => {
    // pdf.js runs `d1` as a clip to the box it declares in any content
    // stream, where other viewers read it as glyph metrics only.
    for (const metrics of ['0 0 0 0 0 0 d1', '1000 0 0 0 1 1 d1', '0 0 d0']) {
      expect(balance(metrics)).toBe('glyph_metrics_misplaced');
      expect(balance(`q ${metrics} 0 g 100 100 200 200 re f Q`)).toBe('glyph_metrics_misplaced');
      expect(balance(`0 g 100 500 200 200 re f ${metrics}`)).toBe('glyph_metrics_misplaced');
    }
    expect(glyph('1000 0 d0 0 0 1000 1000 re f')).toBe('balanced');
    expect(glyph('1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f')).toBe('balanced');
    // pdf.js strips colour operators from a glyph only when `d1` is its first operator.
    expect(glyph('q 1000 0 0 0 1000 1000 d1 1 g 0 0 1000 1000 re f Q')).toBe('glyph_metrics_misplaced');
    expect(glyph('0 g 1000 0 d0')).toBe('glyph_metrics_misplaced');
    expect(glyph('1000 0 d0 0 0 1 1 0 0 d1 0 0 1000 1000 re f')).toBe('glyph_metrics_misplaced');
    expect(glyph('1000 0 0 0 1000 1000 d1 1000 0 0 0 1 1 d1')).toBe('glyph_metrics_misplaced');
    // An operator short of operands, which pdf.js drops (so `d0` would still be first), is unreadable.
    expect(glyph('0 cm 1000 0 d0')).toBe('unreadable');
    // Inside a path, `d1` is refused as any other operator is.
    expect(balance('0 0 1 1 re 1 0 0 0 1 1 d1 f')).toBe('path_left_open');
  });

  it('flags `BT` or `ET` in a Type3 glyph', () => {
    // pdf.js runs a glyph inside the caller's text object: its `ET` would
    // apply the clip held for the caller's text.
    expect(glyph('1000 0 d0 BT ET 0 g 100 100 200 200 re f')).toBe('text_object_in_glyph');
    expect(glyph('1000 0 d0 ET')).toBe('text_object_in_glyph');
    expect(glyph('1000 0 d0 BT')).toBe('text_object_in_glyph');
    expect(balance('BT ET')).toBe('balanced');
  });

  it('flags `BT` or `ET` in a form a Type3 glyph runs', () => {
    // pdf.js runs the form inside the caller's text object too.
    const runByGlyph = (content: string) => graphicsStateBalance(Buffer.from(content, 'latin1'), { runByGlyph: true });
    expect(runByGlyph('BT ET')).toBe('text_object_in_glyph');
    expect(runByGlyph('0 g 0 0 1 1 re f ET')).toBe('text_object_in_glyph');
    expect(runByGlyph('0 g 0 0 1 1 re f /Fn Do')).toBe('balanced');
    // It is no glyph: `d0` and `d1` are refused there as in any form.
    expect(runByGlyph('1000 0 d0')).toBe('glyph_metrics_misplaced');
  });

  describe('a glyph whose first operator is `d1` draws only inside the box it declares', () => {
    // pdf.js clips the glyph to that box; PDFium does not, and MuPDF only
    // to a /FontBBox that holds it.
    it('accepts marks inside the box, after the glyph\'s own `cm`', () => {
      expect(glyph('100 0 0 0 100 100 d1 0 0 100 100 re f')).toBe('balanced');
      expect(glyph('100 0 -10 -10 90 90 d1 0 0 m 50 80 l 80 0 l h f* 0 0 1 1 re n')).toBe('balanced');
      expect(glyph('100 0 0 0 100 100 d1 0.1 0 0 0.1 0 0 cm 0 0 1000 1000 re f')).toBe('balanced');
      // The box's corners in either order, and a quarter turn about (50 50).
      expect(glyph('100 0 100 100 0 0 d1 0 1 -1 0 100 0 cm 0 0 100 100 re f')).toBe('balanced');
      // Colour operators pdf.js strips here, and a clip, mark nothing.
      expect(glyph('100 0 0 0 100 100 d1 1 g 0 0 1 rg 50 50 10 10 re W n')).toBe('balanced');
      // A glyph that marks nothing.
      expect(glyph('100 0 0 0 0 0 d1')).toBe('balanced');
    });

    it('flags a path that reaches outside the box', () => {
      expect(glyph('1000 0 0 0 1 1 d1 0 0 1000 1000 re f')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 0 0 m 101 50 l 0 100 l f')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 0 1 -1 0 150 0 cm 0 0 100 100 re f')).toBe('glyph_marks_outside_box');
      // A `cm` inside a save no longer applies after its restore.
      expect(glyph('100 0 0 0 100 100 d1 q 0.1 0 0 0.1 0 0 cm Q 0 0 1000 1000 re f')).toBe('glyph_marks_outside_box');
      // A curve is bounded by its control points, which may lie past the curve itself.
      expect(glyph('100 0 0 0 100 100 d1 0 0 m 0 120 100 120 100 0 c f')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 0 0 m 0 90 100 90 100 0 c f')).toBe('balanced');
    });

    it('pads a stroke by half its width times the miter limit, and needs both set by the glyph', () => {
      // The caller's line width and miter limit carry into the glyph.
      expect(glyph('100 0 0 0 100 100 d1 10 10 80 80 re S')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 2 w 10 10 80 80 re S')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 2 w 2 M 10 10 80 80 re S')).toBe('balanced');
      expect(glyph('100 0 0 0 100 100 d1 2 w 2 M 10 10 80 80 re b')).toBe('balanced');
      expect(glyph('100 0 0 0 100 100 d1 4 w 10 M 10 10 80 80 re s')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 30 w 1 M 10 10 80 80 re B')).toBe('glyph_marks_outside_box');
      // Square caps reach half the width times the square root of two.
      expect(glyph('100 0 0 0 100 100 d1 15 w 1 M 10 10 80 80 re S')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 15 w 1 M 11 11 78 78 re S')).toBe('balanced');
      // The pad scales with the matrix, and a restore brings back the width saved.
      expect(glyph('100 0 0 0 100 100 d1 2 w 2 M 0.5 0 0 0.5 0 0 cm 10 10 80 80 re S')).toBe('balanced');
      expect(glyph('100 0 0 0 100 100 d1 q 2 w 2 M Q 10 10 80 80 re S')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 2 w 2 M q 40 w Q 10 10 80 80 re S')).toBe('balanced');
      // A canvas ignores these and keeps the caller's.
      expect(glyph('100 0 0 0 100 100 d1 -2 w 2 M 10 10 80 80 re S')).toBe('glyph_marks_outside_box');
      expect(glyph('100 0 0 0 100 100 d1 2 w 0.5 M 10 10 80 80 re S')).toBe('glyph_marks_outside_box');
      // A zero width is the thinnest line a device draws.
      expect(glyph('100 0 0 0 100 100 d1 0 w 1 M 0 0 100 100 re S')).toBe('balanced');
    });

    it('bounds an inline image by its unit square', () => {
      const image = 'BI /IM true /W 1 /H 1 /BPC 1 ID \x00 EI';
      expect(glyph(`800 0 0 0 800 800 d1 q 800 0 0 800 0 0 cm ${image} Q`)).toBe('balanced');
      expect(glyph(`800 0 0 0 800 800 d1 q 800 0 0 -800 0 800 cm ${image} Q`)).toBe('balanced');
      expect(glyph(`800 0 0 0 800 800 d1 q 900 0 0 900 0 0 cm ${image} Q`)).toBe('glyph_marks_outside_box');
      expect(glyph(`800 0 0 0 800 800 d1 ${image}`)).toBe('balanced');
      expect(glyph(`800 0 0 0 800 800 d1 q 1 0 0 1 -1 0 cm ${image} Q`)).toBe('glyph_marks_outside_box');
    });

    it('flags marks it cannot bound: text, forms, images, shadings and an ExtGState', () => {
      for (const mark of ['/Im Do', '/Sh sh', '/GS1 gs', '(a) Tj', '[(a)] TJ', "(a) '", '1 2 (a) "']) {
        expect(glyph(`1000 0 0 0 1000 1000 d1 ${mark}`)).toBe('glyph_marks_outside_box');
      }
      // pdf.js does not clip a `d0` glyph, so it is not bounded.
      expect(glyph('1000 0 d0 /Im Do 0 0 5000 5000 re f')).toBe('balanced');
    });

    it('flags any mark in a box of no area, which pdf.js does not clip to', () => {
      expect(glyph('1000 0 0 0 0 0 d1 0 0 1000 1000 re f')).toBe('glyph_marks_outside_box');
      expect(glyph('1000 0 0 0 1000 0 d1 0 0 1000 0 re f')).toBe('glyph_marks_outside_box');
      expect(glyph('1000 0 0 0 0 0 d1 0 0 1000 1000 re n')).toBe('balanced');
    });

    it('flags operands that are not finite numbers', () => {
      expect(glyph(`1000 0 0 0 1000 1000 d1 1${'0'.repeat(400)}.0 0 0 1 0 0 cm`)).toBe('glyph_marks_outside_box');
      // Without a point such a number is past what PDFium reads, in any stream.
      expect(glyph(`1000 0 0 0 1000 1000 d1 1${'0'.repeat(400)} 0 0 1 0 0 cm`)).toBe('unreadable');
      // One that is no number at all is unreadable in any stream.
      expect(glyph('1000 0 0 0 /a 1000 d1')).toBe('unreadable');
      expect(glyph('1000 0 0 0 1000 1000 d1 /a 0 m 1 1 l f')).toBe('unreadable');
      expect(glyph('1000 0 0 0 1000 1000 d1 (a) w')).toBe('unreadable');
    });

    it('accepts glyphs as matplotlib and Ghostscript write them', () => {
      // matplotlib's DejaVu Sans `x` and `d`, and a Ghostscript bitmap glyph.
      expect(glyph(
        '592 0 -25 0 600 547 d1\n600 547 m\n349 279 l\n503 0 l\n400 0 l\n284 217 l\n83 0 l\n-25 0 l\n243 288 l\n'
        + '100 547 l\n203 547 l\n308 349 l\n491 547 l\n600 547 l\nh\nf',
      )).toBe('balanced');
      expect(glyph(
        '635 0 55 -13 544 760 d1\n454 464 m\n454 760 l\n544 760 l\n544 0 l\n454 0 l\n454 82 l\n'
        + '435 49 411 25 382 10 c\n353 -5 319 -13 279 -13 c\n213 -13 159 13 117 65 c\n75 117 55 187 55 273 c\n'
        + '55 359 75 428 117 481 c\n159 533 213 560 279 560 c\n319 560 353 552 382 536 c\n411 520 435 496 454 464 c\nh\nf',
      )).toBe('balanced');
      expect(glyph(
        '1000 0 0 0 800 800 d1\n0.01 0 0 0.01 0 0 cm\nq 80000 0 0 -80000 0 80000 cm\n'
        + 'BI\n/IM true\n/W 8\n/H 8\n/BPC 1\n/D[1\n0]\nID B$\x18\x18$B\x00\x81\nEI Q\n',
      )).toBe('balanced');
    });
  });
});

describe('operands pdf.js and PDFium pair with operators differently are unreadable', () => {
  it('refuses a keyword pdf.js does not know with operands before it, which pdf.js alone keeps', () => {
    // `1 zz g` is `1 g` to pdf.js; PDFium drops the 1 with `zz` and runs `g` as `0 g`.
    for (const content of ['0 g 1 zz g 0 0 1 1 re f', '1 0 0 1 zz 0 0 cm', 'BT /F1 150 zz Tf ET', 'BX 1 zz g EX', '(a) zz', '0 g 1 BM g']) {
      expect(balance(content)).toBe('unreadable');
    }
  });

  it('reads on past a keyword pdf.js does not know that has no operand before it, as both skip it', () => {
    for (const content of ['0 g xyz 0 0 1 1 re f', 'xyz', 'BX xyz EX', '0 g BM 1 g', 'q zz Q zz']) {
      expect(balance(content)).toBe('balanced');
    }
  });

  it('refuses an operator with fewer operands than it takes, which pdf.js skips and PDFium runs with zeros', () => {
    for (const content of ['1 g g 0 0 1 1 re f', 'g', 'q 1 0 0 1 cm Q', 'BT /F1 Tf ET', 'BT Tj ET', '0 0 1 re f', '1 l S', 'gs', 'Do']) {
      expect(balance(content)).toBe('unreadable');
    }
  });

  it('refuses an operator with more operands than it takes, whose surplus pdf.js keeps for a later one', () => {
    // `1 0 g ... g`: pdf.js runs the second `g` with the 1 left over, and gives no warning.
    for (const content of ['1 0 g 0 0 1 1 re f g', '1 0 g', '1 q Q', '0 0 1 1 re 5 f', 'BT 1 /F1 12 Tf ET', '/a /b gs', '0 0 0 0 1 1 re n']) {
      expect(balance(content)).toBe('unreadable');
    }
  });

  it('refuses an operand of another kind than its operator takes', () => {
    for (const content of [
      // pdf.js coerces a string or a boolean to a number; PDFium reads 0.
      '(1) g', 'true g', '[1] g', '/x g', '0 0 (1) 1 re f', 'BT /F1 (12) Tf ET', 'BT (0) 0 (a) " ET', '[3] (0) d',
      // PDFium takes a string for a name, pdf.js does not.
      '(GS0) gs', '(Fx) Do', '(Sh0) sh', '(DeviceRGB) cs', 'BT (F1) 12 Tf ET', '(P) BMC EMC', '(Perceptual) ri',
      // PDFium takes a name for a string, pdf.js does not; pdf.js walks a string given for an array.
      'BT /H Tj ET', 'BT 72 Tj ET', 'BT (H) TJ ET', 'BT 0 TJ ET', "BT /H ' ET", '3 0 d', '/P 5 BDC EMC',
      // An indirect reference is one operand to pdf.js and two numbers and an unknown keyword to PDFium.
      '1 0 R g',
    ]) {
      expect(balance(content)).toBe('unreadable');
    }
  });

  it('refuses a TJ array holding an array, where PDFium ends the outer one and drops the operator', () => {
    // pdf.js skips what is neither string nor number and shows the rest;
    // PDFium takes no array inside an array in content, so `TJ` gets
    // operands it does not run with and nothing of the line is shown.
    for (const content of [
      'BT /F1 12 Tf [(H) [-5000] (I)] TJ ET', 'BT /F1 12 Tf [(HI) []] TJ ET', 'BT /F1 12 Tf [[] (HI)] TJ ET',
      'BT /F1 12 Tf [(H) [[1]] (I)] TJ ET', 'BT /F1 12 Tf [[(HI)]] TJ ET',
      // What no producer writes among the strings and numbers is refused with it.
      'BT /F1 12 Tf [(H) /x (I)] TJ ET', 'BT /F1 12 Tf [(H) true (I)] TJ ET', 'BT /F1 12 Tf [(H) << /a 1 >> (I)] TJ ET',
      'BT /F1 12 Tf [(H) null (I)] TJ ET', 'BT /F1 12 Tf [(H) 1 0 R (I)] TJ ET',
    ]) {
      expect(balance(content)).toBe('unreadable');
    }
    expect(balance('BT /F1 12 Tf [(H) -100 (I) 20.5 <49>] TJ [] TJ ET')).toBe('balanced');
  });

  it('refuses a dash array holding anything but numbers of 0 or more', () => {
    // A canvas ignores a dash list with an entry that is no number, or a
    // negative one, and keeps the dash it had (pdf.js strokes a solid line);
    // PDFium reads such an entry as 0 and a length of 0 as a tenth of a
    // unit, and takes no array inside an array.
    for (const content of [
      '[/x 5000] 0 d', '[(a) 5000] 0 d', '[[0] 5000] 0 d', '[5000 true] 0 d', '[<< /a 1 >> 5000] 0 d', '[3 null] 0 d',
      '[3 1 0 R] 0 d', '[-3 2] 0 d', '[3 -2] 0 d', '[[]] 0 d',
    ]) {
      expect(balance(content)).toBe('unreadable');
    }
    expect(balance('[3 2] 0 d [] 0 d [0.5] 1 d [0 4] 0 d [2 1 4] 3 d')).toBe('balanced');
  });

  it('refuses a line cap, a line join, a miter limit or a text rendering mode the canvas does not take', () => {
    // pdf.js sets `ctx.lineCap = LINE_CAP_STYLES[v]`, undefined for anything
    // but 0, 1 and 2, so the canvas keeps the cap it had; PDFium takes the
    // integer part and draws a cap past 2 as butt. `1.7 J` is a butt cap to
    // the signer and a round one in Chrome, `1 J 5 J` the other way round.
    // A join goes the same way, and a miter limit of 0 or less, which the
    // canvas ignores and PDFium takes.
    for (const content of ['1.7 J', '1 J 5 J', '1 J -1 J', '3 J', '0.5 J', '1.7 j', '1 j 5 j', '2 j -1 j', '2.5 j', '10 M 0 M', '-1 M']) {
      expect(balance(content)).toBe('unreadable');
    }
    // pdf.js fills and strokes by `mode & 3` and clips by `mode & 4`;
    // PDFium ignores a mode outside 0 to 7 and keeps the one it had.
    // `3 Tr 8 Tr` shows the text to the signer alone, `11 Tr` in Chrome alone.
    for (const content of ['BT 3 Tr 8 Tr ET', 'BT 11 Tr ET', 'BT 0 Tr 15 Tr ET', 'BT 9 Tr ET', 'BT -1 Tr ET', 'BT 0.5 Tr ET', 'BT 2.5 Tr ET', '8 Tr']) {
      expect(balance(content)).toBe('unreadable');
    }
    expect(balance('0 J 1 J 2 J 1.0 J 0 j 1 j 2 j 2.0 j 1 M 10 M 0.5 M 3.86 M')).toBe('balanced');
    expect(balance('BT 0 Tr 1 Tr 2 Tr 3 Tr 3.0 Tr ET')).toBe('balanced');
  });

  it('refuses a null among the operands, which pdf.js drops and PDFium counts', () => {
    // `1 null g` is `1 g` to pdf.js and `g` of a null, 0, to PDFium.
    expect(balance('0 g 1 null g')).toBe('unreadable');
    expect(balance('null')).toBe('unreadable');
    // Inside an array or a dictionary it is a value like any other.
    expect(balance('/P << /a null /b [null] >> BDC EMC')).toBe('balanced');
  });

  it('accepts every operator with the operands it takes', () => {
    expect(balance(
      'q 1 0 0 1 0 0 cm 2 w 1 J 1 j 4 M [3 2] 0 d [] 0 d /Perceptual ri 1 i /GS0 gs '
      + '0 0 m 1 1 l 1 1 2 2 3 3 c 1 1 2 2 v 1 1 2 2 y h S 0 0 1 1 re W* n '
      + 'BT 1 Tc 1 Tw 100 Tz 12 TL /F1 12 Tf 0 Tr 1 Ts 1 1 Td 1 1 TD 1 0 0 1 0 0 Tm T* (a) Tj <62> Tj [(a) -20 <62>] TJ (a) \' 1 1 (a) " ET '
      + '/DeviceRGB CS /DeviceRGB cs 0.5 G 0.5 g 1 0 0 RG 1 0 0 rg 0 0 0 1 K 0 0 0 1 k /Sh0 sh /Fx Do '
      + '/Tag MP /Tag /Props DP /Tag << /MCID 0 >> DP /Tag BMC EMC /Tag /Props BDC EMC /Tag << /MCID 0 >> BDC EMC BX EX '
      + 'q 8 0 0 8 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q Q',
    )).toBe('balanced');
    expect(glyph('1000 0 d0 0 0 1 1 re f')).toBe('balanced');
  });

  it('takes a whole number for `cs` and `CS`, which the colour rules then hold to /DeviceGray', () => {
    // LaTeX's colorspace package writes `0 cs 0 CS 1 sc 1 SC` (page-content.ts follows the space it is written in).
    expect(balance('0 g 0 G 0 cs 0 CS 1 sc 1 SC')).toBe('balanced');
    for (const content of ['0.5 cs', '-1 cs', '1e99 CS', '(0) cs', '[0] cs', 'true CS']) expect(balance(content)).toBe('unreadable');
  });

  it('leaves the colour operators that take a varying number of operands as they are', () => {
    expect(balance('/Cs0 cs 1 0 0 sc 1 0 0 scn /P0 scn 0.5 /P0 scn 1 0 0 SC 1 0 0 SCN sc')).toBe('balanced');
  });

  it('accepts operands left at the end of the stream, which no operator takes', () => {
    expect(balance('0 g 1 2 3')).toBe('balanced');
  });
});

describe('extGStatesSetInText', () => {
  const named = (content: string, always = false) => {
    const names = extGStatesSetInText(Buffer.from(content, 'latin1'), { always });
    return names && [...names].sort();
  };

  it('names the ExtGStates set between `BT` and `ET`, or after text shown outside a text object', () => {
    expect(named('/A gs BT /B gs (x) Tj /C gs ET /D gs')).toEqual(['B', 'C']);
    expect(named('/A gs (x) Tj /B gs BT ET /C gs')).toEqual(['B']);
    expect(named('q /A gs Q BT ET')).toEqual([]);
    expect(named('BT /A#20B gs ET')).toEqual(['A B']);
  });

  it('names every one for a stream run inside its caller\'s text object', () => {
    expect(named('0 0 d0 /A gs', true)).toEqual(['A']);
  });

  it('is undefined for a stream that cannot be read', () => {
    expect(named('BT /A gs 1 zz g ET')).toBeUndefined();
  });
});

describe('runsOperator', () => {
  const runs = (content: string, ...operators: string[]) => runsOperator(Buffer.from(content, 'latin1'), new Set(operators));

  it('tells whether pdf.js runs one of the operators, not whether its name appears', () => {
    expect(runs('q /GS0 gs Q', 'gs', 'Do')).toBe(true);
    expect(runs('q /Fx Do Q', 'gs', 'Do')).toBe(true);
    expect(runs('BT (gs Do) Tj ET % gs\n/gs /Do BDC EMC', 'gs', 'Do')).toBe(false);
  });
});

describe('resourceCategoriesUsed', () => {
  const used = (content: string) => {
    const categories = resourceCategoriesUsed(Buffer.from(content, 'latin1'));
    return categories && [...categories].sort();
  };

  it('lists the /Resources categories the operators name things in', () => {
    expect(used('/Fx Do /GS0 gs /Sh0 sh BT /F1 1 Tf ET /Cs1 cs /P1 scn /OC /MC0 BDC EMC'))
      .toEqual(['ColorSpace', 'ExtGState', 'Font', 'Pattern', 'Properties', 'Shading', 'XObject']);
    expect(used('0 g /DeviceRGB cs 1 0 0 sc 1 0 0 scn /Span << /MCID 0 >> BDC EMC BI /W 1 /H 1 /BPC 8 /CS /RGB ID xxx EI')).toEqual([]);
    expect(used('BI /W 1 /H 1 /BPC 8 /CS /Cs1 ID x EI')).toEqual(['ColorSpace']);
    expect(used('BI /W 1 /H 1 /BPC 8 /ColorSpace [/Indexed /Cs1 0 <00>] ID x EI')).toEqual(['ColorSpace']);
    expect(used('(x) Tj ET')).toEqual(['Font']);
  });

  it('is undefined for a stream that cannot be read', () => {
    expect(used('/Fx Do 1 zz g')).toBeUndefined();
  });
});

describe('contentFacts and readContent: one reading of a stream for every check', () => {
  const bytes = (content: string) => Buffer.from(content, 'latin1');
  const content = 'q /CS0 cs 0.5 scn BT /F1 9 Tf (a) Tj /GS0 gs ET /GS1 gs /X0 Do BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q';

  it('gathers what each single-purpose reading gives', () => {
    const facts = contentFacts(bytes(content))!;
    expect([...facts.statesSetInText]).toEqual(['GS0']);
    expect([...facts.statesSet]).toEqual(['GS0', 'GS1']);
    expect([...facts.categories].sort()).toEqual(['ColorSpace', 'ExtGState', 'Font', 'XObject']);
    expect(facts.operators.has('Do') && facts.operators.has('EI') && !facts.operators.has('sh')).toBe(true);
    expect(facts.inlineImages).toMatchObject([{ width: 1, height: 1, bits: 8, components: 1, length: 1 }]);
    expect(facts.colour.names).toEqual(['CS0', 'GS0', 'GS1', 'X0']);
    expect(runsXObject(bytes(content))).toBe(true);
  });

  it('tells the shadings `sh` paints through a matrix that leaves an area from those it paints through none', () => {
    const through = (text: string) => [...contentFacts(bytes(text))!.shadingsPaintedThroughArea];
    expect(through('/s0 sh')).toEqual(['s0']);
    expect(through('2 0 0 2 10 10 cm /s0 sh')).toEqual(['s0']);
    // WeasyPrint's radial gradient of no height: nothing is painted through `1 0 0 0. 0 0 cm`, whatever is concatenated after it.
    expect(through('1 0 0 0. 0 0 cm /s0 sh')).toEqual([]);
    expect(through('1 0 0 0 0 0 cm 5 0 0 5 1 1 cm /s0 sh')).toEqual([]);
    expect(through('0 0 0 0 0 0 cm /s0 sh')).toEqual([]);
    // The matrix a `Q` brings back leaves an area again.
    expect(through('q 1 0 0 0 0 0 cm /s0 sh Q /s1 sh')).toEqual(['s1']);
    expect(through('q 1 0 0 0 0 0 cm q /s0 sh Q /s1 sh Q /s2 sh')).toEqual(['s2']);
    // A matrix that only rounds to none still counts as leaving one.
    expect(through('1 3 0.1 0.3000001 0 0 cm /s0 sh')).toEqual(['s0']);
    expect([...contentFacts(bytes('1 0 0 0 0 0 cm /s0 sh'))!.shadingsPainted]).toEqual(['s0']);
  });

  it('has no facts for a stream that cannot be read to its end', () => {
    expect(contentFacts(bytes('0 g 1 zz g'))).toBeUndefined();
  });

  it('gives the same facts with the balance, and none for a stream with a fault', () => {
    const read = readContent(bytes(content));
    expect(read.balance).toBe('balanced');
    expect(read.facts).toEqual(contentFacts(bytes(content)));
    expect(readContent(bytes('Q 0 g'))).toEqual({ balance: 'restores_below_start' });
    expect(readContent(bytes('0 g 1 zz g'))).toEqual({ balance: 'unreadable' });
    // A glyph's facts are those of its operators, whatever kind of stream it is read as.
    expect(readContent(bytes('0 0 d0 /GS0 gs'), { glyph: true }).facts?.statesSet).toEqual(new Set(['GS0']));
  });
});
