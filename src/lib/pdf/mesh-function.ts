/**
 * A mesh shading (/ShadingType 4 to 7) with a /Function: which stretch of
 * the function's input each of its figures covers, and how far the
 * function is from a straight line over that stretch (colour-check.ts
 * holds every such mesh to it).
 *
 * With a function, a vertex carries one number, the function's input, and
 * the two viewers make colours of it at different moments. pdf.js runs the
 * function once for each vertex and shades a triangle, or a patch, between
 * the colours it got. PDFium shades between the inputs and runs the
 * function for every pixel, as the specification has it. Where the
 * function is a straight line between the vertices' inputs the two are one
 * picture. Where it is not, they are two: a function that is white at 0
 * and at 1 and black at a half, over a triangle whose vertices are all 0
 * or 1, is white on the signing page and has a black bar through it in
 * Chrome, with no jump anywhere in the function. Seen with pdf.js 4.10.38
 * in Chromium and PDFium (pypdfium2) for all four types.
 *
 * So the mesh's data is read here, as both viewers read it, for the
 * inputs of each figure: a triangle's three vertices (type 4, by its
 * flags), the four vertices of each cell of a lattice (type 5), a patch's
 * four corners (types 6 and 7, by its flags). The data must be whole, as
 * each viewer makes something else of what is not. A triangle flagged 3
 * stops pdf.js, which then paints none of the mesh, and is a triangle to
 * PDFium; a vertex cut short at the end is one more vertex to pdf.js and
 * none to PDFium; a lattice's vertices that do not fill whole bytes are
 * read end to end by pdf.js and each from a new byte by PDFium (all three
 * seen). Held to the same without having been seen to part them: a first
 * triangle or patch that is not a new one, a last triangle short of three
 * vertices, and patches that do not fill whole bytes, whose last byte's
 * spare bits pdf.js would start another patch in.
 *
 * Worker-side and pure: no imports.
 */

/** How a mesh's stream is laid out, from its dictionary. */
export interface MeshLayout {
  type: 4 | 5 | 6 | 7;
  bitsPerCoordinate: number;
  bitsPerComponent: number;
  /** Not read for a lattice, whose vertices carry no flag. */
  bitsPerFlag: number;
  /** A lattice's vertices to a row. */
  verticesPerRow: number;
}

/** The most figures of one mesh whose stretches are worked out; a mesh with more is refused. */
const MAX_MESH_FIGURES = 2_000_000;

/**
 * The stretch of its function's input that each figure of a mesh covers:
 * the least and the greatest of its vertices' values, as the stream holds
 * them (whole numbers of /BitsPerComponent bits), each distinct pair once,
 * packed as `least * 65536 + greatest`. Or, as a string, why the data is
 * not one both viewers read to the same figures (see the module comment).
 * For a mesh with a function, whose vertices carry one value each.
 */
export function meshFigureStretches(data: Uint8Array, layout: MeshLayout): Set<number> | string {
  const { type, bitsPerCoordinate: coordinate, bitsPerComponent: component, bitsPerFlag: flag } = layout;
  const total = data.length * 8;
  let at = 0;
  /** `count` bits from the stream, high bit first; NaN past its end. */
  const bits = (count: number): number => {
    if (at + count > total) {
      at = total + 1;
      return NaN;
    }
    let value = 0;
    for (let left = count; left > 0;) {
      const room = 8 - (at & 7);
      const take = Math.min(room, left);
      value = value * 2 ** take + ((data[at >> 3]! >> (room - take)) & (2 ** take - 1));
      at += take;
      left -= take;
    }
    return value;
  };
  const stretches = new Set<number>();
  let figures = 0;
  const note = (...values: number[]): boolean => {
    stretches.add(Math.min(...values) * 65536 + Math.max(...values));
    return ++figures <= MAX_MESH_FIGURES;
  };
  const tooMany = 'more figures than are followed';
  const cutShort = 'data that ends inside a vertex or a patch';

  if (type === 4) {
    // Each vertex starts on a byte, in both viewers.
    const size = Math.ceil((flag + 2 * coordinate + component) / 8) * 8;
    if (total % size !== 0) return cutShort;
    const triangle: number[] = [];
    let wanted = 0;
    while (at < total) {
      const start = at;
      const f = bits(flag);
      bits(coordinate);
      bits(coordinate);
      const value = bits(component);
      at = start + size;
      if (wanted === 0) {
        // The flag of a triangle's first vertex says how it is made; the next two of a new one have flags neither reads.
        if (f > 2 || (f !== 0 && triangle.length < 3)) return 'a flag that is not 0, 1 or 2, or a first triangle that is not a new one';
        if (f === 0) {
          triangle.length = 0;
          wanted = 3;
        } else {
          if (f === 1) triangle.shift();
          else triangle.splice(1, 1);
          wanted = 1;
        }
      }
      triangle.push(value);
      if (--wanted === 0 && !note(...triangle)) return tooMany;
    }
    return wanted === 0 ? stretches : 'a triangle with fewer than three vertices';
  }

  if (type === 5) {
    // PDFium starts each vertex on a byte and pdf.js does not (colour-check.ts refuses that of every lattice).
    const size = 2 * coordinate + component;
    if (size % 8 !== 0) return 'vertices that do not fill whole bytes';
    if (total % size !== 0) return cutShort;
    const perRow = layout.verticesPerRow;
    let above: number[] = [];
    for (let row = 0; at < total; row++) {
      const values: number[] = [];
      // A last row cut short is read by neither.
      if (total - at < perRow * size) break;
      for (let i = 0; i < perRow; i++) {
        bits(coordinate);
        bits(coordinate);
        values.push(bits(component));
      }
      for (let i = 0; row > 0 && i + 1 < perRow; i++) {
        if (!note(above[i]!, above[i + 1]!, values[i]!, values[i + 1]!)) return tooMany;
      }
      above = values;
    }
    return stretches;
  }

  // A Coons patch (12 points) or a tensor one (16), or 8 and 12 where it
  // shares an edge with the patch before; four corner values, or two.
  const points = type === 6 ? [12, 8] : [16, 12];
  const sizes = points.map((count, shared) => flag + 2 * coordinate * count + component * (shared ? 2 : 4));
  // Neither size may leave spare bits in the last byte, which pdf.js would read another patch from.
  if (sizes.some((size) => size % 8 !== 0)) return 'patches that do not fill whole bytes';
  // The corners, as pdf.js keeps them from patch to patch (`_decodeType6Shading`).
  let corners: number[] = [];
  while (at < total) {
    const f = bits(flag);
    if (!(f <= 3) || (f !== 0 && corners.length < 4)) return 'a flag that is not 0 to 3, or a first patch that is not a new one';
    for (let i = 0, count = points[f === 0 ? 0 : 1]!; i < 2 * count; i++) bits(coordinate);
    const fresh = Array.from({ length: f === 0 ? 4 : 2 }, () => bits(component));
    if (at > total) return cutShort;
    const [c0, c1, c2, c3] = corners as [number, number, number, number];
    corners = f === 0 ? [fresh[0]!, fresh[3]!, fresh[1]!, fresh[2]!]
      : f === 1 ? [c2, fresh[1]!, c3, fresh[0]!]
        : f === 2 ? [c3, fresh[1]!, c1, fresh[0]!]
          : [c1, fresh[1]!, c0, fresh[0]!];
    if (!note(...corners)) return tooMany;
  }
  return stretches;
}

/**
 * How far a function is from the straight line between its results at the
 * two ends of the stretch `from` to `to`, at the worst of the inputs
 * `knots` holds in between: the largest difference on any result.
 * `knots` are inputs in order between which the function is as good as
 * straight, and `at` gives its results at an input (undefined where they
 * are not worked out, for which this gives Infinity). With `level`, how
 * far it is from its results at `from` instead, the far end included: for
 * a colour space in which a straight line of results is no straight line
 * of colours.
 */
export function bendOver(
  from: number, to: number, knots: readonly number[], at: (input: number) => readonly number[] | undefined, level = false,
): number {
  const [first, end] = [at(from), at(to)];
  if (!first || !end || first.length !== end.length) return Infinity;
  if (!(to > from)) return 0;
  const last = level ? first : end;
  let bend = level ? Math.max(...first.map((value, j) => Math.abs(end[j]! - value))) : 0;
  if (Number.isNaN(bend)) return Infinity;
  // The first knot past `from`, by halving.
  let low = 0;
  let high = knots.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (knots[middle]! > from) high = middle;
    else low = middle + 1;
  }
  for (let i = low; i < knots.length && knots[i]! < to; i++) {
    const results = at(knots[i]!);
    if (!results || results.length !== first.length) return Infinity;
    const share = (knots[i]! - from) / (to - from);
    for (let j = 0; j < first.length; j++) {
      const off = Math.abs(results[j]! - (first[j]! + share * (last[j]! - first[j]!)));
      if (Number.isNaN(off)) return Infinity;
      if (off > bend) bend = off;
    }
  }
  return bend;
}
