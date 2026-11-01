import {
  PDFArray, PDFDict, PDFDocument, PDFName, PDFNull, PDFNumber, PDFPage, PDFRef, PDFStream, degrees, type PDFObject,
} from 'pdf-lib';
import { inheritedPageValues } from './source-policy';

interface UprightLayout {
  box: { left: number; bottom: number; right: number; top: number };
  width: number;
  height: number;
  rotation: number;
}

/**
 * A box as corners in ascending order. pdf-lib reads `[x1 y1 x2 y2]` as
 * origin (x1, y1) and size (x2 - x1, y2 - y1), so a box written with its
 * corners reversed has a negative size; pdf.js (`lookupNormalRect`) takes
 * the minimum and maximum of each axis instead.
 */
function normalBox(box: { x: number; y: number; width: number; height: number }) {
  const [x1, x2] = [box.x, box.x + box.width];
  const [y1, y2] = [box.y, box.y + box.height];
  return { left: Math.min(x1, x2), bottom: Math.min(y1, y2), right: Math.max(x1, x2), top: Math.max(y1, y2) };
}

type Rectangle = { x: number; y: number; width: number; height: number };

/** pdf.js's page size when the nearest /MediaBox is `null` (LETTER_SIZE_MEDIABOX). */
const LETTER: Rectangle = { x: 0, y: 0, width: 612, height: 792 };

/**
 * The nearest value of an inheritable page attribute, resolved, read as
 * pdf.js reads the page tree (`inheritedPageValues`): a `null` on the page
 * or an intermediate node stops the walk and is returned as PDFNull, where
 * pdf-lib's getters would pass it and take an ancestor's value. Undefined
 * when no node has the key.
 */
function nearest(source: PDFPage, key: string): PDFObject | undefined {
  const raw = inheritedPageValues(source.node, PDFName.of(key))[0];
  return raw === undefined ? undefined : source.node.context.lookup(raw);
}

/**
 * The page's /MediaBox and /CropBox as pdf-lib reads a box (`asRectangle`,
 * which throws on anything but four numbers), taken from the nearest entry
 * as pdf.js takes it: a `null` /MediaBox is pdf.js's Letter box, a `null`
 * or absent /CropBox is the /MediaBox. A /MediaBox found nowhere, or one
 * whose reference leads to nothing, throws, as pdf-lib's `getMediaBox` did.
 */
function pageBoxes(source: PDFPage): { media: Rectangle; crop: Rectangle } {
  const rawMedia = nearest(source, 'MediaBox');
  const media = rawMedia === PDFNull ? LETTER : source.node.context.lookup(rawMedia, PDFArray).asRectangle();
  const rawCrop = nearest(source, 'CropBox');
  const crop = rawCrop === undefined || rawCrop === PDFNull ? media : source.node.context.lookup(rawCrop, PDFArray).asRectangle();
  return { media, crop };
}

/** The page's /Rotate as pdf-lib reads it, from the nearest entry (a `null` is 0, as in pdf.js). */
function pageRotation(source: PDFPage): number {
  const rotate = nearest(source, 'Rotate');
  if (rotate === undefined || rotate === PDFNull) return 0;
  return source.node.context.lookup(rotate, PDFNumber).asNumber();
}

/** The visible box of `source` and the unrotated size it is drawn at. */
function uprightLayout(source: PDFPage, clockwiseDelta: number): UprightLayout {
  const boxes = pageBoxes(source);
  const media = normalBox(boxes.media);
  const crop = normalBox(boxes.crop);
  let left = Math.max(media.left, crop.left);
  let bottom = Math.max(media.bottom, crop.bottom);
  let right = Math.min(media.right, crop.right);
  let top = Math.min(media.top, crop.top);
  // PDF.js falls back to MediaBox when the intersection is empty.
  if (right <= left || top <= bottom) ({ left, bottom, right, top } = media);
  const unitObject = source.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber);
  const rawUnit = unitObject?.asNumber() ?? 1;
  const unit = Number.isFinite(rawUnit) && rawUnit > 0 ? rawUnit : 1;
  const width = (right - left) * unit;
  const height = (top - bottom) * unit;
  if (![left, bottom, right, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new Error('PDF page has invalid dimensions.');
  }
  const intrinsic = pageRotation(source);
  const rotation = (((intrinsic % 90 === 0 ? intrinsic : 0) + clockwiseDelta) % 360 + 360) % 360;
  return { box: { left, bottom, right, top }, width, height, rotation };
}

/** A box with four finite coordinates and a non-zero width and height. */
function isUsableBox(box: { x: number; y: number; width: number; height: number }): boolean {
  return [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width !== 0 && box.height !== 0;
}

/**
 * Throws unless `appendUprightPages` can lay `source` out: every attribute
 * it reads, resolved the way it reads them (through `/Parent` for the
 * inheritable ones, stopping at a `null` as pdf.js does: `pageBoxes`).
 * `/MediaBox` must resolve to a 4-number box with a non-zero width and
 * height, or be `null` (Letter); `/CropBox`, when present, must read as a
 * rectangle (any area: an empty crop falls back to `/MediaBox`); `/Rotate`
 * and `/UserUnit`, when present, must have their types, as must `/Resources`
 * on a page with `/Contents` (only those pages are embedded); and the
 * visible box must have a positive size. Sources are checked with this when
 * they are loaded (decode-limits.ts), so a page that could never be sealed is
 * refused at upload and send, not after the last signature. A box written
 * with its corners reversed is read as pdf.js reads it (see `normalBox`).
 */
export function assertDrawableSourcePage(source: PDFPage): void {
  if (!isUsableBox(pageBoxes(source).media)) throw new Error('its /MediaBox has no area');
  // /CropBox needs no area: a crop that leaves nothing visible falls back to
  // /MediaBox, in uprightLayout as in pdf.js. One pdf-lib cannot read as a
  // rectangle still throws there, below.
  // Only a page with /Contents is embedded, and only embedding reads /Resources.
  if (source.node.Contents()) {
    const resources = nearest(source, 'Resources');
    if (resources !== undefined && resources !== PDFNull) source.node.context.lookup(resources, PDFDict);
  }
  uprightLayout(source, 0);
}

/**
 * pdf-lib writes each embedded page's (dereferenced) /Resources dictionary
 * inline in its Form XObject. Pages that share one dictionary (inherited from
 * the page tree, or one object listed by many pages) would each serialize a
 * full copy. Point every XObject that shares a dictionary at one indirect
 * copy instead; a dictionary used once stays inline, as before.
 */
function shareRepeatedResources(out: PDFDocument, xObjects: PDFRef[]): void {
  const key = PDFName.of('Resources');
  const dicts = xObjects.map((ref) => out.context.lookup(ref, PDFStream).dict);
  const uses = new Map<PDFDict, number>();
  for (const dict of dicts) {
    const resources = dict.get(key);
    if (resources instanceof PDFDict) uses.set(resources, (uses.get(resources) ?? 0) + 1);
  }
  const refs = new Map<PDFDict, PDFRef>();
  for (const dict of dicts) {
    const resources = dict.get(key);
    if (!(resources instanceof PDFDict) || (uses.get(resources) ?? 0) < 2) continue;
    let ref = refs.get(resources);
    if (!ref) {
      ref = out.context.register(resources);
      refs.set(resources, ref);
    }
    dict.set(key, ref);
  }
}

/** Draw each visible source page onto an unrotated, origin-zero page. Shared
 * by preparation and canonicalization (whose pages the seal copies and
 * stamps) so normalized signing boxes use identical axes.
 *
 * All pages are embedded in ONE embedPages call: pdf-lib memoises copied
 * objects per call, so a resource shared by many pages (a background image,
 * a font, the page tree reached through an annotation's /P) is copied into
 * `out` once, not once per page. Sources must belong to one document. */
export async function appendUprightPages(
  out: PDFDocument,
  sources: PDFPage[],
  clockwiseDeltas: number[] = [],
): Promise<PDFPage[]> {
  const layouts = sources.map((source, i) => uprightLayout(source, clockwiseDeltas[i] ?? 0));
  const pages = layouts.map(({ width, height, rotation }) => {
    const sideways = rotation === 90 || rotation === 270;
    return out.addPage(sideways ? [height, width] : [width, height]);
  });
  // Truly blank pages have no Contents and cannot be embedded by pdf-lib.
  const embeddable = sources.flatMap((source, i) => (source.node.Contents() ? [i] : []));
  if (embeddable.length === 0) return pages;
  const embedded = await out.embedPages(
    embeddable.map((i) => sources[i]!),
    embeddable.map((i) => layouts[i]!.box),
  );
  // Build the Form XObjects now rather than at the next flush, so their
  // shared /Resources can be deduplicated. This decodes each page's
  // /Contents: callers bound it with withPdfDecodeBudget as they did flush.
  for (const page of embedded) await page.embed();
  shareRepeatedResources(out, embedded.map((page) => page.ref));
  embeddable.forEach((i, k) => {
    const { width, height, rotation } = layouts[i]!;
    pages[i]!.drawPage(embedded[k]!, {
      x: rotation === 180 ? width : rotation === 270 ? height : 0,
      y: rotation === 90 ? width : rotation === 180 ? height : 0,
      width, height, rotate: degrees(-rotation),
    });
  });
  return pages;
}

/** Single-page form of appendUprightPages. Embedding pages one call at a time
 * copies their shared resources once per call; use appendUprightPages for a
 * whole document. */
export async function appendUprightPage(out: PDFDocument, source: PDFPage, clockwiseDelta = 0): Promise<PDFPage> {
  return (await appendUprightPages(out, [source], [clockwiseDelta]))[0]!;
}
