import type { Prisma } from '@prisma/client';
import { signingBinding, stampedField, storedValueDigest, type SigningBinding } from '../audit/binding';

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
