/**
 * Ceilings on the text a signing-link action reads from its form, checked
 * from each value's length alone before anything parses, trims, splits,
 * matches or verifies it.
 *
 * The signing page's path is allowed a large body (net/body-limits.ts:
 * room for a submission's images or an attachment) on the shape of its
 * token alone, so without these every text field of every signing action
 * could be tens of MiB for a caller who holds no link at all, and zod's
 * `.max()` does not stop the `.refine()`, `.trim()` or `.email()` after it
 * from walking the whole value. Each ceiling here is its own figure, not
 * the path's body limit, and at least what the field's own validation
 * accepts, so a request a person could make is never refused by it.
 *
 * Server-only.
 */

import { MAX_FIELD_VALUE_LENGTH } from '../fields/pattern';
import { getSealImageByteLimit, maxImageBase64Length } from './signature-image';

/**
 * The longest signing token read: a compact JWS of the shape the body
 * limits look for (`SIGNING_TOKEN_SHAPE`, net/body-limits.ts) is at most
 * 1,272 characters, and the ones signing/token.ts mints about 300.
 */
export const SIGNING_TOKEN_MAX_LENGTH = 2048;

/**
 * The longest image value read as posted: the longest base64 an image file
 * may take (`maxImageBase64Length`), with room for a `data:` prefix.
 */
export function signingImageValueMaxLength(): number {
  return maxImageBase64Length() + 64;
}

/**
 * The longest `fieldValues` read at all, before the signing link is checked:
 * every image the submission may hold (SEAL_MAX_IMAGE_BYTES, which
 * checkImageSet holds them to together) and 4 MiB of text. Once the link is
 * checked it is held to what the recipient's own fields can carry
 * (`fieldValuesMaxLength`), which is far less for any ordinary document.
 */
export function fieldValuesAbsoluteMaxLength(): number {
  return getSealImageByteLimit() + 4 * 1024 * 1024;
}

/**
 * Per value in the posted JSON: its key and quotes, colon and comma. Keys
 * are this recipient's own field ids, counted by their real length.
 */
const ENTRY_FRAMING = 8;
/**
 * The JSON of a text value is at most six times its length (a character
 * written as `\uXXXX`), so a value the submission would accept
 * (MAX_FIELD_VALUE_LENGTH) is never refused here for how it was written.
 */
const TEXT_ENTRY_MAX = MAX_FIELD_VALUE_LENGTH * 6;

/**
 * The longest `fieldValues` JSON this recipient's own fields can carry: for
 * each text field its longest value as JSON, and for each DRAWING field its
 * longest image (all the drawings together no more than the submission's
 * image budget), with a little room for white space. Anything longer holds
 * values for fields that are not this recipient's, or values no field
 * accepts, and is refused before it is parsed.
 */
export function fieldValuesMaxLength(ownFields: ReadonlyArray<{ id: string; type: string }>): number {
  const imageMax = signingImageValueMaxLength();
  let text = 0;
  let drawings = 0;
  let framing = 1024;
  for (const f of ownFields) {
    framing += f.id.length + ENTRY_FRAMING;
    if (f.type === 'DRAWING') drawings += imageMax;
    else text += TEXT_ENTRY_MAX;
  }
  return framing + text + Math.min(drawings, getSealImageByteLimit() + 64 * ownFields.length);
}

/**
 * The named text fields of `formData`, each held to its ceiling: a value is
 * undefined when the field is absent. Null when any is longer than its
 * ceiling or is not text (a file where text belongs): refuse the request
 * without reading further. Only lengths are looked at, so the answer costs
 * the same however large the values.
 */
export function boundedFormTexts<K extends string>(
  formData: FormData,
  ceilings: Readonly<Record<K, number>>,
): Record<K, string | undefined> | null {
  const out = {} as Record<K, string | undefined>;
  for (const name of Object.keys(ceilings) as K[]) {
    const value = formData.get(name);
    if (value === null) {
      out[name] = undefined;
      continue;
    }
    if (typeof value !== 'string' || value.length > ceilings[name]) return null;
    out[name] = value;
  }
  return out;
}

/**
 * A parsed `fieldValues` as the submission needs it: a plain object of
 * strings, with no more keys than the recipient has fields and every key
 * one of them. Checked key by key, stopping at the first that fails, so
 * nothing is built or collected per entry.
 */
export function ownFieldValues(
  parsed: unknown,
  ownFieldIds: ReadonlySet<string>,
): { ok: true; values: Record<string, string> } | { ok: false; reason: 'shape' | 'foreign' } {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'shape' };
  const record = parsed as Record<string, unknown>;
  const values: Record<string, string> = {};
  let keys = 0;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (++keys > ownFieldIds.size || !ownFieldIds.has(key)) return { ok: false, reason: 'foreign' };
    const value = record[key];
    if (typeof value !== 'string') return { ok: false, reason: 'shape' };
    values[key] = value;
  }
  return { ok: true, values };
}
