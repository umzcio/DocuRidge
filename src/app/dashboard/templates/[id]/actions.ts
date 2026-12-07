'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { instantiateTemplate } from '@/lib/templates/service';
import { sendEnvelope } from '@/lib/envelopes/lifecycle';
import { childLogger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/ratelimit';
import { beginDocumentWork, DOCUMENT_WORK_BUSY_MESSAGE } from '@/lib/envelopes/document-work';

export interface InstantiateState {
  ok: boolean;
  error?: string;
}

/**
 * Before anything of the request is read: the user's and the organisation's
 * rate (each call copies up to 2,000 field rows and the source's stamp
 * images), then the user's one slot for document work (the send that
 * follows runs the documents' seal checks), so a user's concurrent calls
 * are refused rather than run side by side. The copy itself then waits for
 * a place in the process-wide copy gate (copy-gate.ts).
 */
export async function instantiateTemplateAction(
  _prev: InstantiateState,
  formData: FormData,
): Promise<InstantiateState> {
  const log = childLogger({ action: 'template_instantiate' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  if (!(await checkRateLimit(`template:${ctx.orgId}:${ctx.userId}`, 'template_copy')).allowed
    || !(await checkRateLimit(`org:${ctx.orgId}`, 'template_copy_org')).allowed) {
    return { ok: false, error: 'Too many templates saved or used in the last minute. Try again in a moment.' };
  }
  const endWork = beginDocumentWork(ctx.userId);
  if (!endWork) return { ok: false, error: DOCUMENT_WORK_BUSY_MESSAGE };
  let envelopeId: string;
  try {
    const made = await instantiateAndSend(ctx, formData, log);
    if (!made.ok) return made;
    envelopeId = made.envelopeId;
  } finally {
    endWork();
  }
  redirect(`/dashboard/envelopes/${envelopeId}`);
}

async function instantiateAndSend(
  ctx: { userId: string; orgId: string; role: NonNullable<Awaited<ReturnType<typeof getSession>>>['role'] },
  formData: FormData,
  log: ReturnType<typeof childLogger>,
): Promise<{ ok: true; envelopeId: string } | { ok: false; error: string }> {
  const RolesSchema = z.record(
    z.string().min(1),
    z.object({
      name: z.string().trim().min(1, 'Name is required').max(120),
      email: z.string().trim().toLowerCase().email('Enter a valid email').max(320),
    }),
  );

  let parsed;
  try {
    parsed = z
      .object({
        templateId: z.string().min(1),
        roleMappings: RolesSchema,
      })
      .parse({
        templateId: formData.get('templateId'),
        roleMappings: JSON.parse(String(formData.get('roleMappings') ?? '{}')),
      });
  } catch (err) {
    const msg = err instanceof z.ZodError ? err.errors[0]?.message ?? 'Invalid input' : 'Invalid input';
    return { ok: false, error: msg };
  }

  try {
    const result = await instantiateTemplate({
      ctx,
      templateId: parsed.templateId,
      roleMappings: parsed.roleMappings,
    });
    await sendEnvelope({ ctx, envelopeId: result.envelopeId });
    return { ok: true, envelopeId: result.envelopeId };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to instantiate template';
    log.error({ err: message, templateId: parsed.templateId }, 'instantiate failed');
    return { ok: false, error: message };
  }
}
