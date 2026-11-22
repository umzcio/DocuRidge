import type { Prisma } from '@prisma/client';

/**
 * Who uploaded a recipient attachment, as the audit chain records it.
 *
 * A recipient row changes hands in place (a reassignment, or a sender's
 * replacement: `rebindRecipient`), keeping its id, and a `FieldAttachment`
 * names only that row. Since 2026-11-22 a change of hands removes the row's
 * attachments in its own transaction, and each upload's event carries the
 * holder's email and name as `actorEmail` / `actorName`. An envelope already
 * open before then can still hold a file its previous holder uploaded; the
 * chain tells it apart: an upload recorded before the row's latest change
 * of hands was not the current holder's.
 *
 * No dependency beyond the client's audit table, so the signing page, the
 * signing commit and the seal share these readers.
 */

type Client = { auditEvent: Pick<Prisma.TransactionClient['auditEvent'], 'findFirst' | 'findMany'> };

/** The events that hand a recipient row to another person: its `actorRecipientId` is the row. */
function changesHands(e: { type: string; data: unknown }): boolean {
  if (e.type === 'recipient.reassigned') return true;
  if (e.type !== 'envelope.corrected') return false;
  const d = (typeof e.data === 'object' && e.data !== null ? e.data : {}) as Record<string, unknown>;
  return d.operation === 'replaceRecipient';
}

/** The `seq` of the latest event that handed this recipient row to another person; null if it never changed hands. */
export async function lastChangeOfHands(client: Client, envelopeId: string, recipientId: string): Promise<number | null> {
  const rebound = await client.auditEvent.findFirst({
    where: {
      envelopeId,
      actorRecipientId: recipientId,
      OR: [
        { type: 'recipient.reassigned' },
        { type: 'envelope.corrected', data: { path: ['operation'], equals: 'replaceRecipient' } },
      ],
    },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  });
  return rebound?.seq ?? null;
}

const uploadKey = (fieldId: unknown, sha256: unknown) => `${String(fieldId)}\u0000${String(sha256)}`;

/**
 * Of a recipient's stored attachments, the fields whose file the row's
 * current holder did not upload: the row changed hands, and no upload of
 * that file to that field is recorded since. Such a file is not the
 * holder's to submit, is not shown to them as uploaded, and is not sealed
 * as theirs. A row that never changed hands inherits nothing (and an upload
 * from before uploads were recorded is then still its holder's own).
 */
export async function inheritedAttachmentFields(
  client: Client,
  envelopeId: string,
  recipientId: string,
  attachments: ReadonlyArray<{ fieldId: string; sha256: string }>,
): Promise<Set<string>> {
  if (attachments.length === 0) return new Set();
  const since = await lastChangeOfHands(client, envelopeId, recipientId);
  if (since === null) return new Set();
  const uploads = await client.auditEvent.findMany({
    where: { envelopeId, type: 'recipient.attachment_uploaded', actorRecipientId: recipientId, seq: { gt: since } },
    select: { data: true },
  });
  const own = new Set(uploads.map((u) => {
    const d = (typeof u.data === 'object' && u.data !== null ? u.data : {}) as Record<string, unknown>;
    return uploadKey(d.fieldId, d.sha256);
  }));
  return new Set(attachments.filter((a) => !own.has(uploadKey(a.fieldId, a.sha256))).map((a) => a.fieldId));
}

/**
 * Who supplied the file `sha256` on field `fieldId`, from the chain (in
 * order): the latest upload of it to that field, by the holder its event
 * names (`actorName` / `actorEmail`, recorded since 2026-11-22); for an
 * earlier upload, the person the row was handed away from by the first
 * change of hands after it, if any. Null when the chain does not say, and
 * the row's current holder is then the uploader (no change of hands since).
 */
export function attachmentUploader(
  events: ReadonlyArray<{ type: string; actorRecipientId?: string | null; actorEmail?: string | null; actorName?: string | null; data?: unknown }>,
  fieldId: string,
  sha256: string,
): { name: string | null; email: string | null } | null {
  let upload = -1;
  for (const [i, e] of events.entries()) {
    if (e.type !== 'recipient.attachment_uploaded') continue;
    const d = (typeof e.data === 'object' && e.data !== null ? e.data : {}) as Record<string, unknown>;
    if (d.fieldId === fieldId && d.sha256 === sha256) upload = i;
  }
  if (upload < 0) return null;
  const event = events[upload]!;
  if (event.actorName || event.actorEmail) return { name: event.actorName ?? null, email: event.actorEmail ?? null };
  for (const e of events.slice(upload + 1)) {
    if (!e.actorRecipientId || e.actorRecipientId !== event.actorRecipientId || !changesHands({ type: e.type, data: e.data })) continue;
    const d = (typeof e.data === 'object' && e.data !== null ? e.data : {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === 'string' ? v : null);
    if (e.type === 'recipient.reassigned') return { name: text(d.fromName), email: text(d.fromEmail) };
    const from = (typeof d.from === 'object' && d.from !== null ? d.from : {}) as Record<string, unknown>;
    return { name: text(from.name), email: text(from.email) };
  }
  return null;
}
