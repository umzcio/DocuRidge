'use server';

import { revalidatePath } from 'next/cache';
import { getSession } from '@/lib/auth/session';
import { chainRefusalMessage, EnvelopeEventBudgetError } from '@/lib/audit/chain-budget';
import { describeResend, resendSigningLinks } from '@/lib/envelopes/resend-links';
import { childLogger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/ratelimit';

export interface ResendLinksActionState {
  ok: boolean;
  error?: string;
  messageText?: string;
}

/**
 * "Resend signing links": mail a new link to every signer the envelope is
 * waiting on (see `resendSigningLinks` for who that is, why each is mailed
 * at most once, and how often an envelope allows it). The envelope's sender
 * or an ADMIN of its organisation. Counted in the `envelope_event` bucket
 * per user and envelope, like the other dashboard requests that append to an
 * envelope's audit chain.
 */
export async function resendLinksAction(
  _prev: ResendLinksActionState,
  formData: FormData,
): Promise<ResendLinksActionState> {
  const log = childLogger({ action: 'envelope_resend_links' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const envelopeId = String(formData.get('envelopeId') ?? '').trim();
  if (!envelopeId) return { ok: false, error: 'Envelope ID is required.' };

  const rl = await checkRateLimit(`${ctx.userId}:${envelopeId}`, 'envelope_event');
  if (!rl.allowed) {
    return { ok: false, error: `Too many attempts. Try again in ${rl.retryAfterSeconds} seconds.` };
  }

  try {
    const result = await resendSigningLinks({ ctx, envelopeId });
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    log.info(
      {
        envelopeId,
        sent: result.sent.length,
        failed: result.failed.length,
        inProgress: result.inProgress.length,
        notReached: result.notReached.length,
      },
      'signing links resent',
    );
    const text = describeResend(result) || 'No links were sent.';
    return result.sent.length > 0 ? { ok: true, messageText: text } : { ok: false, error: text };
  } catch (err) {
    let message = chainRefusalMessage(err) ?? (err instanceof Error ? err.message : 'Failed to resend signing links');
    // The daily limit is on resending to everyone; one signer at a time is still possible.
    if (err instanceof EnvelopeEventBudgetError) {
      message += ' Send reminder still mails one signer per click: the first whose email failed, otherwise the first who has not signed.';
    }
    log.error({ err: message, envelopeId }, 'resend links failed');
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    return { ok: false, error: message };
  }
}
