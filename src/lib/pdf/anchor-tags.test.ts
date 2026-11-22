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

  it('maps a tag through /Rotate, as the flattened copy lays the page out upright', async () => {
    const [m] = (await scanAnchorTags(tagged('/Rotate 90'))).matches;
    // Turned clockwise: displayed 400 wide and 600 tall; user (x, y) shows at (y, x).
    expect(m!.x).toBeCloseTo(300 / 400, 2);
    expect(m!.y).toBeCloseTo(100 / 600, 3);
  });
});
