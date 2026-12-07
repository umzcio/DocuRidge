'use server';

import { z } from 'zod';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { instantiateTemplate } from '@/lib/templates/service';
import { sendEnvelope, mintFreshTokenForRecipient } from '@/lib/envelopes/lifecycle';
import { mayMailRecipient } from '@/lib/mail';
import { captureClientContext } from '@/lib/auth/session';
import { childLogger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/ratelimit';
import { clientLimitKey } from '@/lib/util';
import { isSingleLineText, UNSUPPORTED_TEXT_MESSAGE } from '@/lib/storable-text';
import { EMAIL_ADDRESS_MAX, EMAIL_ADDRESS_TOO_LONG_MESSAGE } from '@/lib/email-address';
import { EnvelopeNotSealableError } from '@/lib/pdf/envelope-seal-check';
import { PdfWorkerError } from '@/lib/pdf-worker/runner';

const log = childLogger({ action: 'public_form_submit' });

/**
 * What a visitor may be told when starting fails: text written for them.
 * Anything else (a database, authorization or other internal error) goes to
 * the server log, and the visitor gets the fixed START_FAILED_MESSAGE.
 */
const DOCUMENT_UNUSABLE_MESSAGE = "This form's document can't be used right now. Contact the sender.";
const BUSY_MESSAGE = 'DocuRidge is busy. Try again in a moment.';
const START_FAILED_MESSAGE = "Signing couldn't be started. Try again in a moment, or contact the sender.";

function visitorMessage(err: unknown): string {
  if (err instanceof EnvelopeNotSealableError) return err.retryable ? BUSY_MESSAGE : DOCUMENT_UNUSABLE_MESSAGE;
  if (err instanceof PdfWorkerError && (err.reason === 'busy' || err.reason === 'unavailable')) return BUSY_MESSAGE;
  return START_FAILED_MESSAGE;
}

export interface PublicFormSubmitState {
  ok: boolean;
  error?: string;
}

const SubmitSchema = z.object({
  token: z.string().min(1),
  name: z.string().trim().min(1, 'Name is required').max(120).refine(isSingleLineText, UNSUPPORTED_TEXT_MESSAGE),
  email: z.string().trim().toLowerCase().max(EMAIL_ADDRESS_MAX, EMAIL_ADDRESS_TOO_LONG_MESSAGE).email('Enter a valid email address'),
});

/**
 * The longest each input is read at all, from its length alone, before
 * anything trims, matches or stores it, or counts the request: the address
 * as typed is held to EMAIL_ADDRESS_MAX, the name has room for white space
 * around its 120 characters, and a form's token is 43.
 */
const INPUT_CEILINGS = { token: 256, name: 240, email: EMAIL_ADDRESS_MAX } as const;

/**
 * Handle a public-form submission. Validates the visitor's name/email,
 * verifies the public-form token resolves to an active template, then
 * instantiates a new envelope with the visitor as the single signer
 * recipient and redirects them straight into the signing ceremony.
 *
 * Auth is the token in the URL — anyone with the link can fill the form,
 * which is the entire point. Rate-limited per IP under the existing
 * signing-token bucket so a public URL can't be hammered.
 */
export async function submitPublicFormAction(
  _prev: PublicFormSubmitState,
  formData: FormData,
): Promise<PublicFormSubmitState> {
  const headerStore = await headers();
  const { ipAddress } = captureClientContext(headerStore);

  const values: Record<keyof typeof INPUT_CEILINGS, FormDataEntryValue | null> = {
    token: formData.get('token'),
    name: formData.get('name'),
    email: formData.get('email'),
  };
  for (const [key, max] of Object.entries(INPUT_CEILINGS) as Array<[keyof typeof INPUT_CEILINGS, number]>) {
    const value = values[key];
    if (value !== null && (typeof value !== 'string' || value.length > max)) {
      return { ok: false, error: key === 'email' ? EMAIL_ADDRESS_TOO_LONG_MESSAGE : 'Invalid input.' };
    }
  }

  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'signing_token');
  if (!rl.allowed) return { ok: false, error: 'Too many requests. Try again in a moment.' };

  const parsed = SubmitSchema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid input.' };
  }

  // Resolve the token to a template + verify it's still enabled.
  const template = await prisma.envelope.findUnique({
    where: { publicFormToken: parsed.data.token },
    include: {
      recipients: { orderBy: { signingOrder: 'asc' } },
      org: true,
      createdBy: true,
    },
  });
  if (!template || !template.publicFormEnabled || template.type !== 'TEMPLATE' || template.deletedAt) {
    return { ok: false, error: 'This form is no longer available.' };
  }

  const signers = template.recipients.filter(
    (r) => r.recipientRole === 'SIGNER' || r.recipientRole === 'WITNESS' || r.recipientRole === 'IN_PERSON_SIGNER',
  );
  if (signers.length !== 1) {
    return { ok: false, error: 'This form is not configured correctly. Contact the sender.' };
  }
  if (!mayMailRecipient(parsed.data.email)) {
    return { ok: false, error: 'This email is not currently accepted by the form. Contact the sender.' };
  }

  // Spin up the envelope from the template using the existing service helper.
  // The visitor inherits the createdBy of the template — they're acting
  // *through* the template owner; ownership of the resulting envelope stays
  // with the original template author.
  const ctx = {
    userId: template.createdById,
    orgId: template.orgId,
    role: 'SENDER' as const,
  };
  const targetRole = signers[0]!;

  let envelopeId: string;
  let signingToken: string;
  try {
    const created = await instantiateTemplate({
      ctx,
      templateId: template.id,
      roleMappings: { [targetRole.id]: { name: parsed.data.name, email: parsed.data.email } },
      // Whoever holds the link: not the owner whose `ctx` this is.
      anonymous: true,
    });
    envelopeId = created.envelopeId;
    await sendEnvelope({ ctx, envelopeId });
    // After send, the recipient row has a tokenJti assigned. To redirect the
    // visitor straight into the signing ceremony (no email round-trip), we
    // need a fresh single-use token for them.
    const recipient = await prisma.recipient.findFirst({
      where: { envelopeId, email: parsed.data.email },
      select: { id: true },
    });
    if (!recipient) throw new Error('Recipient row missing after send');
    const minted = await mintFreshTokenForRecipient({
      envelopeId,
      recipientId: recipient.id,
    });
    signingToken = minted.token;
  } catch (err) {
    // The error's own text is for the server log only (cut to a bounded
    // length: a database error can quote what it was given).
    const msg = err instanceof Error ? err.message.slice(0, 1000) : 'unknown';
    log.error({ err: msg, templateId: template.id }, 'public form submit failed');
    return { ok: false, error: visitorMessage(err) };
  }

  log.info({ templateId: template.id, envelopeId, visitorEmail: parsed.data.email }, 'public form envelope created');
  redirect(`/sign/${encodeURIComponent(signingToken)}`);
}
