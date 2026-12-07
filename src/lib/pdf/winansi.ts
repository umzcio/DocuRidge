/**
 * Text that pdf-lib's standard fonts can draw. Helvetica, Times and Courier
 * use WinAnsi encoding, whose 218 code points are printable characters only:
 * no C0 or C1 controls, no DEL, nothing beyond Latin-1 but a few typographic
 * marks. `widthOfTextAtSize` and `drawText` throw on any other character, so
 * every string a sealed page or certificate draws goes through here first.
 *
 * Imports nothing at runtime: the PDF worker's seal job uses it.
 */
import type { PDFFont } from 'pdf-lib';

/** Characters drawn as a plain space: tab, the other line and page breaks, and the wide spaces. */
const SPACE_LIKE = /[\t\n\v\f\r\u0085\u2028\u2029\u00a0\u2007\u202f]/g;

const charsets = new WeakMap<PDFFont, Set<number>>();

function charsetOf(font: PDFFont): Set<number> {
  let set = charsets.get(font);
  if (!set) {
    set = new Set(font.getCharacterSet());
    charsets.set(font, set);
  }
  return set;
}

/**
 * `text` with every character `font` cannot encode replaced: common
 * typographic marks by their ASCII forms, whitespace and line breaks by a
 * space, anything else (controls, DEL, characters outside the font) by "?".
 * The result is single-line; split multi-line text into lines first.
 * Long-term fix: embed a TrueType unicode font.
 */
export function winAnsiSafe(text: string, font: PDFFont): string {
  const charset = charsetOf(font);
  const mapped = text
    .replace(/[\u2010-\u2015]/g, '-') // hyphens, dashes
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/[\u2713\u2714]/g, '[x]')
    .replace(SPACE_LIKE, ' ');
  let out = '';
  for (const ch of mapped) out += charset.has(ch.codePointAt(0)!) ? ch : '?';
  return out;
}

const advances = new WeakMap<PDFFont, Map<string, number>>();

/**
 * The width `drawText` gives `text` (WinAnsi-safe) at `size`: the sum of its
 * glyphs' advance widths. `font.widthOfTextAtSize` is not that: for the
 * standard fonts it also applies the AFM kerning pairs, which `drawText`
 * (a plain `Tj`) does not, so kerned text ("P,P,P,", "AVAV") measures
 * narrower than it is drawn. Layout that decides what fits on a line must
 * measure with this.
 */
export function drawnWidth(text: string, font: PDFFont, size: number): number {
  let widths = advances.get(font);
  if (!widths) {
    widths = new Map();
    advances.set(font, widths);
  }
  let units = 0;
  for (const ch of text) {
    let w = widths.get(ch);
    if (w === undefined) {
      // One glyph alone has no kerning pair: its advance width, in 1/1000 em.
      w = font.widthOfTextAtSize(ch, 1000);
      widths.set(ch, w);
    }
    units += w;
  }
  return (units * size) / 1000;
}

/**
 * Longest text `fitText` measures. An audit-page line is at most 495pt wide
 * and drawn at 7pt or more, and the narrowest Helvetica glyph (quotesingle)
 * is 191/1000 em, so no more than about 370 characters ever fit: cutting a
 * longer (WinAnsi-safe, so one unit per character) text here first gives the
 * same result. Stored names and filenames from before their caps can be
 * arbitrarily long. A sealed field value (seal-render.ts) can be drawn
 * smaller in a wider box, where more would fit: the cut then shortens what
 * is shown, and what is shown still fits.
 */
const FIT_TEXT_MAX_CHARS = 512;

/**
 * `text` (WinAnsi-safe), or the longest start of it that fits in `width`
 * followed by "...", measured as `drawText` draws it (`drawnWidth`). Every
 * glyph has a positive advance and nothing is kerned, so widths grow
 * strictly with each character and the cut point is found by bisection over
 * the prefix widths.
 */
export function fitText(text: string, width: number, font: PDFFont, size: number): string {
  const cut = text.length > FIT_TEXT_MAX_CHARS;
  const t = cut ? text.slice(0, FIT_TEXT_MAX_CHARS) : text;
  // prefix[i]: the drawn width of t.slice(0, i).
  const prefix = [0];
  for (const ch of t) prefix.push(prefix[prefix.length - 1]! + drawnWidth(ch, font, size));
  if (!cut && prefix[t.length]! <= width) return t;
  const dots = drawnWidth('...', font, size);
  // The longest prefix `lo` (0 = none) whose `${prefix}...` fits.
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (prefix[mid]! + dots <= width) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${t.slice(0, lo)}...` : '';
}

/** Split text into the lines a multi-line value holds (LF, CRLF or CR). */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/**
 * The lines the seal draws for multi-line `text` in `font`: each line made
 * WinAnsi-safe (`winAnsiSafe`) and trimmed, blank ones left out. A NOTE is
 * drawn as exactly these lines, every one whole (seal-render.ts), and its
 * signing page shows the same lines, worked out by this same function
 * (app/sign/[token]/page.tsx), so what the signer reads is what is sealed.
 * Helvetica, Times and Courier encode the same characters, so any of them
 * gives the same lines.
 */
export function drawnLines(text: string, font: PDFFont): string[] {
  return splitLines(text).map((line) => winAnsiSafe(line, font).trim()).filter(Boolean);
}
