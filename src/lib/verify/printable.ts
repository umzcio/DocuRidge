/**
 * Text taken from a PDF under test, made safe to print to a terminal or to
 * put in a message: every character a terminal or a text renderer acts on
 * rather than shows is written as a visible `\uXXXX` escape. That is the C0
 * controls (ESC starts the sequences that clear the screen, move the
 * cursor or conceal text), DEL, the C1 controls (U+009B is a one-byte CSI
 * to some terminals), the line and paragraph separators, and the
 * directional marks and overrides (U+061C, U+200E, U+200F, U+202A to
 * U+202E, U+2066 to U+2069), which reorder what a line appears to say.
 * A forged manifest could otherwise redraw the verifier's verdict.
 *
 * Everything else is kept as it is, backslashes included, so applying it
 * twice changes nothing more. Imports nothing.
 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function printable(value: unknown): string {
  return String(value).replace(UNPRINTABLE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
