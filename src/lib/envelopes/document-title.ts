/**
 * The longest name a document in an envelope (`EnvelopeItem.title`) may
 * have. The builder sends the file's own name, and file systems hold a name
 * to 255 units (UTF-16 on Windows and macOS, bytes on Linux), so every file a
 * sender can pick fits. The name is read with the envelope on its page, its
 * document route, the signing page and the API, so an unbounded one was work
 * and memory on every such request.
 *
 * Counted in characters (code points), as Postgres's `char_length` counts
 * them: the column has a CHECK of the same length (migration
 * 20261206000000_envelope_item_title_length), which also holds every writer
 * that copies a stored name (clone, templates).
 */
export const MAX_DOCUMENT_TITLE_LENGTH = 255;

export const DOCUMENT_TITLE_TOO_LONG_MESSAGE =
  `A document name can be at most ${MAX_DOCUMENT_TITLE_LENGTH} characters. Rename the file and add it again.`;

/**
 * Whether `title` has more than MAX_DOCUMENT_TITLE_LENGTH characters. Decided
 * from its length alone when that settles it (a character is one or two
 * UTF-16 units), so a long string costs nothing to refuse.
 */
export function documentTitleTooLong(title: string): boolean {
  if (title.length <= MAX_DOCUMENT_TITLE_LENGTH) return false;
  if (title.length > 2 * MAX_DOCUMENT_TITLE_LENGTH) return true;
  let characters = 0;
  for (const _ of title) {
    if (++characters > MAX_DOCUMENT_TITLE_LENGTH) return true;
  }
  return false;
}
