import type { Prisma } from '@prisma/client';
import {
  ACTIONABLE_ROLES,
  LAYOUT_EVENTS,
  chainBindings,
  envelopeLayout,
  signingBinding,
  stampedField,
  storedValueDigest,
  type EnvelopeLayout,
  type SigningBinding,
} from '../audit/binding';
import { lockEnvelopeChain } from '../audit/envelope';

/**
 * What the chain records about a recipient at the moment they sign or are
 * skipped (audit/binding.ts), computed from the rows as they are stored:
 * read back inside the transaction that wrote them, after its writes, so the
 * digests are of what the seal will later read, not of what was posted.
 */
export async function recipientBindingInTx(
  tx: Prisma.TransactionClient,
  recipientId: string,
): Promise<{ bound: SigningBinding; valueSha256: Map<string, string | null> }> {
  const recipient = await tx.recipient.findUnique({
    where: { id: recipientId },
    select: { name: true, email: true, signingStatus: true, signedAt: true },
  });
  if (!recipient) throw new Error('Recipient not found');
  const fields = await tx.field.findMany({
    where: { recipientId },
    select: {
      id: true, type: true, envelopeItemId: true, page: true, x: true, y: true, w: true, h: true,
      value: true, meta: true, required: true,
      attachment: { select: { filename: true, sha256: true, sizeBytes: true } },
    },
  });
  const signatures = await tx.signature.findMany({
    where: { recipientId },
    select: { fieldId: true, imagePngBase64: true, typedSignature: true },
  });
  return {
    bound: signingBinding({
      name: recipient.name,
      email: recipient.email,
      signedAt: recipient.signingStatus === 'SIGNED' ? recipient.signedAt : null,
      fields: fields.map(stampedField),
      signatures,
    }),
    valueSha256: new Map(fields.map((f) => [f.id, storedValueDigest(f.value)])),
  };
}

/**
 * The envelope's layout (audit/binding.ts) as the rows are now, for the
 * event about to be recorded in this transaction: at send, and after every
 * change of who the recipients are. Call it after the transaction's own
 * writes. It takes the envelope's chain lock first (the lock the append
 * takes anyway), so two changes cannot each record a layout that misses the
 * other: the later one reads after the earlier one committed, and the latest
 * layout in the chain is the rows' own.
 */
export async function envelopeLayoutInTx(tx: Prisma.TransactionClient, envelopeId: string): Promise<EnvelopeLayout> {
  await lockEnvelopeChain(tx, envelopeId);
  return storedLayout(tx, envelopeId);
}

/**
 * The rows are not what the latest layout in the chain records: they were
 * changed with no event (someone who can write the database, not the app).
 * A change of recipients would record them as the new layout, under the org
 * key, so it is refused with nothing written.
 */
export class LayoutBindingError extends Error {
  readonly code = 'layout_binding';
  constructor(
    /** Ids and fixed words for the log; never a value. */
    readonly detail: Record<string, unknown>,
  ) {
    super(
      "This envelope's recipients or fields are not what its audit trail last recorded, so nothing was changed. Reload and try again; if it happens again, the envelope's stored data was changed outside DocuRidge and it cannot be corrected or sealed.",
    );
    this.name = 'LayoutBindingError';
  }
}

/** What `withLayout` takes as proof that this transaction held the rows to the chain before its own change. */
export interface LayoutChecked {
  readonly tx: Prisma.TransactionClient;
  readonly envelopeId: string;
}

/**
 * Before a change of recipients writes anything: with the chain lock held,
 * the rows as they are must give the latest layout in the chain. A new
 * layout is recorded from the rows after the change, so without this a
 * routine correction or reassignment would turn rows changed with no event
 * (a field value of a copy recipient, a recipient renamed or added) into a
 * signed commitment, and the seal, which holds the rows to the latest layout,
 * would then sign them. With it, the new layout differs from the one before
 * only by the change the event makes.
 *
 * Only on an envelope sent with `binding`: one sent before has no layout to
 * hold the rows to, and the seal does not hold them to one.
 *
 * Lock order: a caller that writes a recipient row locks it first (as the
 * signing commit does: recipient, envelope, chain); this takes the chain.
 */
export async function assertRowsMatchLayoutInTx(tx: Prisma.TransactionClient, envelopeId: string): Promise<LayoutChecked> {
  await lockEnvelopeChain(tx, envelopeId);
  const events = await tx.auditEvent.findMany({
    where: { envelopeId, type: { in: [...LAYOUT_EVENTS] } },
    orderBy: { seq: 'asc' },
    select: { type: true, actorRecipientId: true, data: true },
  });
  const chain = chainBindings(events);
  if (chain.sent?.everySigningBound) {
    if (chain.sent.unreadable || chain.repeated.length > 0) throw new LayoutBindingError({ event: 'envelope.sent', why: 'unreadable or repeated' });
    const layout = chain.layout;
    if (layout === null || layout === 'unreadable') throw new LayoutBindingError({ why: 'no readable layout' });
    const stored = await storedLayout(tx, envelopeId);
    const differs = [
      ...(stored.roster !== layout.roster ? ['recipients'] : []),
      ...(stored.fields !== layout.fields ? ['field placement'] : []),
      ...(stored.standing !== layout.standing ? ['fields of a recipient who does not sign'] : []),
    ];
    if (differs.length > 0) throw new LayoutBindingError({ differs });
  }
  return { tx, envelopeId };
}

/** The layout of the rows as stored; the caller holds the chain lock. */
async function storedLayout(tx: Prisma.TransactionClient, envelopeId: string): Promise<EnvelopeLayout> {
  const recipients = await tx.recipient.findMany({
    where: { envelopeId },
    select: { id: true, recipientRole: true, name: true, email: true },
  });
  const fields = await tx.field.findMany({
    where: { envelopeId },
    select: {
      id: true, recipientId: true, type: true, envelopeItemId: true, page: true, x: true, y: true, w: true, h: true,
      value: true, meta: true, required: true,
      attachment: { select: { filename: true, sha256: true, sizeBytes: true } },
    },
  });
  const standing = recipients.filter((r) => !ACTIONABLE_ROLES.includes(r.recipientRole)).map((r) => r.id);
  const signatures = standing.length > 0
    ? await tx.signature.findMany({
        where: { recipientId: { in: standing } },
        select: { recipientId: true, fieldId: true, imagePngBase64: true, typedSignature: true },
      })
    : [];
  return envelopeLayout({
    recipients: recipients.map((r) => ({ ...r, signatures: signatures.filter((s) => s.recipientId === r.id) })),
    fields: fields.map((f) => ({ ...stampedField(f), recipientId: f.recipientId })),
  });
}
