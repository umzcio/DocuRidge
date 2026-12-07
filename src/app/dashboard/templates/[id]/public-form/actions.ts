'use server';

import { revalidatePath } from 'next/cache';
import { randomBytes } from 'node:crypto';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { childLogger } from '@/lib/logger';
import { can } from '@/lib/authz/can';
import { commitWithEnvelopeEvents } from '@/lib/audit/envelope';
import { chainRefusalMessage } from '@/lib/audit/chain-budget';
import { checkRateLimit } from '@/lib/ratelimit';

export interface PublicFormActionState {
  ok: boolean;
  error?: string;
  token?: string | null;
}

/**
 * Toggle the public-form (PowerForms) state for a template.
 * Generates a fresh token on enable; clears it on disable so the prior
 * URL becomes immediately invalid.
 *
 * The form's envelopes are created and sent as the template's author, so
 * only the author or an org admin may publish, rotate or withdraw it
 * (`template:publish_public_form` is owner-scoped for SENDER), and each
 * change is recorded as `template.public_form_changed` with the acting user
 * in the same transaction as the update.
 *
 * A template is never sealed, so nothing else bounds its audit chain: each
 * user may change forms `public_form_change` times a minute, and the chain
 * takes PUBLIC_FORM_CHANGES_PER_DAY changes of one template in any 24 hours
 * and PUBLIC_FORM_CHANGES_MAX in all (chain-budget.ts), refusing the change
 * itself past them so nothing changes unrecorded. Withdrawing a live form is
 * never refused by those two; withdrawing one that is not live changes and
 * records nothing, so withdrawals cannot be repeated to grow the chain.
 */
export async function togglePublicFormAction(
  _prev: PublicFormActionState,
  formData: FormData,
): Promise<PublicFormActionState> {
  const log = childLogger({ action: 'public_form_toggle' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };

  const templateId = String(formData.get('templateId') ?? '');
  const enable = String(formData.get('enable') ?? '') === '1';
  if (!templateId) return { ok: false, error: 'Template ID required.' };

  const limit = await checkRateLimit(`public-form:${session.orgId}:${session.user.id}`, 'public_form_change');
  if (!limit.allowed) {
    return { ok: false, error: 'Too many public form changes in a short time. Wait a minute, then try again.' };
  }

  const tpl = await prisma.envelope.findFirst({
    where: { id: templateId, orgId: session.orgId, deletedAt: null, type: 'TEMPLATE' },
    select: {
      id: true,
      orgId: true,
      createdById: true,
      publicFormEnabled: true,
      recipients: { select: { recipientRole: true } },
    },
  });
  if (!tpl) return { ok: false, error: 'Template not found.' };

  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  if (!can(ctx, 'template:publish_public_form', { orgId: tpl.orgId, createdById: tpl.createdById })) {
    if (session.role === 'SENDER') {
      return { ok: false, error: "Only the template's creator or an org admin can change its public form." };
    }
    return { ok: false, error: 'You do not have permission to publish a public form.' };
  }

  // Same v1 constraint as bulk send: exactly one signer recipient. The
  // public form maps the visitor to that single signer role.
  const signers = tpl.recipients.filter(
    (r) => r.recipientRole === 'SIGNER' || r.recipientRole === 'WITNESS' || r.recipientRole === 'IN_PERSON_SIGNER',
  );
  if (signers.length !== 1) {
    return { ok: false, error: 'PowerForms v1 needs templates with exactly one signing recipient.' };
  }

  const token = enable ? randomBytes(32).toString('base64url') : null;
  // Enabling a form that is already live replaces its token, which silently
  // breaks every copy of the old URL: recorded as a rotation.
  const rotated = enable && tpl.publicFormEnabled;
  let updated: 'changed' | 'unchanged' | 'not_found';
  try {
    updated = await commitWithEnvelopeEvents(templateId, async (tx, record) => {
      // Re-check org, type and deletion inside the write, as bulk delete does.
      const where = { id: templateId, orgId: session.orgId, deletedAt: null, type: 'TEMPLATE' as const };
      // A withdrawal changes only a live form. The row's lock orders
      // withdrawals made at once, so one of them finds it live, and the
      // chain's limits, which a withdrawal passes, cannot be outrun by them.
      const res = await tx.envelope.updateMany({
        where: enable ? where : { ...where, publicFormEnabled: true },
        data: { publicFormEnabled: enable, publicFormToken: token },
      });
      if (res.count === 0) {
        if (enable) return 'not_found';
        const exists = await tx.envelope.count({ where });
        return exists > 0 ? 'unchanged' : 'not_found';
      }
      await record({
        envelopeId: templateId,
        type: 'template.public_form_changed',
        actorUserId: session.user.id,
        data: { templateId, enabled: enable, rotated },
      });
      return 'changed';
    });
  } catch (err) {
    // Past the chain's limits: refused, the form as it was.
    const refusal = chainRefusalMessage(err);
    if (refusal) return { ok: false, error: refusal };
    throw err;
  }
  if (updated === 'not_found') return { ok: false, error: 'Template not found.' };
  if (updated === 'unchanged') return { ok: true, token: null };
  log.info({ templateId, userId: session.user.id, enabled: enable, rotated }, 'public form toggled');
  revalidatePath(`/dashboard/templates/${templateId}`);
  revalidatePath('/dashboard/templates');
  return { ok: true, token };
}
