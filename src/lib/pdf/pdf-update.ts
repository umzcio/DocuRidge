/**
 * An incremental update appended to a canonical copy, for what pdf.js is
 * given to read in the copy's place while it is checked
 * (pdfjs-content-check.ts stubs the images, pdfjs-font-check.ts adds a
 * page that names the fonts). Never for bytes that are stored or served:
 * those stay exactly what canonicalization wrote.
 *
 * Worker-side: pdf-lib types only. No prisma, env, crypto, audit or logger
 * imports, and no file reads.
 */

import type { PDFRef } from 'pdf-lib';

export const latin1 = (text: string) => Buffer.from(text, 'latin1');

/** One object of an update: its reference, and what goes between `obj` and `endobj`. */
export interface UpdateObject {
  ref: PDFRef;
  body: Uint8Array[];
}

/**
 * `bytes` with `objects` appended as an incremental update: each defines,
 * or redefines, its object, and every other object is read from the file
 * as it is. pdf-lib writes a classic cross-reference table and a final
 * `startxref`, which the update's table chains to with /Prev (an update
 * this function wrote ends the same way, so one can follow another).
 * `size` is the trailer's /Size (one more than the highest object number),
 * `root` its /Root. Undefined when the file does not end in such a
 * `startxref`: no update can be written then.
 */
export function withIncrementalUpdate(
  bytes: Uint8Array, objects: readonly UpdateObject[], trailer: { size: number; root: PDFRef },
): Uint8Array | undefined {
  const tail = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).subarray(-64).toString('latin1');
  const startxref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (!startxref) return undefined;
  const parts: Uint8Array[] = [bytes, latin1('\n')];
  let offset = bytes.length + 1;
  let xref = 'xref\n';
  for (const { ref, body } of [...objects].sort((a, b) => a.ref.objectNumber - b.ref.objectNumber)) {
    const object = [latin1(`${ref.objectNumber} ${ref.generationNumber} obj\n`), ...body, latin1('\nendobj\n')];
    xref += `${ref.objectNumber} 1\n${String(offset).padStart(10, '0')} ${String(ref.generationNumber).padStart(5, '0')} n \n`;
    parts.push(...object);
    offset += object.reduce((length, part) => length + part.length, 0);
  }
  xref += `trailer\n<< /Size ${trailer.size} /Root ${trailer.root.toString()} /Prev ${startxref[1]} >>\nstartxref\n${offset}\n%%EOF\n`;
  parts.push(latin1(xref));
  // pdf.js takes a plain Uint8Array only.
  return new Uint8Array(Buffer.concat(parts));
}
