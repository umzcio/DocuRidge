/**
 * Checking the STAMP images a builder Save/Send carries, without letting the
 * request choose how much work that is: the set is bounded from cheap facts
 * (stored bytes, identical images once, headers and declared pixels), and
 * only then is each distinct PNG decompressed, in the PDF worker, never in
 * this process. The order and the reasons are in signing/image-set.ts, which
 * does the work; this module adds what is a stamp's own: the declared MIME
 * type, and the texts a sender is shown. The caller has already capped the
 * number of fields.
 */

import { checkImageSet } from '../signing/image-set';

export const STAMP_UNREADABLE_MESSAGE = 'Stamp image could not be read, or does not match its declared file type.';
export const STAMPS_TOO_LARGE_MESSAGE =
  'The stamp images on this envelope are too large to seal together. Use fewer or smaller stamp images.';

export type StampCheck =
  | { ok: true }
  /** `field`: the index of the first field carrying the image at fault, when it is one image's. */
  | { ok: false; reason: 'unreadable'; field: number | null; message: string }
  | { ok: false; reason: 'too_large'; message: string }
  /** The worker had no slot, or cannot start: nothing was decided about the images. */
  | { ok: false; reason: 'busy' };

export interface StampField {
  stampImageBase64?: string;
  stampMimeType?: 'image/png' | 'image/jpeg';
}

export async function checkStampImages(
  fields: ReadonlyArray<StampField>,
  /** Whose request this is (the user): one caller's images are inspected one request at a time. */
  caller: string,
): Promise<StampCheck> {
  const unreadable = (field: number | null): StampCheck => ({
    ok: false,
    reason: 'unreadable',
    field,
    message: STAMP_UNREADABLE_MESSAGE,
  });
  const checked = await checkImageSet(
    fields.map((f) => f.stampImageBase64),
    ['png', 'jpeg'],
    caller,
  );
  if (!checked.ok) {
    if (checked.reason === 'busy') return { ok: false, reason: 'busy' };
    if (checked.reason === 'too_large') return { ok: false, reason: 'too_large', message: STAMPS_TOO_LARGE_MESSAGE };
    return unreadable(checked.index);
  }
  // The declared MIME comes from the browser's `File.type` and is not
  // trustworthy: it must name what the bytes are, so a JPEG labelled
  // image/png (or vice versa) can't reach the sealer's mime-keyed branch.
  for (let i = 0; i < fields.length; i++) {
    const format = checked.formats[i];
    if (format && format !== (fields[i]!.stampMimeType === 'image/jpeg' ? 'jpeg' : 'png')) return unreadable(i);
  }
  return { ok: true };
}
