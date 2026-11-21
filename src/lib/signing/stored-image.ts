/**
 * The one reader of an image value: a signature or initials image, a DRAWING
 * field's value, a STAMP's image, a user's saved default. Everything that
 * takes such a value apart (the check when it arrives, the seal's check of
 * what is stored, the seal's embedding, the pages and mails that show it)
 * goes through `readImageValue`, so no two of them can read one value as
 * different bytes.
 *
 * That happened: a drawing posted as `data:image/jpeg;base64,<a PNG>` had its
 * prefix removed for the check, was stored as posted, and was then read by
 * the seal with a pattern that knew only the PNG prefix. The seal saw the
 * whole string as base64, found no image, and failed, on every retry: any
 * signer with a DRAWING field could make an envelope that never seals.
 *
 * A value is base64, optionally wrapped in white space, optionally after a
 * `data:image/png;base64,` or `data:image/jpeg;base64,` prefix. The prefix
 * says nothing about what the bytes are; the bytes do (`format`). The normal
 * form of a value, which is what gets stored, is its base64 alone with no
 * white space (`base64`), or for a DRAWING value that after the PNG prefix
 * (`imageDataUrl`).
 *
 * No dependencies; safe to import anywhere on the server.
 */

export type StoredImageFormat = 'png' | 'jpeg';

export type ImageValue =
  | {
      ok: true;
      /** The decoded file. */
      bytes: Buffer;
      /** The file's base64, canonical, with no prefix and no white space: the normal form. */
      base64: string;
      /** What the bytes are, by their first bytes; undefined for neither. */
      format: StoredImageFormat | undefined;
    }
  | { ok: false; reason: 'empty' | 'not_base64' | 'too_long' };

const PREFIX = /^data:image\/(?:png|jpeg);base64,/;
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/** The format of image bytes, from their first bytes. */
export function imageFormatOf(bytes: Uint8Array): StoredImageFormat | undefined {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 8));
  if (buf.length >= 8 && buf.equals(PNG_MAGIC)) return 'png';
  if (buf.length >= 3 && buf.subarray(0, 3).equals(JPEG_MAGIC)) return 'jpeg';
  return undefined;
}

/**
 * Read an image value. `maxLength`: the longest the value may be as it
 * arrived (prefix and white space included); a longer one is refused before
 * anything walks it.
 */
export function readImageValue(value: string | null | undefined, maxLength = Infinity): ImageValue {
  if (typeof value !== 'string' || value.length === 0) return { ok: false, reason: 'empty' };
  if (value.length > maxLength) return { ok: false, reason: 'too_long' };
  const prefix = PREFIX.exec(value);
  const cleaned = (prefix ? value.slice(prefix[0].length) : value).replace(/\s+/g, '');
  if (cleaned.length === 0) return { ok: false, reason: 'empty' };
  if (!BASE64_SHAPE.test(cleaned) || cleaned.length % 4 !== 0) return { ok: false, reason: 'not_base64' };
  const bytes = Buffer.from(cleaned, 'base64');
  // Node's decoder tolerates some non-canonical input; the round trip
  // catches what the shape check did not.
  if (bytes.toString('base64') !== cleaned) return { ok: false, reason: 'not_base64' };
  if (bytes.length === 0) return { ok: false, reason: 'empty' };
  return { ok: true, bytes, base64: cleaned, format: imageFormatOf(bytes) };
}

/** A data URL for showing an image value in a page or a mail, or null for a value that holds no PNG or JPEG. */
export function imageDataUrl(value: string | null | undefined): string | null {
  const read = readImageValue(value);
  return read.ok && read.format ? `data:image/${read.format};base64,${read.base64}` : null;
}
