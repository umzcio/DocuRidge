/**
 * Longest void reason, in characters, after trimming. The reason is stored in
 * `envelope.voidReason` and in the append-only `envelope.voided_by_sender`
 * audit event, neither of which can be edited or removed afterwards, and the
 * dashboard lists read both back on every render.
 */
export const VOID_REASON_MAX = 1000;

/** The reason a bulk void records when the form carries none. */
export const DEFAULT_BULK_VOID_REASON = 'Voided in bulk by sender';

/** The message every void path refuses an oversized reason with. */
export const VOID_REASON_TOO_LONG_MESSAGE = `Void reason must be at most ${VOID_REASON_MAX} characters.`;
