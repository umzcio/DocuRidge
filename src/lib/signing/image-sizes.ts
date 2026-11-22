/**
 * How large, in pixels, the images a signer makes are kept: a signature,
 * initials, a drawing.
 *
 * What a seal's images cost (time, and memory while it runs) follows their
 * pixels, and a signer's device chose them: the pads are drawn on a canvas
 * sized by the screen's pixel ratio, so a phone at ratio 3 made a 1536 x 540
 * signature (0.83 megapixels) and a 1536 x 840 drawing (1.29), where a
 * laptop made a ninth of that for the same mark. Nothing on paper needs
 * them: a signature is printed about 2.5 inches wide, and 768 pixels across
 * that is 300 dots per inch.
 *
 * So each kind has a box, and an image larger than its box is scaled down
 * to fit inside it, keeping its shape: by the signing page before it is
 * posted, and again by the server where the image is accepted (the worker's
 * image inspection: png-decode-check.ts), whatever client posted it. The
 * image that is stored, shown afterwards and sealed is the scaled one.
 *
 * The seal's default pixel budget is derived from these boxes
 * (signature-image.ts, DEFAULT_SEAL_MAX_IMAGE_PIXELS).
 *
 * No imports: the signing page (browser) and the server both use this.
 */

export interface ImageBox {
  width: number;
  height: number;
}

export type SignerImageKind = 'signature' | 'initials' | 'drawing';

export const SIGNER_IMAGE_BOX: Readonly<Record<SignerImageKind, ImageBox>> = {
  /** Drawn or typed. The pad is 512 x 180 CSS pixels; this is one and a half times that. 0.197 megapixels. */
  signature: { width: 768, height: 256 },
  /** Drawn or typed, on the same pad, and printed about an inch wide. 0.131 megapixels. */
  initials: { width: 512, height: 256 },
  /** The drawing pad is 512 x 280 CSS pixels. 0.332 megapixels. */
  drawing: { width: 768, height: 432 },
};

/** The pixels of a box. */
export const boxPixels = (box: ImageBox): number => box.width * box.height;

/**
 * The size an image of `width` x `height` is kept at under `box`: itself if
 * it fits, otherwise the largest size of the same shape that does (each side
 * at least one pixel). The browser and the server must agree on this, so it
 * is one function.
 */
export function fitWithin(width: number, height: number, box: ImageBox): ImageBox {
  if (width <= box.width && height <= box.height) return { width, height };
  const scale = Math.min(box.width / width, box.height / height);
  return {
    width: Math.min(box.width, Math.max(1, Math.round(width * scale))),
    height: Math.min(box.height, Math.max(1, Math.round(height * scale))),
  };
}
