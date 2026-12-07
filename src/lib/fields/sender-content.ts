/**
 * What the seal draws for whom, beyond which fields the field rules show
 * (visibility.ts).
 *
 * Each signing page shows the signer their own fields, and since this
 * release (`SENDER_CONTENT_VERSION`) also the sender's content placed for
 * every other recipient who signs: a NOTE's text, a STAMP's image, a LINE,
 * and the text of a read-only field with a default (`isSenderContent`),
 * all fixed when the envelope is sent. A signer's own entries (values they
 * type or pick, their marks, their name and email) are theirs alone, and
 * the seal draws them for the recipient who gave them.
 *
 * So the seal draws (`undrawnFieldIds` lists the rest):
 *  - only the fields of a recipient who signed. A recipient who never signs
 *    (CC, VIEWER), one routing skipped, and a field whose recipient is not
 *    on the envelope at all took no signing turn: nobody signed for what
 *    such a field holds, and no signer was shown it, so it draws nothing,
 *    whatever the sender placed there (it still gives the conditions and
 *    formulas that name it their values);
 *  - a field of sender content only where every other recipient who signed
 *    was shown it: their `recipient.signed` event records
 *    SENDER_CONTENT_VERSION (`senderContent`). A signing recorded before was
 *    shown its own fields only, so on an envelope one of them signed, the
 *    sender's content placed for anyone else draws nothing.
 *
 * Pure and dependency-light: the signing page and the seal's parent import it.
 */
import { fieldDefault, fieldReadOnly } from './defaults';

/** Recorded in `recipient.signed` (`senderContent`): the signing page showed the sender's content of every recipient who signs. */
export const SENDER_CONTENT_VERSION = 1;

/** Annotations only the sender writes: what they hold is in the field's meta, fixed at send. */
export const SENDER_ANNOTATION_TYPES: ReadonlySet<string> = new Set(['NOTE', 'STAMP', 'LINE']);

/** Whether the seal draws what the sender fixed for this field, not what its recipient gave: an annotation, or a read-only field's default. */
export function isSenderContent(field: { type: string; meta?: unknown; defaultValue?: string | null }): boolean {
  if (SENDER_ANNOTATION_TYPES.has(field.type)) return true;
  return fieldReadOnly(field.type, field.meta, field.defaultValue) && fieldDefault(field.type, field.defaultValue) !== undefined;
}

/** The recipients of these events whose signing page showed them every signing recipient's sender content. */
export function signersShownSenderContent(
  events: Iterable<{ type: string; actorRecipientId?: string | null; data?: unknown }>,
): Set<string> {
  const shown = new Set<string>();
  for (const e of events) {
    if (e.type !== 'recipient.signed' || !e.actorRecipientId) continue;
    const marker = e.data && typeof e.data === 'object' ? (e.data as { senderContent?: unknown }).senderContent : undefined;
    if (marker === SENDER_CONTENT_VERSION) shown.add(e.actorRecipientId);
  }
  return shown;
}

/** The ids of these fields the seal draws nothing for (module comment). */
export function undrawnFieldIds(args: {
  recipients: ReadonlyArray<{ id: string; signingStatus: string }>;
  fields: ReadonlyArray<{ id: string; type: string; recipientId: string; meta?: unknown; defaultValue?: string | null }>;
  events: Iterable<{ type: string; actorRecipientId?: string | null; data?: unknown }>;
}): Set<string> {
  const signed = new Set(args.recipients.filter((r) => r.signingStatus === 'SIGNED').map((r) => r.id));
  const shown = signersShownSenderContent(args.events);
  const notShown = [...signed].filter((id) => !shown.has(id));
  const undrawn = new Set<string>();
  for (const f of args.fields) {
    if (!signed.has(f.recipientId)) undrawn.add(f.id);
    else if (isSenderContent(f) && notShown.some((id) => id !== f.recipientId)) undrawn.add(f.id);
  }
  return undrawn;
}
