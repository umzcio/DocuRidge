'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { saveEnvelopeAsTemplate } from '@/lib/templates/service';
import { childLogger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/ratelimit';
import { beginDocumentWork, DOCUMENT_WORK_BUSY_MESSAGE } from '@/lib/envelopes/document-work';

export interface SaveTemplateState {
  ok: boolean;
  error?: string;
}

/**
 * Before anything of the request is read: the user's and the organisation's
 * rate (each call copies up to 2,000 field rows and the source's stamp
 * images), then the user's one slot for document work, so a user's
 * concurrent calls are refused rather than run side by side. The copy itself
 * then waits for a place in the process-wide copy gate (copy-gate.ts).
 */
export async function saveAsTemplateAction(
  _prev: SaveTemplateState,
  formData: FormData,
): Promise<SaveTemplateState> {
  const log = childLogger({ action: 'envelope_save_as_template' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  if (!(await checkRateLimit(`template:${ctx.orgId}:${ctx.userId}`, 'template_copy')).allowed
    || !(await checkRateLimit(`org:${ctx.orgId}`, 'template_copy_org')).allowed) {
    return { ok: false, error: 'Too many templates saved or used in the last minute. Try again in a moment.' };
  }
  const endWork = beginDocumentWork(ctx.userId);
  if (!endWork) return { ok: false, error: DOCUMENT_WORK_BUSY_MESSAGE };
  let templateId: string;
  try {
    const saved = await saveTemplate(ctx, formData, log);
    if (!saved.ok) return saved;
    templateId = saved.templateId;
  } finally {
    endWork();
  }
  redirect(`/dashboard/templates/${templateId}`);
}

async function saveTemplate(
  ctx: { userId: string; orgId: string; role: NonNullable<Awaited<ReturnType<typeof getSession>>>['role'] },
  formData: FormData,
  log: ReturnType<typeof childLogger>,
): Promise<{ ok: true; templateId: string } | { ok: false; error: string }> {
  const parsed = z
    .object({
      envelopeId: z.string().min(1),
      title: z.string().trim().min(1, 'Title is required').max(200),
    })
    .safeParse({
      envelopeId: formData.get('envelopeId'),
      title: formData.get('title'),
    });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid request.' };
  }

  try {
    const tpl = await saveEnvelopeAsTemplate({
      ctx,
      sourceEnvelopeId: parsed.data.envelopeId,
      title: parsed.data.title,
    });
    return { ok: true, templateId: tpl.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to save template';
    log.error({ err: message }, 'save-as-template failed');
    return { ok: false, error: message };
  }
}
