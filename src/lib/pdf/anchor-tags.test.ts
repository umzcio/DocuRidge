import { describe, expect, it, vi } from 'vitest';
import { rawPdf } from './__fixtures__/raw-pdf';

// The builder's pdf.js, in Node: the legacy build, with no worker.
vi.mock('pdfjs-dist', async () => import('pdfjs-dist/legacy/build/pdf.mjs'));
const { scanAnchorTags } = await import('./anchor-tags');

/** One page of 600 x 400 points with `{{sig:1}}` at (100, 300), set in Helvetica 10. */
function tagged(page: string): ArrayBuffer {
  const bytes = rawPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] ${page} /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    { dict: '', data: 'BT /F1 10 Tf 100 300 Td ({{sig:1}}) Tj ET' },
  ]);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

describe('scanAnchorTags', () => {
  it('places a tag on an upright page at its top-left, as a fraction of the page', async () => {
    const scan = await scanAnchorTags(tagged(''));
    expect(scan.pageCount).toBe(1);
    expect(scan.matches).toHaveLength(1);
    const [m] = scan.matches;
    expect(m).toMatchObject({ page: 1, type: 'SIGNATURE', recipientOrder: 1 });
    expect(m!.x).toBeCloseTo(100 / 600, 3);
    expect(m!.y).toBeCloseTo((400 - 310) / 400, 2);
  });

  it('maps a tag through the crop box', async () => {
    const [m] = (await scanAnchorTags(tagged('/CropBox [50 100 350 400]'))).matches;
    // 300 x 300 displayed, origin at (50, 100).
    expect(m!.x).toBeCloseTo(50 / 300, 3);
    expect(m!.y).toBeCloseTo((400 - 310) / 300, 2);
  });

  // The marker's box in user space: x from 100 to 134.48 (`{{sig:1}}` in
  // Helvetica 10 is 34.48 points wide), y from 300 to 310. Shown on the
  // page, the field goes at that box's top-left, whichever user-space
  // corner it is once the page is cropped and turned clockwise.
  const [L, R, B, T] = [100, 134.48, 300, 310];
  it.each([
    [0, ''], [90, ''], [180, ''], [270, ''],
    [0, '/CropBox [50 100 350 400]'], [90, '/CropBox [50 100 350 400]'],
    [180, '/CropBox [50 100 350 400]'], [270, '/CropBox [50 100 350 400]'],
  ])('puts the field at the top-left of the marker as shown, at /Rotate %i %s', async (rotate, crop) => {
    const [x0, y0, x1, y1] = crop ? [50, 100, 350, 400] : [0, 0, 600, 400];
    const [m] = (await scanAnchorTags(tagged(`${crop} /Rotate ${rotate}`))).matches;
    const shownW = rotate % 180 ? y1 - y0 : x1 - x0;
    const shownH = rotate % 180 ? x1 - x0 : y1 - y0;
    const expected: Record<number, [number, number]> = {
      0: [L - x0, y1 - T],
      90: [B - y0, L - x0],
      180: [x1 - R, B - y0],
      270: [y1 - T, x1 - R],
    };
    const [ex, ey] = expected[rotate]!;
    expect(Math.abs(m!.x * shownW - ex)).toBeLessThan(1);
    expect(Math.abs(m!.y * shownH - ey)).toBeLessThan(1);
  });
});
