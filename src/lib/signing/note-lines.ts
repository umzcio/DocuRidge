import { PDFDocument, StandardFonts, type PDFFont } from 'pdf-lib';
import { drawnLines } from '../pdf/winansi';

/**
 * A NOTE's text as its signing page shows it: the lines the seal draws for
 * it (pdf/winansi.ts `drawnLines`), every one whole. The seal's font is the
 * organisation's (Helvetica, Times or Courier); all three encode the same
 * characters, so Helvetica gives the same lines.
 */
let font: Promise<PDFFont> | null = null;

export async function noteLinesAsSealed(noteText: unknown): Promise<string[]> {
  if (typeof noteText !== 'string' || noteText === '') return [];
  font ??= PDFDocument.create().then((doc) => doc.embedFont(StandardFonts.Helvetica));
  return drawnLines(noteText, await font);
}
