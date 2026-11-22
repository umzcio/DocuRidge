'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { mintSigningToken } from '@/lib/signing/token';
import { expireEnvelope, pinSigningToken } from '@/lib/envelopes/lifecycle';
import { childLogger } from '@/lib/logger';

export interface SignNowState {
  ok: boolean;
  error?: string;
}

/**
 * Mint a signing token for the current user and redirect into the ceremony.
 *
 * The current user must (a) belong to the envelope's org, (b) appear as a
 * recipient (matched on email), (c) still be NOT_SIGNED, and (d) be the
 * next-up signer when the envelope is sequential.
 */
export async function signNowAction(
  _prev: SignNowState,
  formData: FormData,
): Promise<SignNowState> {
  const log = childLogger({ action: 'sign_now' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };

  const parsed = z.object({ envelopeId: z.string().min(1) }).safeParse({
    envelopeId: formData.get('envelopeId'),
  });
  if (!parsed.success) return { ok: false, error: 'Invalid request.' };
  const { envelopeId } = parsed.data;

  const env = await prisma.envelope.findFirst({
    where: { id: envelopeId, orgId: session.orgId, deletedAt: null },
    include: { recipients: { orderBy: { signingOrder: 'asc' } } },
  });
  if (!env) return { ok: false, error: 'Document not found.' };
  if (env.status !== 'SENT' && env.status !== 'IN_PROGRESS') {
    return { ok: false, error: 'This document is not awaiting signature.' };
  }

  const userEmail = session.user.email.toLowerCase();
  const myRecipient = env.recipients.find(
    (r) => r.email.toLowerCase() === userEmail && r.recipientRole === 'SIGNER',
  );
  if (!myRecipient) return { ok: false, error: "You aren't a signer on this document." };
  if (myRecipient.signingStatus === 'SIGNED') return { ok: false, error: 'You already signed.' };
  if (myRecipient.signingStatus === 'DECLINED') return { ok: false, error: 'You already declined.' };

  // Sequential gate: if there's an earlier signer still pending, block.
  if (env.routingMode === 'SEQUENTIAL') {
    const earlierPending = env.recipients
      .filter((r) => r.recipientRole === 'SIGNER')
      .filter((r) => r.signingOrder < myRecipient.signingOrder)
      .some((r) => r.signingStatus === 'NOT_SIGNED');
    if (earlierPending) return { ok: false, error: "It isn't your turn yet." };
  }

  if (env.expiresAt && env.expiresAt.getTime() <= Date.now()) {
    await expireEnvelope(env.id);
    return { ok: false, error: 'This document has expired.' };
  }

  const minted = await mintSigningToken({
    envelopeId: env.id,
    recipientId: myRecipient.id,
    notAfter: env.expiresAt,
  });
  // Pin tokenJti to the freshly minted jti. This immediately invalidates
  // any stale emailed link outstanding for this recipient (the single-use
  // guard in loadSigningSession rejects any jti that doesn't match the
  // most recently pinned one) — it is not merely "safe" to overwrite, it
  // is the mechanism that burns the old link.
  // Compare-and-set against the row as read above, so a reassignment,
  // correction, decline or other re-pin that landed meanwhile is neither
  // undone nor handed to this user as a live link to someone else's row.
  // Through the one pin every path uses, which also requires the envelope to
  // still be open (see pinSigningToken).
  const pinned = await pinSigningToken({
    envelopeId: env.id,
    recipientId: myRecipient.id,
    expect: { email: myRecipient.email, tokenJti: myRecipient.tokenJti },
    minted,
  });
  if (!pinned) {
    return { ok: false, error: 'This document changed while it was opening. Reload and try again.' };
  }
  log.info({ envelopeId, recipientId: myRecipient.id }, 'in-app signing token minted');
  redirect(`/sign/${encodeURIComponent(minted.token)}`);
}
