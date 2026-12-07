import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { noteLinesAsSealed } from './note-lines';
import { drawnLines } from '../pdf/winansi';

describe('noteLinesAsSealed: a NOTE as its signing page shows it, which is what the seal draws', () => {
  it('gives the lines the seal draws in any of the organisation fonts, for every character up to U+2FFF', async () => {
    const doc = await PDFDocument.create();
    const fonts = await Promise.all([StandardFonts.Helvetica, StandardFonts.TimesRoman, StandardFonts.Courier].map((f) => doc.embedFont(f)));
    let text = '';
    for (let cp = 1; cp < 0x3000; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      text += String.fromCodePoint(cp);
      if (cp % 64 === 0) text += '\n';
    }
    text += '\u{1F600}…“quoted”';
    const shown = await noteLinesAsSealed(text);
    for (const font of fonts) expect(drawnLines(text, font)).toEqual(shown);
  });

  it('keeps every line, trimmed, and leaves out blank ones, as the seal does', async () => {
    expect(await noteLinesAsSealed(' One \r\n\nTwo\rThree\t')).toEqual(['One', 'Two', 'Three']);
    expect(await noteLinesAsSealed(undefined)).toEqual([]);
    expect(await noteLinesAsSealed(42)).toEqual([]);
  });
});
