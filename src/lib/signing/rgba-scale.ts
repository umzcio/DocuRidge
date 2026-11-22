/**
 * Scaling an image down, from its 8-bit RGBA pixels (png-pixels.ts) to
 * 8-bit RGBA pixels: each new pixel is the average of the area of the old
 * image it covers, weighted by coverage, with colour weighted by opacity (so
 * that a transparent pixel's colour, which is not seen, does not tint its
 * neighbours: ink on a clear ground stays ink-coloured at its edges).
 *
 * Only ever down: an image is never made larger than it arrived.
 *
 * Worker-side (it runs where images are inspected: png-decode-check.ts).
 */

/** For each of `to` cells along one side of `from` pixels: the pixels it covers and how much of each. */
function spans(from: number, to: number): Array<{ first: number; weights: Float64Array }> {
  const out: Array<{ first: number; weights: Float64Array }> = [];
  const step = from / to;
  for (let i = 0; i < to; i++) {
    const start = i * step;
    const end = Math.min(from, (i + 1) * step);
    const first = Math.min(from - 1, Math.floor(start));
    const last = Math.min(from - 1, Math.max(first, Math.ceil(end) - 1));
    const weights = new Float64Array(last - first + 1);
    for (let p = first; p <= last; p++) weights[p - first] = Math.max(0, Math.min(end, p + 1) - Math.max(start, p));
    // A span thinner than rounding leaves it: the nearest pixel, whole.
    if (weights.every((w) => w === 0)) weights[0] = 1;
    out.push({ first, weights });
  }
  return out;
}

export function downscaleRgba(rgba: Uint8Array, width: number, height: number, toWidth: number, toHeight: number): Uint8Array {
  if (toWidth > width || toHeight > height || toWidth < 1 || toHeight < 1) throw new Error('downscaleRgba only scales down');
  if (toWidth === width && toHeight === height) return rgba;
  // Across first (premultiplying as it goes), then down.
  const columns = spans(width, toWidth);
  const rows = spans(height, toHeight);
  const across = new Float64Array(toWidth * height * 4);
  for (let y = 0; y < height; y++) {
    const rowAt = y * width * 4;
    for (let x = 0; x < toWidth; x++) {
      const { first, weights } = columns[x]!;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < weights.length; k++) {
        const at = rowAt + (first + k) * 4;
        const coverage = weights[k]! * rgba[at + 3]!;
        r += rgba[at]! * coverage;
        g += rgba[at + 1]! * coverage;
        b += rgba[at + 2]! * coverage;
        a += coverage;
      }
      const to = (y * toWidth + x) * 4;
      across[to] = r;
      across[to + 1] = g;
      across[to + 2] = b;
      across[to + 3] = a;
    }
  }
  const out = new Uint8Array(toWidth * toHeight * 4);
  const columnArea = width / toWidth;
  for (let y = 0; y < toHeight; y++) {
    const { first, weights } = rows[y]!;
    let area = 0;
    for (let k = 0; k < weights.length; k++) area += weights[k]!;
    area *= columnArea;
    for (let x = 0; x < toWidth; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < weights.length; k++) {
        const at = ((first + k) * toWidth + x) * 4;
        const w = weights[k]!;
        r += across[at]! * w;
        g += across[at + 1]! * w;
        b += across[at + 2]! * w;
        a += across[at + 3]! * w;
      }
      const to = (y * toWidth + x) * 4;
      // `a` is opacity (0..255) summed over the area; colour is its opacity-weighted mean.
      const alpha = Math.min(255, Math.round(a / area));
      if (alpha === 0 || a === 0) continue;
      out[to] = Math.min(255, Math.round(r / a));
      out[to + 1] = Math.min(255, Math.round(g / a));
      out[to + 2] = Math.min(255, Math.round(b / a));
      out[to + 3] = alpha;
    }
  }
  return out;
}
