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
    expect(balance('q 0 0 m 10 10 lQ')).toBe('balanced');
    // A word that starts with an operator is split after it (`Q` then `uux`);
    // one that does not stays one unknown word.
    expect(balance('Quux')).toBe('restores_below_start');
    expect(balance('xQ')).toBe('balanced');
  });

  it('runs nothing inside strings, names, comments, arrays or dictionaries', () => {
    expect(balance('BT (Q\\) Q \\(Q) Tj <51> Tj ET')).toBe('balanced');
    expect(balance('/Q Do')).toBe('balanced');
    expect(balance('% Q Q\n0 g')).toBe('balanced');
    expect(balance('[ Q (x) Q ] TJ')).toBe('balanced');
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
});
