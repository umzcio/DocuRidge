/**
 * The one check for an address a sender types or uploads for somebody else:
 * bulk-send rows, forward recipients, corrections, API recipients.
 *
 * It answers exactly as the pattern `^[^\s@]+@[^\s@]+\.[^\s@]+$` these call
 * sites used to carry, but that pattern backtracks: its domain part and its
 * last part both match dots, so `a@` followed by n dots and a space costs n²
 * steps (5 s of the only event loop at 80 KB, hours at a megabyte). Here the
 * length is checked before anything reads the value, and the rest is a fixed
 * number of single passes, so the cost is bounded by EMAIL_ADDRESS_MAX
 * whatever the caller's own schema did or did not refuse first (a zod
 * `.max()` does not stop a later `.refine()` from running).
 *
 * Client-safe: no imports.
 */

/** Longest address accepted, in UTF-16 code units: the 64 + 1 + 255 of RFC 3696, the bound the other schemas use. */
export const EMAIL_ADDRESS_MAX = 320;

export const EMAIL_ADDRESS_TOO_LONG_MESSAGE = `An email address can be at most ${EMAIL_ADDRESS_MAX} characters.`;

const WHITESPACE = /\s/;

/**
 * `value` (already trimmed by the caller) is one address: at most
 * EMAIL_ADDRESS_MAX long, no whitespace, exactly one `@` with text before
 * it, and after it a domain holding a dot that is neither its first nor its
 * last character.
 */
export function isEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > EMAIL_ADDRESS_MAX) return false;
  if (WHITESPACE.test(value)) return false;
  const at = value.indexOf('@');
  if (at < 1 || value.indexOf('@', at + 1) !== -1) return false;
  // The domain starts at at + 1; a dot at its second character or later, and not at the very end.
  const dot = value.indexOf('.', at + 2);
  return dot !== -1 && dot < value.length - 1;
}
