import type { Prisma } from '@prisma/client';
import {
  ACTIONABLE_ROLES,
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
