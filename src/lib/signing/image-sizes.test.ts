import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { ENVELOPE_MAX_RECIPIENTS } from '../audit/chain-budget';
import { embeddedRgba } from './__fixtures__/images';
import { SIGNER_IMAGE_BOX, boxPixels, fitWithin } from './image-sizes';
import { embedSealImages, inspectImageForEmbedding, sealImageKey } from './png-decode-check';
import { encodeRgbaPng, pngToRgba } from './png-pixels';
import { readPngScanlines } from './png-scanlines';
import { downscaleRgba } from './rgba-scale';
import { DEFAULT_MAX_IMAGE_PIXELS, DEFAULT_SEAL_MAX_IMAGE_PIXELS } from './signature-image';

/**
 * A signer's images are kept within a box for their kind, whatever the
 * screen they were drawn on, and the seal's pixel budget is derived from
 * those boxes and the product's own caps.
 */

const INK = [15, 17, 21] as const;

/** Pen strokes with soft edges on a clear ground, as the signing pads draw them. */
function strokes(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let k = 0; k < 4; k++) {
    for (let t = 0; t < 1; t += 0.5 / width) {
      const x = 6 + t * (width - 12);
      const y = height / 2 + Math.sin(t * 9 + k) * (height / 2 - 8) * (0.4 + k * 0.15);
      for (let oy = -4; oy <= 4; oy++) {
        for (let ox = -4; ox <= 4; ox++) {
          const d = Math.hypot(ox, oy);
          if (d > 4) continue;
          const px = Math.round(x) + ox;
          const py = Math.round(y) + oy;
          if (px < 0 || py < 0 || px >= width || py >= height) continue;
          const at = (py * width + px) * 4;
          const alpha = d < 2.5 ? 255 : Math.round((255 * (4 - d)) / 1.5);
          rgba[at] = INK[0];
          rgba[at + 1] = INK[1];
          rgba[at + 2] = INK[2];
          rgba[at + 3] = Math.max(rgba[at + 3]!, alpha);
        }
      }
    }
  }
  return rgba;
}

describe('the size an image is kept at', () => {
  it('is its own when it fits its box, and the largest of the same shape that fits when it does not', () => {
    const { signature, initials, drawing } = SIGNER_IMAGE_BOX;
    expect(fitWithin(600, 200, signature)).toEqual({ width: 600, height: 200 });
    expect(fitWithin(768, 256, signature)).toEqual({ width: 768, height: 256 });
    // The pads on a phone at pixel ratio 3: 0.83 and 1.29 megapixels as drawn.
    expect(fitWithin(1536, 540, signature)).toEqual({ width: 728, height: 256 });
    expect(fitWithin(1536, 840, drawing)).toEqual({ width: 768, height: 420 });
    expect(fitWithin(1536, 540, initials)).toEqual({ width: 512, height: 180 });
    // Long and thin (a long typed name), tall and thin, and never a side of zero.
    expect(fitWithin(3000, 180, signature)).toEqual({ width: 768, height: 46 });
    expect(fitWithin(100, 4096, signature)).toEqual({ width: 6, height: 256 });
    expect(fitWithin(4096, 1, signature)).toEqual({ width: 768, height: 1 });
    for (const [w, h] of [[769, 256], [768, 257], [4096, 2048], [2048, 4096], [1, 4096]] as const) {
      for (const box of [signature, initials, drawing]) {
        const kept = fitWithin(w, h, box);
        expect(kept.width).toBeGreaterThanOrEqual(1);
        expect(kept.height).toBeGreaterThanOrEqual(1);
        expect(kept.width).toBeLessThanOrEqual(box.width);
        expect(kept.height).toBeLessThanOrEqual(box.height);
      }
    }
  });

  it("the seal's default pixel budget holds the worst envelope the product's caps allow", () => {
    const { signature, initials, drawing } = SIGNER_IMAGE_BOX;
    expect([boxPixels(signature), boxPixels(initials), boxPixels(drawing)]).toEqual([196_608, 131_072, 331_776]);
    // Every one of the most recipients an envelope may have, with a signature, initials and two drawings...
    const perSigner = boxPixels(signature) + boxPixels(initials) + 2 * boxPixels(drawing);
    expect(perSigner).toBe(991_232);
    const signers = ENVELOPE_MAX_RECIPIENTS * perSigner;
    expect(signers).toBe(99_123_200);
    // ...and a sender's stamp at the most one image may be, with room for a few of ordinary size.
    expect(DEFAULT_SEAL_MAX_IMAGE_PIXELS).toBe(112_000_000);
    expect(signers + DEFAULT_MAX_IMAGE_PIXELS + 4 * 1_000_000).toBeLessThanOrEqual(DEFAULT_SEAL_MAX_IMAGE_PIXELS);
    // Before the boxes, a phone's signature and one drawing were 0.83 + 1.29 MP: about 15 such signers filled 32 MP.
    expect(Math.floor(33_554_432 / (1536 * 540 + 1536 * 840))).toBe(15);
  });
});

describe('scaling an image down', () => {
  it('keeps a flat colour flat, and an image of the same size as it is', () => {
    const flat = new Uint8Array(40 * 30 * 4);
    for (let i = 0; i < flat.length; i += 4) flat.set([200, 100, 50, 180], i);
    const small = downscaleRgba(flat, 40, 30, 13, 7);
    expect(small).toHaveLength(13 * 7 * 4);
    for (let i = 0; i < small.length; i += 4) expect([...small.subarray(i, i + 4)]).toEqual([200, 100, 50, 180]);
    expect(downscaleRgba(flat, 40, 30, 40, 30)).toBe(flat);
    expect(() => downscaleRgba(flat, 40, 30, 41, 30)).toThrow(/only scales down/);
  });

  it('keeps ink the colour of ink at its edges: the clear ground has no colour to mix in', () => {
    const big = strokes(1536, 540);
    const small = downscaleRgba(big, 1536, 540, 728, 256);
    let inked = 0;
    let opacity = 0;
    for (let i = 0; i < small.length; i += 4) {
      if (small[i + 3] === 0) continue;
      inked++;
      opacity += small[i + 3]!;
      // Averaged with the ground's (0, 0, 0) unweighted, an edge pixel would be darker than the ink.
      expect([small[i], small[i + 1], small[i + 2]]).toEqual([...INK]);
    }
    expect(inked).toBeGreaterThan(1000);
    // The same amount of ink, in proportion to the area.
    let bigOpacity = 0;
    for (let i = 3; i < big.length; i += 4) bigOpacity += big[i]!;
    const ratio = opacity / (728 * 256) / (bigOpacity / (1536 * 540));
    expect(ratio).toBeGreaterThan(0.98);
    expect(ratio).toBeLessThan(1.02);
  });
});

describe('accepting an image larger than its box', () => {
  it('stores it scaled to fit, and that is what a seal draws, pixel for pixel', async () => {
    const posted = encodeRgbaPng(1536, 540, strokes(1536, 540));
    const accepted = await inspectImageForEmbedding(posted, { document: await PDFDocument.create(), fit: SIGNER_IMAGE_BOX.signature });
    if (!accepted.ok) throw new Error(accepted.detail);
    expect([accepted.width, accepted.height]).toEqual([728, 256]);
    const stored = readPngScanlines(Buffer.from(accepted.bytes));
    if (!stored.ok) throw new Error(stored.detail);
    expect(stored).toMatchObject({ width: 728, height: 256, plain: true, colorType: 6, bitDepth: 8, interlaced: false });
    const pixels = Buffer.from(pngToRgba(stored));
    expect(pixels.equals(Buffer.from(downscaleRgba(strokes(1536, 540), 1536, 540, 728, 256)))).toBe(true);

    // The seal is given no box: it draws what was stored, at the size it was stored.
    const value = Buffer.from(accepted.bytes).toString('base64');
    const document = await PDFDocument.create();
    const image = (await embedSealImages(document, [{ base64: value, formats: ['png'] }])).get(sealImageKey(value, ['png']))!;
    expect([image.width, image.height]).toEqual([728, 256]);
    expect(embeddedRgba(document, image).equals(pixels)).toBe(true);
    // And accepting the stored image again changes nothing.
    const again = await inspectImageForEmbedding(accepted.bytes, { document: await PDFDocument.create(), fit: SIGNER_IMAGE_BOX.signature });
    expect(again.ok && Buffer.from(again.bytes).equals(Buffer.from(accepted.bytes))).toBe(true);
  });

  it('keeps one that fits byte for byte, and a seal draws a larger one stored before the boxes as it is', async () => {
    const posted = encodeRgbaPng(600, 200, strokes(600, 200));
    const accepted = await inspectImageForEmbedding(posted, { document: await PDFDocument.create(), fit: SIGNER_IMAGE_BOX.signature });
    expect(accepted.ok && Buffer.from(accepted.bytes).equals(posted)).toBe(true);

    const legacy = encodeRgbaPng(1536, 540, strokes(1536, 540)).toString('base64');
    const document = await PDFDocument.create();
    const image = (await embedSealImages(document, [{ base64: legacy, formats: ['png'] }])).get(sealImageKey(legacy, ['png']))!;
    expect([image.width, image.height]).toEqual([1536, 540]);
  });
});
