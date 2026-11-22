/**
 * The flattened canonical copy's file format (canonical version 7), written
 * and read back here and nowhere else.
 *
 * A flattened copy is a fixed shape: one page per source page, each at the
 * size the source page is displayed at (its crop box, turned by its
 * /Rotate), whose content is our own `q W 0 0 H 0 0 cm /Im0 Do Q` and whose
 * only resource is one image, the page as PDFium drew it, losslessly
 * compressed. Nothing else: no fonts, no annotations, no actions, no
 * outlines, no metadata beyond `/Producer (DocuRidge)`. The bytes are a
 * function of the pages alone, so the same pages always give the same file.
 *
 *   %PDF-1.7 and a binary comment
 *   1 0 obj  the catalog: /Type /Catalog /Pages 2 0 R
 *   2 0 obj  the page tree: /Kids, one entry per page, and /Count
 *   per page, from 3 0 obj, three objects: the page, its content, its image
 *   the Info dictionary, then a classic cross-reference table and trailer
 *
 * `readFlattenedCopy` accepts exactly what `writeFlattenedCopy` writes: it
 * parses the fixed shape, then writes the pages it read once more and
 * compares, byte for byte, without holding a second copy. A file it accepts
 * is therefore one this writer made, whatever else it might be read as.
 *
 * Pure: no PDFium, no pdf-lib, no file system, so the parent, the seal and
 * the tests can all use it.
 */

/** The DPI-scaled image of one page, as the flattener encoded it. */
export interface FlattenedPage {
  /** The page's displayed size, in points (the cm operands and the MediaBox). */
  widthPt: number;
  heightPt: number;
  /** The image's size in pixels. */
  width: number;
  height: number;
  /** 8-bit DeviceGray when every pixel was grey, else 8-bit DeviceRGB. */
  gray: boolean;
  /** Each row prefixed with the PNG "Up" filter byte (/Predictor 12) before compression. */
  predictor: boolean;
  /** The zlib stream (FlateDecode) of the image's rows. */
  data: Uint8Array;
}

/** A file that is not exactly a flattened copy this module writes. */
export class FlattenedCopyError extends Error {
  constructor(message: string) {
    super(`Not a flattened canonical copy: ${message}`);
    this.name = 'FlattenedCopyError';
  }
}

const HEADER = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
const PRODUCER = '<< /Producer (DocuRidge) >>';

/**
 * How a page size is written: at most three decimals, no trailing zeros, no
 * exponent. Sizes are held to [1, 1e6) points (flatten.ts), so neither
 * rounding to 0 nor exponent notation can occur.
 */
export function formatPoints(value: number): string {
  if (!Number.isFinite(value) || value < 1 || value >= 1e6) throw new RangeError(`page size ${value} out of range`);
  return (Math.round(value * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '');
}

/** The one content stream a page has. */
export function pageContent(widthPt: string, heightPt: string): string {
  return `q ${widthPt} 0 0 ${heightPt} 0 0 cm /Im0 Do Q`;
}

function imageDict(page: FlattenedPage): string {
  const colors = page.gray ? 1 : 3;
  const parms = page.predictor
    ? ` /DecodeParms << /Predictor 12 /Colors ${colors} /BitsPerComponent 8 /Columns ${page.width} >>`
    : '';
  return (
    `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height}` +
    ` /ColorSpace /${page.gray ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /FlateDecode${parms}` +
    ` /Length ${page.data.byteLength} >>`
  );
}

function assertPage(page: FlattenedPage): void {
  for (const n of [page.width, page.height]) {
    if (!Number.isSafeInteger(n) || n < 1) throw new RangeError(`image size ${n} out of range`);
  }
  if (page.data.byteLength < 2) throw new RangeError('empty image data');
}

/**
 * Emit the file for `pages`, chunk by chunk, to `emit`; returns its length.
 * The one serialisation both writing and checking use.
 */
function serialise(pages: readonly FlattenedPage[], emit: (chunk: Uint8Array) => void): number {
  if (pages.length < 1) throw new RangeError('a flattened copy has at least one page');
  let pos = 0;
  const offsets: number[] = [];
  const text = (s: string) => {
    const chunk = Buffer.from(s, 'latin1');
    emit(chunk);
    pos += chunk.byteLength;
  };
  const object = (n: number, body: string, stream?: Uint8Array) => {
    offsets[n] = pos;
    if (stream) {
      text(`${n} 0 obj\n${body}\nstream\n`);
      emit(stream);
      pos += stream.byteLength;
      text('\nendstream\nendobj\n');
    } else {
      text(`${n} 0 obj\n${body}\nendobj\n`);
    }
  };

  text(HEADER);
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const kids = pages.map((_, i) => `${3 + 3 * i} 0 R`).join(' ');
  object(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  pages.forEach((page, i) => {
    assertPage(page);
    const n = 3 + 3 * i;
    const w = formatPoints(page.widthPt);
    const h = formatPoints(page.heightPt);
    object(
      n,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>`,
    );
    const content = Buffer.from(pageContent(w, h), 'latin1');
    object(n + 1, `<< /Length ${content.byteLength} >>`, content);
    object(n + 2, imageDict(page), page.data);
  });
  const info = 3 + 3 * pages.length;
  object(info, PRODUCER);
  const size = info + 1;
  const xref = pos;
  const rows = [`xref\n0 ${size}\n0000000000 65535 f \n`];
  for (let n = 1; n < size; n++) rows.push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  rows.push(`trailer\n<< /Size ${size} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  text(rows.join(''));
  return pos;
}

/** The flattened copy of `pages`. Same pages, same bytes. */
export function writeFlattenedCopy(pages: readonly FlattenedPage[]): Uint8Array {
  // Sized first, then filled: one buffer of the file's size, not a list of
  // chunks and then a second copy of them all.
  const size = serialise(pages, () => {});
  const out = new Uint8Array(size);
  let at = 0;
  serialise(pages, (chunk) => {
    out.set(chunk, at);
    at += chunk.byteLength;
  });
  return out;
}

/** The pieces of one page read back from a flattened copy (data is a view into the file). */
export interface FlattenedCopyLayout {
  pages: FlattenedPage[];
  /** Image data bytes summed over the pages. */
  imageBytes: number;
}

const NUMBER = '(?:0|[1-9][0-9]*)';
const POINTS = '([1-9][0-9]{0,5}(?:\\.[0-9]{0,2}[1-9])?)';

/**
 * Read a flattened copy, or throw FlattenedCopyError. Accepts only the exact
 * bytes `writeFlattenedCopy` would write for the pages it finds (each
 * dictionary spelled as written, every offset and length right, nothing
 * before the header or after the end), and image data that starts with the
 * zlib header the flattener's compressor writes. Costs a pass over the
 * file's dictionaries and one comparison of its bytes; the image data is
 * not decompressed (its integrity is the stored sha256's to keep).
 */
export function readFlattenedCopy(bytes: Uint8Array, limits: { maxPages: number }): FlattenedCopyLayout {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const fail = (what: string): never => {
    throw new FlattenedCopyError(`${what} (at byte ${at})`);
  };
  /** Match `re` (anchored with ^) against the text that starts at `at`, looking at most `window` bytes ahead. */
  const take = (re: RegExp, window: number, what: string): RegExpExecArray => {
    const slice = buf.toString('latin1', at, Math.min(buf.length, at + window));
    const m = re.exec(slice);
    if (!m || m.index !== 0) return fail(what);
    at += m[0].length;
    return m;
  };

  take(/^%PDF-1\.7\n%\xe2\xe3\xcf\xd3\n/, 16, 'header');
  take(/^1 0 obj\n<< \/Type \/Catalog \/Pages 2 0 R >>\nendobj\n/, 64, 'catalog');
  // The page count is read from /Count, after the /Kids it must agree with:
  // bounded first, so a huge claimed count costs nothing.
  take(/^2 0 obj\n<< \/Type \/Pages \/Kids \[/, 64, 'page tree');
  const kidsEnd = buf.indexOf('] /Count ', at, 'latin1');
  if (kidsEnd < 0 || kidsEnd - at > limits.maxPages * 16) fail('page tree');
  const kids = buf.toString('latin1', at, kidsEnd);
  at = kidsEnd;
  const count = take(new RegExp(`^\\] /Count (${NUMBER}) >>\\nendobj\\n`), 40, 'page count');
  const pageCount = Number(count[1]);
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > limits.maxPages) fail('page count');
  const expectedKids = Array.from({ length: pageCount }, (_, i) => `${3 + 3 * i} 0 R`).join(' ');
  if (kids !== expectedKids) fail('page tree kids');

  const pages: FlattenedPage[] = [];
  let imageBytes = 0;
  for (let i = 0; i < pageCount; i++) {
    const n = 3 + 3 * i;
    const page = take(
      new RegExp(
        `^${n} 0 obj\\n<< /Type /Page /Parent 2 0 R /MediaBox \\[0 0 ${POINTS} ${POINTS}\\] /Resources << /XObject << /Im0 ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>\\nendobj\\n`,
      ),
      256,
      `page ${i + 1}`,
    );
    const [, w, h] = page as unknown as [string, string, string];
    const content = pageContent(w, h);
    take(
      new RegExp(`^${n + 1} 0 obj\\n<< /Length ${content.length} >>\\nstream\\n${content.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\nendstream\\nendobj\\n`),
      256,
      `content of page ${i + 1}`,
    );
    const image = take(
      new RegExp(
        `^${n + 2} 0 obj\\n<< /Type /XObject /Subtype /Image /Width (${NUMBER}) /Height (${NUMBER})` +
          ` /ColorSpace /(DeviceGray|DeviceRGB) /BitsPerComponent 8 /Filter /FlateDecode` +
          `( /DecodeParms << /Predictor 12 /Colors ([13]) /BitsPerComponent 8 /Columns (${NUMBER}) >>)?` +
          ` /Length (${NUMBER}) >>\\nstream\\n`,
      ),
      512,
      `image of page ${i + 1}`,
    );
    const [, width, height, space, parms, colors, columns, length] = image as unknown as Array<string | undefined>;
    const gray = space === 'DeviceGray';
    const dataLength = Number(length);
    if (parms && (Number(colors) !== (gray ? 1 : 3) || columns !== width)) fail(`image parameters of page ${i + 1}`);
    if (!Number.isSafeInteger(dataLength) || at + dataLength > buf.length) fail(`image length of page ${i + 1}`);
    const data = bytes.subarray(at, at + dataLength);
    // A zlib stream of 32K window and no dictionary, at level 1 or 6 (flatten.ts, encodePage).
    if (data[0] !== 0x78 || (data[1] !== 0x9c && data[1] !== 0x01)) fail(`image data of page ${i + 1}`);
    at += dataLength;
    take(/^\nendstream\nendobj\n/, 32, `end of page ${i + 1}`);
    pages.push({
      widthPt: Number(w),
      heightPt: Number(h),
      width: Number(width),
      height: Number(height),
      gray,
      predictor: parms !== undefined,
      data,
    });
    imageBytes += dataLength;
  }

  // Everything was read as the writer spells it; writing the same pages
  // again must give these bytes exactly (offsets, Info, xref, trailer).
  let cursor = 0;
  let same = true;
  let total: number;
  try {
    total = serialise(pages, (chunk) => {
      if (!same) return;
      if (cursor + chunk.byteLength > buf.length || !buf.subarray(cursor, cursor + chunk.byteLength).equals(chunk)) same = false;
      cursor += chunk.byteLength;
    });
  } catch {
    return fail('page values');
  }
  if (!same || total !== buf.length) fail('file layout');
  return { pages, imageBytes };
}
