/**
 * The size limits of a flattened (version 7) canonical copy, and the seal
 * cost one has. Pure: the worker, the parent and the seal all use these.
 *
 * A flattened copy's size follows its pages, not its upload: about 0.25 MB
 * for a page of text at 200 DPI, 0.4 to 1 MB for a page with pictures, 8 to
 * 14 MB for a full-page photograph or greyscale scan, which no lossless
 * encoding makes much smaller. So in place of the version 6 bounds on a
 * copy's growth over its upload (CANONICAL_GROWTH_FACTOR and the rest, in
 * canonicalize.ts, which still describe the copies version 6 made), a
 * flattened copy may hold up to FLATTEN_PAGE_BYTES of image data per page
 * on average, and at least FLATTEN_MIN_BYTES whatever its page count (a
 * short document of photographs), never more than PDF_MAX_SEAL_BYTES.
 */

import { formatPoints, pageContent, type FlattenedPage } from './writer';
import type { PdfSealCost, PdfSealLimits } from '../pdf/seal-limits';

/**
 * The longest side a page's picture may have, in pixels. PDFium draws no
 * image wider or taller than 131,071 pixels (it leaves it out, silently),
 * and browsers cap a canvas side at 32,767 (Chrome, Firefox); a page side
 * past this is drawn at a lower DPI, as a page past MAX_PAGE_PIXELS is.
 */
export const MAX_RASTER_SIDE = 32_767;
/** The page sides PDF viewers support (Acrobat's limits, PDF 1.7 annex C): a page outside them is refused. */
export const MIN_PAGE_POINTS = 3;
export const MAX_PAGE_POINTS = 14_400;

/** A page of a flattened copy within those bounds (checked by the parent before a copy is stored). */
export function pageWithinBounds(page: Pick<FlattenedPage, 'widthPt' | 'heightPt' | 'width' | 'height'>): boolean {
  const tolerance = 0.02;
  return page.widthPt >= MIN_PAGE_POINTS - tolerance && page.heightPt >= MIN_PAGE_POINTS - tolerance &&
    page.widthPt <= MAX_PAGE_POINTS + tolerance && page.heightPt <= MAX_PAGE_POINTS + tolerance &&
    page.width <= MAX_RASTER_SIDE && page.height <= MAX_RASTER_SIDE;
}

/** Image bytes a flattened copy may hold per page, on average. */
export const FLATTEN_PAGE_BYTES = 2 * 1024 * 1024;
/** Image bytes any flattened copy may hold, whatever its page count. */
export const FLATTEN_MIN_BYTES = 48 * 1024 * 1024;

/** The most image bytes a flattened copy of `pageCount` pages may hold. */
export function flattenedCopyMaxBytes(pageCount: number, limits: Pick<PdfSealLimits, 'maxSealBytes'>): number {
  return Math.min(limits.maxSealBytes, Math.max(FLATTEN_MIN_BYTES, pageCount * FLATTEN_PAGE_BYTES));
}

/**
 * The seal cost (seal-limits.ts) of a flattened copy, computed from its
 * pages: what `assertSealCost` counts when the seal walks the copy, exactly
 * (limits.test.ts checks the two agree). Per page: the page dictionary (5
 * entries), its /MediaBox (4), /Resources (1) and its /XObject (1), the
 * image dictionary (8 entries, 9 with /DecodeParms, which has 4), the
 * content stream's dictionary (1), each counted with one more for the
 * dictionary itself; and bytes: the image data, and the content stream
 * twice (assertSealCost counts a page's content once as content and once as
 * a stream it reaches).
 */
export function flattenedCopyCost(pages: ReadonlyArray<Pick<FlattenedPage, 'widthPt' | 'heightPt' | 'predictor' | 'data'>>): PdfSealCost {
  let objects = 0;
  let bytes = 0;
  for (const page of pages) {
    objects += 6 + 4 + 2 + 2 + (page.predictor ? 10 + 5 : 9) + 2;
    bytes += page.data.byteLength + 2 * pageContent(formatPoints(page.widthPt), formatPoints(page.heightPt)).length;
  }
  return { pages: pages.length, objects, bytes };
}
