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

import { checkImageSet, storedImageValue, type ImageSetCaller } from '../signing/image-set';

export const STAMP_UNREADABLE_MESSAGE = 'Stamp image could not be read, or does not match its declared file type.';
/**
 * Every field keeps its own copy of its stamp, and the copies are counted
 * together (SEAL_MAX_IMAGE_BYTES): the person is told both ways out.
 */
export const STAMPS_TOO_LARGE_MESSAGE =
  'The stamp images on this envelope take too much room together (each field keeps its own copy). Use a stamp with smaller pixel dimensions, or put it on fewer fields.';
/**
 * One stamp over the limit for one image in the form it is stored in: a PNG
 * of its pixels, which for a photograph is about six times its JPEG's size.
 * A smaller file of the same dimensions (more JPEG compression) does not
 * help; fewer pixels do.
 */
export const STAMP_TOO_LARGE_MESSAGE =
  'Stamp image is too large once stored without loss, as a PNG of its pixels. Use an image with smaller pixel dimensions: a photograph of about 2000 x 1500 pixels or less fits.';

export type StampCheck =
  /**
   * `stamps[i]`: what to store for field `i`'s stamp (undefined for a field
   * without one): the image in normal form and the MIME type its bytes are.
   * The field's own values, as they arrived, are not stored.
   */
  | { ok: true; stamps: Array<Required<StampField> | undefined> }
  /** `field`: the index of the first field carrying the image at fault, when it is one image's. */
  | { ok: false; reason: 'unreadable'; field: number | null; message: string }
  /** `field`: the index of the first field carrying the image that is too large, when it is one image's. */
  | { ok: false; reason: 'too_large'; field: number | null; message: string }
  /** The worker had no slot, or cannot start: nothing was decided about the images. */
  | { ok: false; reason: 'busy' };

export interface StampField {
  stampImageBase64?: string;
  stampMimeType?: 'image/png' | 'image/jpeg';
}

export async function checkStampImages(
  fields: ReadonlyArray<StampField>,
  /** Whose request this is (the user, and its organisation): one caller's images are inspected one request at a time. */
  caller: ImageSetCaller,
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
    if (checked.reason === 'too_large') {
      return checked.over === 'image'
        ? { ok: false, reason: 'too_large', field: checked.index, message: STAMP_TOO_LARGE_MESSAGE }
        : { ok: false, reason: 'too_large', field: null, message: STAMPS_TOO_LARGE_MESSAGE };
    }
    return unreadable(checked.index);
  }
  // The declared MIME comes from the browser's `File.type` and is not
  // trustworthy: it must name what the bytes are, so a JPEG labelled
  // image/png (or vice versa) can't reach the sealer's mime-keyed branch.
  const stamps: Array<Required<StampField> | undefined> = new Array(fields.length);
  for (let i = 0; i < fields.length; i++) {
    const format = checked.formats[i];
    const base64 = checked.stored[i];
    if (!format || !base64) continue;
    if (format !== (fields[i]!.stampMimeType === 'image/jpeg' ? 'jpeg' : 'png')) return unreadable(i);
    const value = storedImageValue(base64, 'bare');
    if (value === null) return unreadable(i);
    // Stored as the PNG the check made of it, whatever arrived.
    stamps[i] = { stampImageBase64: value, stampMimeType: 'image/png' };
  }
  return { ok: true, stamps };
}
