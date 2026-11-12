/**
 * What an image filter (DCTDecode, CCITTFaxDecode, JPXDecode, JBIG2Decode)
 * is given, held to what pdf.js (the signer's view) and PDFium (Chrome,
 * Edge) both make of it. The pixels such a filter decodes are left to the
 * viewers' own decoders; what is checked here is where the two take a fact
 * about the picture from different places:
 *
 *   - a JPEG's size, sample size and component count, which pdf.js takes
 *     from the JPEG itself and PDFium from the image dictionary, and how
 *     its components are turned into colours, which each works out in its
 *     own way from the Adobe and JFIF markers, the component names and
 *     /ColorTransform (`dctFault`);
 *   - a fax image's parameters, which pdf.js takes as they are written
 *     (anything truthy for a boolean, a fraction for /K) and PDFium as
 *     integers, the width of its rows (/Columns), which pdf.js cuts into
 *     the image's rows as one run of bytes and PDFium row by row, and data
 *     that is not what the parameters say it is, which each decoder makes
 *     its own garbage of (`ccittFault`, which reads the data as T.4 and
 *     T.6 define it and takes nothing else);
 *   - a JPEG 2000 picture's components, size, alpha channel and colour
 *     specification, which the two set against the image dictionary each
 *     in their own way (`jpxFault`);
 *   - a JBIG2 image's segments, page and regions, of which pdf.js's own
 *     decoder reads fewer kinds than PDFium's, places them on a bitmap of
 *     the data's size, not the dictionary's, and combines them by the
 *     page's word where PDFium goes by the region's (`jbig2Fault`).
 *
 * resource-check.ts runs these on every Image XObject and
 * stream-data-check.ts on every inline image, on the bytes the filter is
 * handed (after any filter before it).
 *
 * Worker-side: no imports.
 */

/** A value of a filter's /DecodeParms: a number, a boolean, or `null` for anything else that is there (a PDF null is not there). */
export type CodecParam = number | boolean | null;

/** The image an image filter decodes for, as its dictionary describes it. */
export interface CodecImage {
  width: number;
  height: number;
  /** /ImageMask true. */
  mask: boolean;
  /** /BitsPerComponent, when it is a whole number above 0 (1 for a mask). */
  bits: number | undefined;
  /** The components of its colour space; undefined when it has none or they cannot be told. */
  components: number | undefined;
}

// ---------------------------------------------------------------- DCT

/** What a JPEG says of itself, up to its first scan. */
export interface JpegFacts {
  /** The frame's sample size in bits. */
  precision: number;
  width: number;
  height: number;
  /** Each component's identifier, in frame order. */
  ids: number[];
  /** The transform flag of its Adobe (APP14) marker, when it has one. */
  adobe?: number;
  /** Whether it has a JFIF (APP0) marker. */
  jfif: boolean;
}

/** Frame headers pdf.js decodes: baseline, extended sequential and progressive, Huffman-coded. */
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
/** Segments a JPEG may hold after its first scan has begun: Huffman and quantization tables, a restart interval, another scan, a comment. */
const JPEG_AFTER_SCAN = new Set([0xc4, 0xdb, 0xdd, 0xda, 0xfe]);

/**
 * The frame and colour markers of a JPEG, or undefined when it is not one
 * both viewers are known to read the same facts from: it starts with the
 * start-of-image marker (pdf.js and PDFium each skip bytes before it in
 * their own way); its segments follow each other with no bytes between;
 * it has one frame header, of a kind pdf.js decodes (PDFium's libjpeg also
 * decodes arithmetic coding), ahead of the first scan; at most one Adobe
 * marker, ahead of the first scan too (libjpeg settles the colours when it
 * has read the header, pdf.js takes the last marker in the file); and
 * after the first scan nothing but tables, restart markers, further scans
 * and comments up to the end-of-image marker or the end of the data.
 */
export function jpegFacts(data: Uint8Array): JpegFacts | undefined {
  const n = data.length;
  if (n < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined;
  let frame: Omit<JpegFacts, 'adobe' | 'jfif'> | undefined;
  let adobe: number | undefined;
  let jfif = false;
  let i = 2;
  // The segments ahead of the first scan.
  for (;;) {
    if (i + 4 > n || data[i] !== 0xff) return undefined;
    const marker = data[i + 1]!;
    const length = (data[i + 2]! << 8) | data[i + 3]!;
    if (length < 2 || i + 2 + length > n) return undefined;
    const body = i + 4;
    if (marker === 0xda) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (frame || !JPEG_FRAMES.has(marker) || length < 8) return undefined;
      const count = data[body + 5]!;
      if (length !== 8 + 3 * count) return undefined;
      frame = {
        precision: data[body]!,
        height: (data[body + 1]! << 8) | data[body + 2]!,
        width: (data[body + 3]! << 8) | data[body + 4]!,
        ids: Array.from({ length: count }, (_unused, k) => data[body + 6 + 3 * k]!),
      };
    } else if (marker === 0xee && length >= 14 && startsWith(data, body, 'Adobe')) {
      if (adobe !== undefined) return undefined;
      adobe = data[body + 11]!;
    } else if (marker === 0xe0 && length >= 7 && startsWith(data, body, 'JFIF\0')) {
      jfif = true;
    } else if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9) || marker === 0xdc) {
      // No marker without a segment, no end of image and no line count (DNL) belongs here.
      return undefined;
    }
    i += 2 + length;
  }
  if (!frame) return undefined;
  // From the first scan on: entropy-coded data, in which a 0xFF is followed
  // by a zero, a restart marker or another 0xFF, and the segments between.
  i += 2 + ((data[i + 2]! << 8) | data[i + 3]!);
  while (i < n) {
    if (data[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = data[i + 1];
    if (marker === undefined) break;
    if (marker === 0x00 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7)) {
      i += marker === 0xff ? 1 : 2;
    } else if (marker === 0xd9) {
      break;
    } else if (JPEG_AFTER_SCAN.has(marker)) {
      if (i + 4 > n) return undefined;
      const length = (data[i + 2]! << 8) | data[i + 3]!;
      if (length < 2 || i + 2 + length > n) return undefined;
      i += 2 + length;
    } else {
      return undefined;
    }
  }
  return { ...frame, ...(adobe !== undefined ? { adobe } : {}), jfif };
}

function startsWith(data: Uint8Array, at: number, text: string): boolean {
  for (let k = 0; k < text.length; k++) if (data[at + k] !== text.charCodeAt(k)) return false;
  return true;
}

/**
 * What is wrong with a DCTDecode image, or undefined. `colorTransform` is
 * the /ColorTransform of the filter's parameters, `data` what the filter is
 * handed.
 *
 *   - Not an image mask: pdf.js paints nothing through a JPEG stencil,
 *     PDFium paints it.
 *   - /BitsPerComponent 8, and a frame of 8-bit samples: pdf.js unpacks
 *     the decoded samples at the dictionary's size (a solid block at 1, no
 *     picture at 2 and 4), PDFium uses the JPEG's own.
 *   - /Width and /Height those of the frame: pdf.js scales the whole JPEG
 *     into the box, PDFium draws the rows the dictionary sizes and none
 *     after.
 *   - As many components as the colour space has (1, 3 or 4): pdf.js
 *     draws by the JPEG's count, PDFium by the colour space's, or not at
 *     all.
 *   - /ColorTransform absent, or the whole number 0 or 1: pdf.js takes
 *     only a whole number, PDFium the integer part of any number and a
 *     boolean as one.
 *   - With four components and no Adobe marker, no /ColorTransform 1:
 *     pdf.js then undoes a YCCK transform, PDFium, which goes by the
 *     marker alone, reads plain CMYK.
 *   - With three components named R, G and B, a JFIF marker and no Adobe
 *     marker, /ColorTransform 0: pdf.js takes such names for RGB samples,
 *     libjpeg takes the JFIF marker for YCbCr whatever the names.
 *
 * In every other case the two follow the Adobe marker, then
 * /ColorTransform, then the same defaults.
 */
export function dctFault(image: CodecImage, colorTransform: CodecParam | undefined, data: Uint8Array): string | undefined {
  if (image.mask) return 'An image mask is a JPEG, which pdf.js paints nothing through';
  if (image.bits !== 8) return 'A JPEG image\'s /BitsPerComponent is not 8';
  const jpeg = jpegFacts(data);
  if (!jpeg) return 'A JPEG image\'s markers are not ones viewers are known to read alike';
  if (jpeg.precision !== 8) return 'A JPEG image\'s samples are not 8 bits';
  if (jpeg.width !== image.width || jpeg.height !== image.height) return 'A JPEG image\'s size is not its dictionary\'s /Width and /Height';
  const count = jpeg.ids.length;
  if (![1, 3, 4].includes(count) || count !== image.components) return 'A JPEG image has other components than its colour space';
  if (colorTransform !== undefined && colorTransform !== 0 && colorTransform !== 1) return 'A JPEG image\'s /ColorTransform is not 0 or 1';
  if (jpeg.adobe !== undefined) return undefined;
  if (count === 4 && colorTransform === 1) return 'A JPEG image of four components has a /ColorTransform and no Adobe marker';
  if (count === 3 && jpeg.jfif && colorTransform !== 0 && jpeg.ids[0] === 0x52 && jpeg.ids[1] === 0x47 && jpeg.ids[2] === 0x42) {
    return 'A JPEG image names its components R, G and B under a JFIF marker';
  }
  return undefined;
}

// ---------------------------------------------------------------- CCITT

/**
 * The run-length codes of ITU-T T.4 (tables 2 and 3): `run:code` for white
 * runs, then for black. Runs of 64 and more are make-up codes, which a
 * terminating code (0 to 63) follows.
 */
const WHITE_RUNS = '0:00110101 1:000111 2:0111 3:1000 4:1011 5:1100 6:1110 7:1111 8:10011 9:10100 10:00111 11:01000 12:001000 ' +
  '13:000011 14:110100 15:110101 16:101010 17:101011 18:0100111 19:0001100 20:0001000 21:0010111 22:0000011 23:0000100 ' +
  '24:0101000 25:0101011 26:0010011 27:0100100 28:0011000 29:00000010 30:00000011 31:00011010 32:00011011 33:00010010 ' +
  '34:00010011 35:00010100 36:00010101 37:00010110 38:00010111 39:00101000 40:00101001 41:00101010 42:00101011 43:00101100 ' +
  '44:00101101 45:00000100 46:00000101 47:00001010 48:00001011 49:01010010 50:01010011 51:01010100 52:01010101 53:00100100 ' +
  '54:00100101 55:01011000 56:01011001 57:01011010 58:01011011 59:01001010 60:01001011 61:00110010 62:00110011 63:00110100 ' +
  '64:11011 128:10010 192:010111 256:0110111 320:00110110 384:00110111 448:01100100 512:01100101 576:01101000 640:01100111 ' +
  '704:011001100 768:011001101 832:011010010 896:011010011 960:011010100 1024:011010101 1088:011010110 1152:011010111 ' +
  '1216:011011000 1280:011011001 1344:011011010 1408:011011011 1472:010011000 1536:010011001 1600:010011010 1664:011000 ' +
  '1728:010011011';
const BLACK_RUNS = '0:0000110111 1:010 2:11 3:10 4:011 5:0011 6:0010 7:00011 8:000101 9:000100 10:0000100 11:0000101 12:0000111 ' +
  '13:00000100 14:00000111 15:000011000 16:0000010111 17:0000011000 18:0000001000 19:00001100111 20:00001101000 ' +
  '21:00001101100 22:00000110111 23:00000101000 24:00000010111 25:00000011000 26:000011001010 27:000011001011 ' +
  '28:000011001100 29:000011001101 30:000001101000 31:000001101001 32:000001101010 33:000001101011 34:000011010010 ' +
  '35:000011010011 36:000011010100 37:000011010101 38:000011010110 39:000011010111 40:000001101100 41:000001101101 ' +
  '42:000011011010 43:000011011011 44:000001010100 45:000001010101 46:000001010110 47:000001010111 48:000001100100 ' +
  '49:000001100101 50:000001010010 51:000001010011 52:000000100100 53:000000110111 54:000000111000 55:000000100111 ' +
  '56:000000101000 57:000001011000 58:000001011001 59:000000101011 60:000000101100 61:000001011010 62:000001100110 ' +
  '63:000001100111 64:0000001111 128:000011001000 192:000011001001 256:000001011011 320:000000110011 384:000000110100 ' +
  '448:000000110101 512:0000001101100 576:0000001101101 640:0000001001010 704:0000001001011 768:0000001001100 ' +
  '832:0000001001101 896:0000001110010 960:0000001110011 1024:0000001110100 1088:0000001110101 1152:0000001110110 ' +
  '1216:0000001110111 1280:0000001010010 1344:0000001010011 1408:0000001010100 1472:0000001010101 1536:0000001011010 ' +
  '1600:0000001011011 1664:0000001100100 1728:0000001100101';
/** The make-up codes both colours share. */
const LONG_RUNS = '1792:00000001000 1856:00000001100 1920:00000001101 1984:000000010010 2048:000000010011 2112:000000010100 ' +
  '2176:000000010101 2240:000000010110 2304:000000010111 2368:000000011100 2432:000000011101 2496:000000011110 ' +
  '2560:000000011111';
/** The two-dimensional codes of T.4 and T.6: pass, horizontal, and vertical by 0, then 1, 2 and 3 to the right and to the left. */
const MODE_PASS = 0;
const MODE_HORIZONTAL = 1;
/** Vertical modes are MODE_VERTICAL + the offset, -3 to 3. */
const MODE_VERTICAL = 5;
const MODES = `${MODE_PASS}:0001 ${MODE_HORIZONTAL}:001 ${MODE_VERTICAL}:1 ${MODE_VERTICAL + 1}:011 ${MODE_VERTICAL - 1}:010 ` +
  `${MODE_VERTICAL + 2}:000011 ${MODE_VERTICAL - 2}:000010 ${MODE_VERTICAL + 3}:0000011 ${MODE_VERTICAL - 3}:0000010`;

/** The longest code: 13 bits (a black make-up). */
const CODE_BITS = 13;

/**
 * A table from the next CODE_BITS bits to the code they begin with: its
 * length in the low 4 bits, its value above them; 0 where no code begins.
 */
function codeTable(codes: string): Int32Array {
  const table = new Int32Array(1 << CODE_BITS);
  for (const entry of codes.split(' ')) {
    const [value, code] = entry.split(':') as [string, string];
    const first = parseInt(code, 2) << (CODE_BITS - code.length);
    table.fill((Number(value) << 4) | code.length, first, first + (1 << (CODE_BITS - code.length)));
  }
  return table;
}

let tables: { white: Int32Array; black: Int32Array; modes: Int32Array } | undefined;
const codeTables = () => (tables ??= {
  white: codeTable(`${WHITE_RUNS} ${LONG_RUNS}`), black: codeTable(`${BLACK_RUNS} ${LONG_RUNS}`), modes: codeTable(MODES),
});

const WINDOW_MASK = (1 << CODE_BITS) - 1;
/** The least window that begins with a one, the vertical code of offset 0. */
const VERTICAL_0 = 1 << (CODE_BITS - 1);

/** The next CODE_BITS bits at bit `pos` of `data`, zeros past its end. */
function windowAt(data: Uint8Array, pos: number): number {
  const at = pos >> 3;
  const three = ((data[at] ?? 0) << 16) | ((data[at + 1] ?? 0) << 8) | (data[at + 2] ?? 0);
  return (three >> (24 - CODE_BITS - (pos & 7))) & WINDOW_MASK;
}

/** The widest fax row taken: well past any scanner's, and a bound on what one row's bookkeeping holds. */
const MAX_FAX_COLUMNS = 1 << 16;

/** What a row's reader hands back besides the bit it stopped at: how many changing elements it wrote. */
let rowChanges = 0;

/**
 * One two-dimensional row (T.6, or a T.4 row so tagged) from bit `start`
 * of `data`: the bit after it, or -1 when the codes are not such a row.
 * `reference` holds the `referenceCount` changing elements of the row
 * above, `current` is given this row's (`rowChanges` of them).
 *
 * This is where a scan's time goes: a halftone page of 600 dpi is some
 * six million codes, and an upload may hold eight of those. So a code is
 * read here with no call and no object: the next CODE_BITS bits straight
 * from three bytes of the data (`windowAt`'s sum, without its checks
 * while all three lie inside), then one look in the code's table.
 */
function twoDimensionalRow(
  data: Uint8Array, start: number, columns: number, reference: Int32Array, referenceCount: number, current: Int32Array,
  white: Int32Array, black: Int32Array, modes: Int32Array,
): number {
  const end = data.length * 8;
  // Before this bit a window's three bytes all lie inside the data.
  const inside = (data.length - 2) * 8;
  let pos = start;
  let count = 0;
  // 0 while the run at a0 is white, 1 while it is black: which of the reference row's changes b1 is looked for among.
  let colour = 0;
  // a0 of the standard: before the first pixel at the start of a row.
  let a0 = -1;
  let b = 0;
  // Past its last change the row above changes at the row's end, to either colour.
  reference[referenceCount] = columns;
  reference[referenceCount + 1] = columns;
  reference[referenceCount + 2] = columns;
  while (a0 < columns) {
    // b1: the first change of the reference row to the right of a0 to
    // the colour a0 does not have; b2 the change after it. A vertical
    // mode to the left can leave an earlier one to the right of a0.
    while (b > 0 && reference[b - 1]! > a0) b--;
    // Changes to one colour are every other place of the list.
    if ((b & 1) !== colour) b++;
    while (reference[b]! <= a0) b += 2;
    const b1 = reference[b]!;
    let at = pos >> 3;
    const next = pos < inside
      ? (((data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!) >> (24 - CODE_BITS - (pos & 7))) & WINDOW_MASK : windowAt(data, pos);
    if (next >= VERTICAL_0) {
      // A one is the vertical code of offset 0: a change right under the
      // one above. A halftone repeats row after row, and most of such a
      // page is runs of these, which are taken together: each next one
      // lands on the reference row's next change, of the other colour and
      // further right, with nothing to look for and nothing to refuse.
      // (Past the data a window holds zeros, so every one is a bit that is there.)
      let ones = Math.clz32(~(next << (32 - CODE_BITS)));
      for (; ones > 0; ones--) {
        const a1 = reference[b]!;
        pos++;
        a0 = a1;
        // The row's end: what follows belongs to the next row.
        if (a1 >= columns) break;
        current[count++] = a1;
        colour ^= 1;
        b++;
      }
      continue;
    }
    let entry = modes[next]!;
    let length = entry & 15;
    if (length === 0 || pos + length > end) return -1;
    pos += length;
    const mode = entry >> 4;
    if (mode !== MODE_PASS && mode !== MODE_HORIZONTAL) {
      const a1 = b1 + (mode - MODE_VERTICAL);
      if (a1 > columns || a1 <= a0) return -1;
      if (a1 < columns) current[count++] = a1;
      a0 = a1;
      colour ^= 1;
    } else if (mode === MODE_PASS) {
      if (b1 >= columns) return -1;
      a0 = reference[b + 1]!;
    } else {
      // Two runs, the first of a0's colour: make-up codes, then a terminating code, each.
      let first = 0;
      let table = colour === 0 ? white : black;
      for (;;) {
        at = pos >> 3;
        entry = table[pos < inside
          ? (((data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!) >> (24 - CODE_BITS - (pos & 7))) & WINDOW_MASK : windowAt(data, pos)]!;
        length = entry & 15;
        if (length === 0 || pos + length > end) return -1;
        pos += length;
        first += entry >> 4;
        if (entry >> 4 < 64) break;
        // No run is longer than a line both viewers size.
        if (first > MAX_FAX_COLUMNS) return -1;
      }
      let second = 0;
      table = colour === 0 ? black : white;
      for (;;) {
        at = pos >> 3;
        entry = table[pos < inside
          ? (((data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!) >> (24 - CODE_BITS - (pos & 7))) & WINDOW_MASK : windowAt(data, pos)]!;
        length = entry & 15;
        if (length === 0 || pos + length > end) return -1;
        pos += length;
        second += entry >> 4;
        if (entry >> 4 < 64) break;
        if (second > MAX_FAX_COLUMNS) return -1;
      }
      const a1 = (a0 < 0 ? 0 : a0) + first;
      const a2 = a1 + second;
      // Only a row's first run may be empty, and the second only at the row's end.
      if (a2 > columns || (first === 0 && a0 >= 0) || (second === 0 && a1 < columns)) return -1;
      if (a1 < columns) current[count++] = a1;
      if (a2 < columns) current[count++] = a2;
      a0 = a2;
    }
  }
  rowChanges = count;
  return pos;
}

/** One one-dimensional row (T.4) from bit `start` of `data`, as `twoDimensionalRow` reads one of its kind. */
function oneDimensionalRow(data: Uint8Array, start: number, columns: number, current: Int32Array, white: Int32Array, black: Int32Array): number {
  const end = data.length * 8;
  let pos = start;
  let count = 0;
  let at = 0;
  let isWhite = true;
  while (at < columns) {
    const table = isWhite ? white : black;
    let run = 0;
    for (;;) {
      const entry = table[windowAt(data, pos)]!;
      const length = entry & 15;
      if (length === 0 || pos + length > end) return -1;
      pos += length;
      run += entry >> 4;
      if (entry >> 4 < 64) break;
      if (run > MAX_FAX_COLUMNS) return -1;
    }
    // Only a row's first run, the white one, may be empty.
    if (at + run > columns || (run === 0 && at > 0)) return -1;
    at += run;
    if (at < columns) current[count++] = at;
    isWhite = !isWhite;
  }
  rowChanges = count;
  return pos;
}

/**
 * The bit after an end-of-line code at bit `pos` of `data`: eleven zeros
 * or more, then a one (fill bits before the code count among the zeros).
 * `pos` itself when what is there is anything else.
 */
function afterEndOfLine(data: Uint8Array, pos: number): number {
  const end = data.length * 8;
  let p = pos;
  while (p < end && ((data[p >> 3]! >> (7 - (p & 7))) & 1) === 0) p++;
  return p >= end || p - pos < 11 ? pos : p + 1;
}

/**
 * Whether `data` is `rows` rows of `columns` pixels in the coding /K
 * names (below 0 two-dimensional, T.6; 0 one-dimensional, T.4; above 0
 * mixed, T.4, where every row follows an end-of-line code and a bit that
 * says which coding it is in): each row made of codes of the tables only,
 * its runs adding up to the row's width exactly, every changing element
 * to the right of the one before it. An end-of-line code may stand before
 * any row of the T.4 codings, as both viewers allow, and never inside
 * T.6 data, where it is the end. With `byteAlign` every row starts on a
 * byte, the bits before it zeros. What follows the last row is not read.
 * No pixel is stored: only each row's changing elements, for the next.
 */
export function faxDataReadsAsCoded(data: Uint8Array, k: number, columns: number, rows: number, byteAlign: boolean): boolean {
  if (columns > MAX_FAX_COLUMNS) return false;
  const { white, black, modes } = codeTables();
  const end = data.length * 8;
  // The changing elements of the reference row and of the one being read:
  // the pixels at which the colour changes, to black at even places of the
  // list and back to white at odd ones, each to the right of the one
  // before. A row that starts black has its first at 0. Three places past
  // a full row's are for the reader's own marks.
  let reference = new Int32Array(columns + 3);
  let current = new Int32Array(columns + 3);
  let referenceCount = 0;
  let pos = 0;
  for (let row = 0; row < rows; row++) {
    let twoDimensional = k < 0;
    if (k >= 0) {
      const after = afterEndOfLine(data, pos);
      if (k > 0) {
        // The code, then the bit that says which coding the row is in.
        if (after === pos || after >= end) return false;
        twoDimensional = ((data[after >> 3]! >> (7 - (after & 7))) & 1) === 0;
        pos = after + 1;
      } else {
        pos = after;
      }
    }
    pos = twoDimensional
      ? twoDimensionalRow(data, pos, columns, reference, referenceCount, current, white, black, modes)
      : oneDimensionalRow(data, pos, columns, current, white, black);
    if (pos < 0) return false;
    [reference, current] = [current, reference];
    referenceCount = rowChanges;
    // The next row starts on a byte, past bits that are zeros.
    if (byteAlign) {
      for (; pos & 7; pos++) if (pos >= end || ((data[pos >> 3]! >> (7 - (pos & 7))) & 1) !== 0) return false;
    }
  }
  return true;
}

/**
 * What is wrong with a CCITTFaxDecode image, or undefined. `params` are
 * the filter's parameters, `data` what it is handed.
 *
 *   - One bit a sample, of one component (or an image mask): pdf.js
 *     unpacks the decoded bits by the dictionary, PDFium knows them for
 *     one bit of one component.
 *   - /K a whole number: pdf.js takes a fraction as it is (-0.5 is below
 *     0, so two-dimensional), PDFium its integer part (0: one-dimensional).
 *   - /BlackIs1, /EncodedByteAlign, /EndOfLine and /EndOfBlock booleans:
 *     pdf.js takes anything truthy for true (0.5, a name, an array),
 *     PDFium the integer part of a number and no other kind, so one
 *     inverts the picture, or reads it byte-aligned, and the other does
 *     not.
 *   - /Columns the image's /Width (1728 when absent, the default):
 *     pdf.js reads the decoder's rows as one run of bytes and cuts it
 *     into rows of the image's width, PDFium takes the first /Width bits
 *     of each decoded row.
 *   - /Rows absent, 0 or the image's /Height.
 *   - Data that is what the parameters say (`faxDataReadsAsCoded`), for
 *     every row of the image: two-dimensional data read as
 *     one-dimensional, or a code neither table holds, is one pattern of
 *     noise in pdf.js and another in PDFium.
 */
export function ccittFault(image: CodecImage, params: ReadonlyMap<string, CodecParam>, data: Uint8Array): string | undefined {
  if (image.bits !== 1 || image.components !== 1) return 'A fax-coded image is not one bit of one component';
  const k = params.get('K') ?? 0;
  if (typeof k !== 'number' || !Number.isInteger(k)) return 'A fax-coded image\'s /K is not a whole number';
  for (const key of ['BlackIs1', 'EncodedByteAlign', 'EndOfLine', 'EndOfBlock']) {
    if (params.has(key) && typeof params.get(key) !== 'boolean') return `A fax-coded image's /${key} is not a boolean`;
  }
  if ((params.get('Columns') ?? 1728) !== image.width) return 'A fax-coded image\'s /Columns is not its /Width';
  const rows = params.get('Rows') ?? 0;
  if (rows !== 0 && rows !== image.height) return 'A fax-coded image\'s /Rows is not its /Height';
  if (!faxDataReadsAsCoded(data, k, image.width, image.height, params.get('EncodedByteAlign') === true)) {
    return 'A fax-coded image\'s data is not what its parameters say for every row';
  }
  return undefined;
}

// ---------------------------------------------------------------- JBIG2

/** One segment of JBIG2 data: its number, its type, the segments it refers to, and where its data lies. */
interface Jbig2Segment {
  number: number;
  type: number;
  referred: number[];
  start: number;
  end: number;
}

/** The segment types both viewers read. */
const JBIG2_SYMBOLS = 0;
const JBIG2_TEXT = new Set([6, 7]);
const JBIG2_PATTERNS = 16;
const JBIG2_HALFTONE = new Set([22, 23]);
const JBIG2_GENERIC = new Set([38, 39]);
const JBIG2_PAGE = 48;
const JBIG2_END_OF_PAGE = 49;
const JBIG2_END_OF_STRIPE = 50;
const JBIG2_END_OF_FILE = 51;
const JBIG2_TABLES = 53;
const JBIG2_EXTENSION = 62;
/** What a /JBIG2Globals stream may hold: what regions draw from, and nothing that draws. */
const JBIG2_SHARED = new Set([JBIG2_SYMBOLS, JBIG2_PATTERNS, JBIG2_TABLES, JBIG2_EXTENSION]);
/** The width, height, place and operator every region segment begins with. */
const JBIG2_REGION_HEADER = 17;

/**
 * The segments of `data`, JBIG2 as a PDF holds it (no file header, each
 * segment's data after its own header), or undefined when the two viewers
 * would not find the same ones: a header or a segment's data that runs
 * past the end, bytes after the last segment (pdf.js reads on for a
 * header in whatever is there, PDFium needs eleven bytes for one), data
 * of unknown length (each looks for its end in its own way), or a
 * referred-to byte the two take differently: pdf.js reads the long form
 * of the list of segments referred to when the byte is 7, PDFium when its
 * count is 7, and pdf.js throws on 5 and 6.
 */
function jbig2Segments(data: Uint8Array): Jbig2Segment[] | undefined {
  const n = data.length;
  const u32 = (at: number) => ((data[at]! << 24) | (data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!) >>> 0;
  const segments: Jbig2Segment[] = [];
  let at = 0;
  while (at < n) {
    // The least a header takes: its number, its flags, the referred-to byte, its page and its data's length.
    if (at + 11 > n) return undefined;
    const number = u32(at);
    const flags = data[at + 4]!;
    const referredTo = data[at + 5]!;
    const count = referredTo >> 5;
    if (count > 4 || (referredTo >= 5 && referredTo <= 7)) return undefined;
    const numberSize = number <= 256 ? 1 : number <= 65536 ? 2 : 4;
    const pageSize = flags & 0x40 ? 4 : 1;
    let p = at + 6;
    if (p + count * numberSize + pageSize + 4 > n) return undefined;
    const referred: number[] = [];
    for (let k = 0; k < count; k++, p += numberSize) {
      referred.push(numberSize === 1 ? data[p]! : numberSize === 2 ? (data[p]! << 8) | data[p + 1]! : u32(p));
    }
    p += pageSize;
    const length = u32(p);
    p += 4;
    if (length === 0xffffffff || p + length > n) return undefined;
    segments.push({ number, type: flags & 0x3f, referred, start: p, end: p + length });
    at = p + length;
  }
  return segments;
}

/**
 * What is wrong with a JBIG2Decode image, or undefined. `data` is what
 * the filter is handed; `globals` the decoded /JBIG2Globals stream of its
 * parameters, undefined when they name none, `null` when they name
 * something that is no stream or cannot be decoded.
 *
 * pdf.js decodes JBIG2 with a decoder of its own, in JavaScript, which
 * throws on what it does not implement, and the image is then dropped;
 * PDFium's decoder implements more, and draws into a bitmap of the
 * dictionary's size whatever the data says of its own. So:
 *
 *   - One bit a sample, of one component (or an image mask): pdf.js
 *     unpacks the decoded bits by the dictionary.
 *   - Segments both find alike (`jbig2Segments`), each of a type both
 *     read: symbol and pattern dictionaries, tables, immediate text,
 *     halftone and generic regions, page information, the end of a
 *     stripe, of the page and of the file, and extensions. pdf.js throws
 *     on the rest (intermediate and refinement regions, profiles, a
 *     reserved type). Each dictionary and table under a number of its
 *     own.
 *   - One page information segment, in the image's own data, ahead of
 *     every region, of the image's /Width and /Height: pdf.js draws on a
 *     bitmap of the page's size and reads it as one of the dictionary's
 *     (a page of 216 under /Width 200 comes out in diagonal stripes),
 *     PDFium on one of the dictionary's. A page of unknown height, in
 *     stripes, pdf.js cannot draw on at all; a second page clears the
 *     first in one and not the other; a page in the /JBIG2Globals only
 *     pdf.js draws from. So the globals hold dictionaries and tables alone.
 *   - Nothing after the end of the page but the end of the file, and
 *     nothing after that: PDFium stops reading there, pdf.js reads on.
 *   - Regions that lie inside the page: pdf.js writes a region's bits
 *     past the page's right side onto the next row, PDFium clips them.
 *   - Regions drawn onto the page with OR. pdf.js draws with the page's
 *     default operator unless the page lets a region use its own, and has
 *     only OR and XOR; PDFium draws with the region's own whatever the
 *     page says, and has all five. So the region's own is OR, and the
 *     page's default too where the page does not let a region override it.
 *   - Segments referred to that are there, ahead of the one that refers
 *     to them, and of a kind it draws from: symbol dictionaries and
 *     tables for a text region or a symbol dictionary, one pattern
 *     dictionary for a halftone region, none for anything else.
 *   - In a generic region, no extended template, and each adaptive
 *     template pixel on a row above the pixel being read, or to its left
 *     on its own row; MMR-coded data that is the region's rows
 *     (`faxDataReadsAsCoded`), which each decoder otherwise makes its own
 *     noise of.
 *   - In a text region, no refinement under Huffman coding, and symbols
 *     put down with OR or XOR; in a symbol dictionary, no refinement
 *     under Huffman coding; in a halftone region, no skipping and OR:
 *     pdf.js throws on the others.
 *
 * What a region's arithmetic or Huffman data decodes to is left to the
 * viewers, as a JPEG's scans are. That leaves open data that is not what
 * its region's header says: PDFium stops decoding arithmetic data that
 * runs out before the region is full and draws nothing of the image,
 * where pdf.js reads zeros and draws what that gives.
 */
export function jbig2Fault(image: CodecImage, globals: Uint8Array | null | undefined, data: Uint8Array): string | undefined {
  if (image.bits !== 1 || image.components !== 1) return 'A JBIG2 image is not one bit of one component';
  if (globals === null) return 'A JBIG2 image\'s /JBIG2Globals is not a stream that can be decoded';
  const shared = globals ? jbig2Segments(globals) : [];
  const own = jbig2Segments(data);
  if (!shared || !own) return 'A JBIG2 image\'s segments are not ones both viewers find alike';
  if (shared.some((segment) => !JBIG2_SHARED.has(segment.type))) return 'A JBIG2 image\'s /JBIG2Globals hold more than dictionaries and tables';
  const u32 = (bytes: Uint8Array, at: number) => ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
  // The segments read so far that another may draw from (dictionaries and tables), by their numbers.
  const types = new Map<number, number>();
  let page: { width: number; height: number; regionsOverride: boolean } | undefined;
  let ended: number | undefined;
  for (const [bytes, segments] of [[globals ?? data, shared], [data, own]] as const) {
    for (const { number, type, referred, start, end } of segments) {
      // A number names one segment to draw from: of two, PDFium takes the first and pdf.js the last.
      if (JBIG2_SHARED.has(type) && types.has(number)) return 'A JBIG2 image has two dictionaries or tables of one number';
      // After the end of the page only the end of the file may come, and nothing after that.
      if (ended !== undefined && !(ended === JBIG2_END_OF_PAGE && type === JBIG2_END_OF_FILE)) return 'A JBIG2 image has segments after the end of its page';
      const refers = (...kinds: number[]) => referred.every((to) => kinds.includes(types.get(to) ?? -1));
      const region = JBIG2_GENERIC.has(type) || JBIG2_TEXT.has(type) || JBIG2_HALFTONE.has(type);
      const length = end - start;
      if (region) {
        if (!page) return 'A JBIG2 image has a region ahead of its page information';
        if (length < JBIG2_REGION_HEADER + 1) return 'A JBIG2 image has a region segment too short for its header';
        const [width, height, x, y] = [u32(bytes, start), u32(bytes, start + 4), u32(bytes, start + 8), u32(bytes, start + 12)];
        if (x + width > page.width || y + height > page.height) return 'A JBIG2 image has a region that reaches past its page';
        if ((bytes[start + 16]! & 7) !== 0) return 'A JBIG2 image has a region drawn onto the page otherwise than with OR';
        const flags = bytes[start + JBIG2_REGION_HEADER]!;
        if (JBIG2_GENERIC.has(type)) {
          if (!refers()) return 'A JBIG2 image has a generic region that refers to other segments';
          if (flags & 0xf0) return 'A JBIG2 image has a generic region with an extended template';
          const body = start + JBIG2_REGION_HEADER + 1;
          if (flags & 1) {
            if (width > 0 && height > 0 && !faxDataReadsAsCoded(bytes.subarray(body, end), -1, width, height, false)) {
              return 'A JBIG2 image has a region whose MMR data is not its rows';
            }
          } else {
            // The adaptive template pixels: four pairs of signed bytes for template 0, one for the others.
            const pixels = (flags >> 1) & 3 ? 1 : 4;
            if (body + 2 * pixels > end) return 'A JBIG2 image has a region segment too short for its header';
            for (let k = 0; k < pixels; k++) {
              const [dx, dy] = [(bytes[body + 2 * k]! << 24) >> 24, (bytes[body + 2 * k + 1]! << 24) >> 24];
              if (dy > 0 || (dy === 0 && dx >= 0)) return 'A JBIG2 image has a region whose template reads a pixel not yet decoded';
            }
          }
        } else if (JBIG2_TEXT.has(type)) {
          if (length < JBIG2_REGION_HEADER + 2) return 'A JBIG2 image has a region segment too short for its header';
          if (!refers(JBIG2_SYMBOLS, JBIG2_TABLES)) return 'A JBIG2 image has a text region that refers to a segment that is no symbol dictionary or table';
          const textFlags = (flags << 8) | bytes[start + JBIG2_REGION_HEADER + 1]!;
          if ((textFlags & 3) === 3) return 'A JBIG2 image has a text region that refines under Huffman coding, which pdf.js does not read';
          if ((textFlags >> 7) & 1) return 'A JBIG2 image has a text region that puts its symbols down otherwise than with OR or XOR';
        } else {
          if (referred.length !== 1 || !refers(JBIG2_PATTERNS)) return 'A JBIG2 image has a halftone region that does not refer to one pattern dictionary';
          if (flags & 0x78) return 'A JBIG2 image has a halftone region that skips, or is not drawn with OR, which pdf.js does not read';
        }
      } else if (type === JBIG2_PAGE) {
        if (bytes !== data || page) return 'A JBIG2 image has other than one page information segment of its own';
        if (length < 19 || !refers()) return 'A JBIG2 image\'s page information is not what both viewers read';
        const flags = bytes[start + 16]!;
        const regionsOverride = (flags & 0x40) !== 0;
        if (u32(bytes, start) !== image.width || u32(bytes, start + 4) !== image.height) return 'A JBIG2 image\'s page is not of its dictionary\'s /Width and /Height';
        if (!regionsOverride && (flags >> 3) & 3) return 'A JBIG2 image\'s page draws its regions otherwise than with OR';
        page = { width: image.width, height: image.height, regionsOverride };
      } else if (type === JBIG2_SYMBOLS) {
        if (length < 2 || !refers(JBIG2_SYMBOLS, JBIG2_TABLES)) return 'A JBIG2 image has a symbol dictionary that refers to a segment that is no symbol dictionary or table';
        if ((bytes[start + 1]! & 3) === 3) return 'A JBIG2 image has a symbol dictionary that refines under Huffman coding, which pdf.js does not read';
      } else if (type === JBIG2_END_OF_PAGE || type === JBIG2_END_OF_FILE) {
        if (bytes !== data) return 'A JBIG2 image\'s /JBIG2Globals hold more than dictionaries and tables';
        ended = type;
      } else if (type !== JBIG2_PATTERNS && type !== JBIG2_TABLES && type !== JBIG2_EXTENSION && type !== JBIG2_END_OF_STRIPE) {
        return 'A JBIG2 image has a segment of a type only one viewer reads';
      } else if (!refers()) {
        return 'A JBIG2 image has a segment that refers to segments it does not draw from';
      }
      if (JBIG2_SHARED.has(type)) types.set(number, type);
    }
  }
  return page ? undefined : 'A JBIG2 image has no page information of its own';
}

// ---------------------------------------------------------------- JPX

/** What a JPEG 2000 picture says of itself. */
export interface JpxFacts {
  width: number;
  height: number;
  /** Its components, the opacity channel included. */
  components: number;
  /** Whether its last component is an opacity channel (a JP2 file's channel definitions say so). */
  alpha: boolean;
  /** Bits of every component. */
  depth: number;
  /** The colour space a JP2 file names by number (16 sRGB, 17 gray, 12 CMYK, 18 sYCC); undefined for a codestream alone or a colour profile. */
  enumerated?: number;
}

/** sYCC, which both viewers turn into RGB only where the dictionary names no colour space. */
const JP2_SYCC = 18;

const u32 = (data: Uint8Array, at: number) => ((data[at]! << 24) | (data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!) >>> 0;
const u16 = (data: Uint8Array, at: number) => (data[at]! << 8) | data[at + 1]!;

/**
 * The boxes of `data` from `from` to `to`: type, and where the contents
 * start and end. Undefined when they do not fill it. With `last`, the
 * boxes up to the first of that type, which may run to the end of the
 * data or be cut short by it: nothing after its start is looked at.
 */
function jp2Boxes(data: Uint8Array, from: number, to: number, last?: string): Array<{ type: string; start: number; end: number }> | undefined {
  const boxes: Array<{ type: string; start: number; end: number }> = [];
  let i = from;
  while (i < to) {
    if (i + 8 > to) return undefined;
    const length = u32(data, i);
    const type = String.fromCharCode(data[i + 4]!, data[i + 5]!, data[i + 6]!, data[i + 7]!);
    // 0: to the end. 1: a 64-bit length, which no picture here needs.
    const end = length === 0 || type === last ? to : i + length;
    if (length === 1 || (length !== 0 && length < 8) || end > to) return undefined;
    boxes.push({ type, start: i + 8, end });
    if (type === last) break;
    i = end;
  }
  return boxes;
}

/** The colour spaces a JP2 file may name by number, and the colour components each has: sRGB, gray, CMYK, and sYCC. */
const JP2_ENUMERATED = new Map([[16, 3], [17, 1], [12, 4], [JP2_SYCC, 3]]);

/**
 * The size, components and colour specification of a JPEG 2000 picture,
 * or undefined when it is not one of the kinds both viewers were seen to
 * draw alike: a codestream alone, or a JP2 file with one header, whose
 * colour is an enumerated sRGB, gray, CMYK or sYCC space of as many components
 * as the picture has, or a colour profile; no palette and no component
 * mapping; channel definitions, if any, that name every colour in order
 * and at most one more channel, the last, as opacity for the whole
 * picture; every component unsigned, 8 or 16 bits, and sampled at every
 * pixel.
 */
export function jpxFacts(data: Uint8Array): JpxFacts | undefined {
  let codestream = 0;
  let enumerated: number | undefined;
  let alpha = false;
  let colours: number | undefined;
  const raw = data[0] === 0xff && data[1] === 0x4f;
  if (!raw) {
    const boxes = jp2Boxes(data, 0, data.length, 'jp2c');
    if (!boxes || boxes[0]?.type !== 'jP  ' || boxes[0].end - boxes[0].start !== 4 || u32(data, boxes[0].start) !== 0x0d0a870a) return undefined;
    const headers = boxes.filter((box) => box.type === 'jp2h');
    const streams = boxes.filter((box) => box.type === 'jp2c');
    if (headers.length !== 1 || streams.length !== 1 || headers[0]!.start > streams[0]!.start) return undefined;
    const inner = jp2Boxes(data, headers[0]!.start, headers[0]!.end);
    if (!inner || inner.some((box) => box.type === 'pclr' || box.type === 'cmap')) return undefined;
    const specs = inner.filter((box) => box.type === 'colr');
    const spec = specs[0];
    if (specs.length !== 1 || !spec || spec.end - spec.start < 3) return undefined;
    const method = data[spec.start];
    if (method === 1) {
      if (spec.end - spec.start < 7) return undefined;
      enumerated = u32(data, spec.start + 3);
      colours = JP2_ENUMERATED.get(enumerated);
      if (colours === undefined) return undefined;
    } else if (method !== 2) {
      return undefined;
    }
    const definitions = inner.filter((box) => box.type === 'cdef');
    if (definitions.length > 1) return undefined;
    const definition = definitions[0];
    if (definition) {
      const count = definition.end - definition.start >= 2 ? u16(data, definition.start) : 0;
      if (count === 0 || definition.end - definition.start !== 2 + 6 * count) return undefined;
      for (let c = 0; c < count; c++) {
        const at = definition.start + 2 + 6 * c;
        const [channel, type, association] = [u16(data, at), u16(data, at + 2), u16(data, at + 4)];
        if (channel !== c) return undefined;
        if (type === 0 && association === c + 1) continue;
        // Opacity (type 1) of the whole picture (association 0), in the last place.
        if (type !== 1 || association !== 0 || c !== count - 1 || c === 0) return undefined;
        alpha = true;
      }
    }
    codestream = streams[0]!.start;
  }
  // SOC, then SIZ.
  const siz = codestream + 2;
  if (data.length < siz + 40 || u16(data, codestream) !== 0xff4f || u16(data, siz) !== 0xff51) return undefined;
  const components = u16(data, siz + 38);
  if (u16(data, siz + 2) !== 38 + 3 * components || data.length < siz + 40 + 3 * components) return undefined;
  const width = u32(data, siz + 6) - u32(data, siz + 14);
  const height = u32(data, siz + 10) - u32(data, siz + 18);
  const depth = data[siz + 40]! + 1;
  if (depth !== 8 && depth !== 16) return undefined;
  for (let c = 0; c < components; c++) {
    const at = siz + 40 + 3 * c;
    if (data[at] !== depth - 1 || data[at + 1] !== 1 || data[at + 2] !== 1) return undefined;
  }
  if (colours !== undefined && components !== colours + (alpha ? 1 : 0)) return undefined;
  return { width, height, components, alpha, depth, ...(enumerated !== undefined ? { enumerated } : {}) };
}

/** What a JPXDecode image's dictionary says beside its size. */
export interface JpxImage extends CodecImage {
  /** Whether it has a /ColorSpace, and one of a family both draw such a picture in (a device space, /ICCBased or /Indexed). */
  space: 'none' | 'known' | 'other';
  /** /SMaskInData: absent counts as 0; `null` for anything but a whole number. */
  smaskInData: number | null;
  /** Whether it has an /SMask. */
  softMask: boolean;
  /** Whether it has a /Decode that is not each component's `0 1`. */
  decoded: boolean;
}

/**
 * What is wrong with a JPXDecode image, or undefined. pdf.js sizes and
 * colours such an image by the picture's own header where the dictionary
 * says nothing, PDFium by its own reading of the same header, and the two
 * part wherever the header and the dictionary disagree. So:
 *
 *   - not an image mask (PDFium stops on one), and a picture of a kind
 *     both read alike (`jpxFacts`), of the dictionary's /Width and
 *     /Height (pdf.js draws the picture's own size, PDFium the
 *     dictionary's rows);
 *   - no /Decode but the default (PDFium applies none to such an image);
 *   - /SMaskInData absent, 0 or 1, and not 1 beside an /SMask;
 *   - with a /ColorSpace: a device space, /ICCBased or /Indexed, of as
 *     many components as the picture has colours (PDFium draws nothing
 *     through /Separation, and each draws a count that differs its own
 *     way); an opacity channel only with /SMaskInData 1 (pdf.js reads the
 *     channel as a colour otherwise);
 *   - without one: a picture of one or three colours (pdf.js and PDFium
 *     turn four into different colours); a codestream alone has no
 *     opacity channel;
 *   - an opacity channel only beside three colours (each draws gray with
 *     one its own way), and sYCC only without a /ColorSpace (PDFium turns
 *     it into RGB under one too, pdf.js does not).
 */
export function jpxFault(image: JpxImage, data: Uint8Array): string | undefined {
  if (image.mask) return 'An image mask is a JPEG 2000 picture';
  const jpx = jpxFacts(data);
  if (!jpx) return 'A JPEG 2000 image is not of a kind viewers are known to draw alike';
  if (jpx.width !== image.width || jpx.height !== image.height) return 'A JPEG 2000 image\'s size is not its dictionary\'s /Width and /Height';
  if (image.decoded) return 'A JPEG 2000 image has a /Decode';
  if (image.smaskInData !== 0 && image.smaskInData !== 1) return 'A JPEG 2000 image\'s /SMaskInData is not 0 or 1';
  if (image.smaskInData === 1 && image.softMask) return 'A JPEG 2000 image has /SMaskInData and an /SMask';
  const colours = jpx.components - (jpx.alpha ? 1 : 0);
  if (jpx.alpha && colours !== 3) return 'A JPEG 2000 image has an opacity channel beside other than three colours';
  if (jpx.enumerated === JP2_SYCC && image.space !== 'none') return 'A JPEG 2000 image in sYCC has a /ColorSpace';
  if (image.space === 'none') {
    return colours === 1 || colours === 3 ? undefined : 'A JPEG 2000 image with no /ColorSpace is not of one or three colours';
  }
  if (image.space !== 'known' || image.components !== colours) return 'A JPEG 2000 image has other colours than its colour space';
  if (jpx.alpha && image.smaskInData !== 1) return 'A JPEG 2000 image has an opacity channel its dictionary does not name';
  return undefined;
}
