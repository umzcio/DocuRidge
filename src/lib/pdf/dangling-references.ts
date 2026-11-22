/**
 * References to objects a document does not hold, written out as `null`.
 *
 * A PDF may refer to an object number nothing defines; every reader takes
 * such a reference for the null object (ISO 32000-1, 7.3.10). pdf-lib's
 * copier keeps one as it finds it: it hands the reference a fresh number in
 * the target document and assigns nothing to it. Left in a file we write,
 * that number stays free for someone else to define later, and what the
 * reference means would change with no byte of the object holding it
 * changing. The sealed-content digest saw exactly that: it writes the same
 * token for "no such object" whatever the number, so a sealed page's
 * reference to a missing XObject or soft mask could be bound, after sealing,
 * to a stream added at that number, with the digest still matching.
 *
 * So a document we are about to write has each such reference replaced by
 * the `null` it already meant. Nothing a viewer draws changes, and the
 * written file holds no reference that a later object could give a meaning.
 *
 * Worker-side: pdf-lib only.
 */
import { PDFArray, PDFDict, PDFDocument, PDFNull, PDFRef, PDFStream, type PDFObject } from 'pdf-lib';

/**
 * Replace every reference in `doc` that names no object of `doc` with
 * `null`, in every indirect object (dictionaries, arrays and stream
 * dictionaries, at any depth). Returns how many were replaced.
 *
 * Call it only once nothing in the document is still waiting to be
 * embedded (`await doc.flush()` first): pdf-lib gives a font, image or
 * embedded page its reference when it is asked for and its object only at
 * the next flush, and until then that reference names nothing either.
 */
export function nullDanglingReferences(doc: PDFDocument): number {
  const context = doc.context;
  const dangling = (value: PDFObject | undefined): boolean => value instanceof PDFRef && context.lookup(value) === undefined;
  let replaced = 0;
  const seen = new Set<PDFObject>();
  const stack: PDFObject[] = context.enumerateIndirectObjects().map(([, object]) => object);
  while (stack.length > 0) {
    const object = stack.pop()!;
    if (seen.has(object)) continue;
    seen.add(object);
    const dict = object instanceof PDFStream ? object.dict : object;
    if (dict instanceof PDFDict) {
      for (const [key, value] of dict.entries()) {
        if (dangling(value)) {
          dict.set(key, PDFNull);
          replaced += 1;
        } else if (value instanceof PDFDict || value instanceof PDFArray || value instanceof PDFStream) {
          stack.push(value);
        }
      }
    } else if (dict instanceof PDFArray) {
      for (let i = 0; i < dict.size(); i++) {
        const value = dict.get(i);
        if (dangling(value)) {
          dict.set(i, PDFNull);
          replaced += 1;
        } else if (value instanceof PDFDict || value instanceof PDFArray || value instanceof PDFStream) {
          stack.push(value);
        }
      }
    }
  }
  return replaced;
}
