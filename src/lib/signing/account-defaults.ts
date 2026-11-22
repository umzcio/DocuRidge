import type { User } from '@prisma/client';
import { checkEmbeddableImageHeader } from './signature-image';

type DefaultsUser = Pick<
  User,
  | 'email' | 'jobTitle' | 'phone' | 'address' | 'company'
  | 'defaultSignaturePngBase64' | 'defaultTypedSignature'
  | 'defaultInitialsPngBase64' | 'defaultTypedInitials'
>;

/** A saved signature or initials as a page is given it. */
export interface SavedMark {
  /** A `data:image/png` URL of the saved image, for an `<img>` and for posting back; null when there is none to use. */
  imageSrc: string | null;
  typed: string | null;
}

export interface RecipientAccountDefaults {
  jobTitle: string | null;
  phone: string | null;
  address: string | null;
  company: string | null;
  signature: SavedMark;
  initials: SavedMark;
}

/**
 * A user's saved default image as a page may show it: read by the one
 * reader of image values (stored-image.ts, through the check a posted
 * signature gets from its header), never by gluing a prefix onto the stored
 * column. A default saved since the image checks is bare base64 of a plain
 * PNG; one saved before them was stored as it arrived (with a `data:`
 * prefix, or not a PNG at all), and with a prefix glued on it showed as a
 * broken image.
 *
 * `unusable`: something is stored, and it is not a PNG a signature may be
 * (by its header: nothing is decompressed here). It is not shown and not
 * pre-filled, and the settings page says so, with the way to replace it.
 */
export function savedMarkImage(stored: string | null | undefined): { src: string | null; unusable: boolean } {
  if (!stored) return { src: null, unusable: false };
  const check = checkEmbeddableImageHeader(stored, ['png']);
  return check.ok && check.base64 ? { src: `data:image/png;base64,${check.base64}`, unusable: false } : { src: null, unusable: true };
}

/**
 * Profile fields and saved marks to pre-fill a signing ceremony with. A
 * signing token only proves someone holds the link, so account data is
 * released only to a dashboard session that belongs to the recipient —
 * never by matching the recipient's email alone.
 */
export function accountDefaultsForRecipient(
  dashSession: { user: DefaultsUser } | null,
  recipientEmail: string,
): RecipientAccountDefaults | null {
  const user = dashSession?.user;
  if (!user || user.email.toLowerCase() !== recipientEmail.toLowerCase()) return null;
  return {
    jobTitle: user.jobTitle ?? null,
    phone: user.phone ?? null,
    address: user.address ?? null,
    company: user.company ?? null,
    signature: { imageSrc: savedMarkImage(user.defaultSignaturePngBase64).src, typed: user.defaultTypedSignature ?? null },
    initials: { imageSrc: savedMarkImage(user.defaultInitialsPngBase64).src, typed: user.defaultTypedInitials ?? null },
  };
}
