'use server';

import { revalidatePath } from 'next/cache';
import { getSession } from '@/lib/auth/session';
import { chainRefusalMessage } from '@/lib/audit/chain-budget';
import { resendSigningLinks } from '@/lib/envelopes/resend-links';
import { childLogger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/ratelimit';

export interface ResendLinksActionState {
  ok: boolean;
  error?: string;
  messageText?: string;
}

const people = (names: string[]) => `${names.length} signer${names.length === 1 ? '' : 's'}`;

/**
 * "Resend signing links": mail a new link to every signer the envelope is
 * waiting on (see `resendSigningLinks` for who that is and why each is
 * mailed at most once, and how often an envelope allows it). Anyone who may
 * send the envelope, as for a reminder. Counted in
 * the `envelope_event` bucket per user and envelope, like the other
 * dashboard requests that append to an envelope's audit chain.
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
      { envelopeId, sent: result.sent.length, failed: result.failed.length, skipped: result.skipped.length },
      'signing links resent',
    );
    const parts: string[] = [];
    if (result.sent.length > 0) parts.push(`New signing links sent to ${people(result.sent)}. Their earlier links no longer work.`);
    if (result.failed.length > 0) {
      parts.push(`The email to ${result.failed.join(', ')} was not delivered; use Send reminder to try again.`);
    }
    if (result.skipped.length > 0) {
      parts.push(`${people(result.skipped)} already received a link in the last 10 minutes and ${result.skipped.length === 1 ? 'was' : 'were'} not mailed again.`);
    }
    if (result.notRecordable.length > 0) {
      parts.push(
        `${result.notRecordable.join(', ')}: not mailed, because this document's audit trail is full and cannot record another mail to them. They can use the latest link they have; otherwise void the document and send a new copy.`,
      );
    }
    return result.sent.length > 0
      ? { ok: true, messageText: parts.join(' ') }
      : { ok: false, error: parts.join(' ') || 'No links were sent.' };
  } catch (err) {
    const message = chainRefusalMessage(err) ?? (err instanceof Error ? err.message : 'Failed to resend signing links');
    log.error({ err: message, envelopeId }, 'resend links failed');
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    return { ok: false, error: message };
  }
}
