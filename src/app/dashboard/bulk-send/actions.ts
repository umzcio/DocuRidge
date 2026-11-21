'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { createHash } from 'node:crypto';
import { getSession } from '@/lib/auth/session';
import { can } from '@/lib/authz/can';
import { checkRateLimit } from '@/lib/ratelimit';
import { BULK_CSV_MAX_BYTES, BULK_CSV_TOO_LARGE_MESSAGE, bulkRowError, parseBulkCsv } from '@/lib/bulk-send/csv';
import { beginBulkSend } from '@/lib/bulk-send/slots';
import { prisma } from '@/lib/prisma';
import { instantiateTemplate } from '@/lib/templates/service';
import { sendEnvelope } from '@/lib/envelopes/lifecycle';
import { mayMailRecipient } from '@/lib/mail';
import { childLogger } from '@/lib/logger';

const log = childLogger({ action: 'bulk_send' });

export interface BulkSendActionState {
  ok: boolean;
  error?: string;
  jobId?: string;
}

const StartSchema = z.object({
  templateId: z.string().min(1),
  csv: z.string().trim().min(1, 'CSV file is empty'),
  filename: z.string().max(200).optional(),
});

/**
 * Kick off a bulk-send job. Parses the CSV, creates the job + per-row
 * records, then synchronously instantiates an envelope per row and sends
 * it. Synchronous keeps v1 simple — for ≤50-row jobs this finishes in
 * a couple of seconds. Background queue is a v1.1 upgrade.
 *
 * CSV shape: header row with at least `name` and `email` columns. Optional
 * additional columns map to template recipient roles by lowercase name —
 * future: per-field overrides. v1 only routes to a single SIGNER role.
 */
export async function startBulkSendAction(
  _prev: BulkSendActionState,
  formData: FormData,
): Promise<BulkSendActionState> {
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  // Permission and throttle come before the upload is read: parsing it is
  // work on the event loop every tenant shares, and a VIEWER may look at
  // bulk sends but not start one.
  if (!can(ctx, 'bulksend:create')) {
    log.warn({ userId: ctx.userId, role: ctx.role }, 'bulk send refused: no permission');
    return { ok: false, error: 'You do not have permission to start a bulk send.' };
  }
  const limit = await checkRateLimit(`bulk:${ctx.orgId}:${ctx.userId}`, 'bulk_send_create');
  if (!limit.allowed) {
    log.warn({ userId: ctx.userId, count: limit.count }, 'bulk send refused: rate limited');
    return { ok: false, error: 'Too many bulk sends started in a short time. Wait a minute, then try again.' };
  }

  const file = formData.get('csv');
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: 'Upload a CSV file.' };
  }
  // By its byte size, before the text is decoded.
  if (file.size > BULK_CSV_MAX_BYTES) {
    return { ok: false, error: BULK_CSV_TOO_LARGE_MESSAGE };
  }
  const filename = file.name;

  const parsed = StartSchema.safeParse({
    templateId: formData.get('templateId'),
    csv: await file.text(),
    filename,
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid input.' };
  }

  // Parse CSV before touching the DB so a malformed file fails fast. The
  // parser bounds the columns and the rows before it builds any row.
  const csv = parseBulkCsv(parsed.data.csv);
  if (!csv.ok) return { ok: false, error: csv.error };
  const rows = csv.rows;

  // Validate template + read its recipient set so we know which role to map.
  const tpl = await prisma.envelope.findFirst({
    where: { id: parsed.data.templateId, orgId: session.orgId, deletedAt: null, type: 'TEMPLATE' },
    include: { recipients: { orderBy: { signingOrder: 'asc' } } },
  });
  if (!tpl) return { ok: false, error: 'Template not found.' };
  const signerRecipients = tpl.recipients.filter(
    (r) => r.recipientRole === 'SIGNER' || r.recipientRole === 'WITNESS' || r.recipientRole === 'IN_PERSON_SIGNER',
  );
  if (signerRecipients.length === 0) {
    return { ok: false, error: 'Template has no signing recipients.' };
  }
  if (signerRecipients.length > 1) {
    return { ok: false, error: 'Bulk send v1 only supports templates with a single signing recipient.' };
  }
  const targetRole = signerRecipients[0]!;

  // Quick row-level validation pass — fail the whole job rather than half-sending.
  for (const row of rows) {
    const error = bulkRowError(row);
    if (error) return { ok: false, error };
  }

  // One job at a time per user and a few across the process (slots.ts),
  // taken once nothing else can refuse the upload and before anything is
  // written. The send loop gives the slot back when it ends.
  const slot = beginBulkSend(ctx.userId);
  if (!slot.ok) {
    log.warn({ userId: ctx.userId }, 'bulk send refused: jobs in flight');
    return { ok: false, error: slot.error };
  }

  // Create the job + row records in one transaction so the dashboard always
  // shows the full picture even if processing fails halfway.
  const csvSha256 = createHash('sha256').update(parsed.data.csv).digest('hex');
  let job: { id: string };
  try {
    job = await prisma.$transaction(async (tx) => {
      const j = await tx.bulkSendJob.create({
        data: {
          orgId: session.orgId,
          templateEnvelopeId: tpl.id,
          createdById: session.user.id,
          status: 'RUNNING',
          totalRows: rows.length,
          csvFilename: filename.slice(0, 200),
          csvSha256,
        },
      });
      await tx.bulkSendRow.createMany({
        data: rows.map((r) => ({
          jobId: j.id,
          rowNumber: r.rowNumber, // 1-indexed with header offset; matches CSV line numbers
          recipientMap: { name: r.name, email: r.email.toLowerCase() } as Prisma.InputJsonValue,
        })),
      });
      return j;
    });
  } catch (err) {
    slot.release();
    throw err;
  }

  // Fire-and-forget the actual send loop. The job id is already returned to
  // the caller so the UI can redirect into the status page; rows update as
  // each send completes.
  void processBulkSend(job.id, ctx, targetRole.id)
    .catch((err) => {
      log.error({ err: err instanceof Error ? err.message : String(err), jobId: job.id }, 'bulk send loop failed');
    })
    .finally(slot.release);

  log.info({ jobId: job.id, rowCount: rows.length, templateId: tpl.id }, 'bulk send started');
  redirect(`/dashboard/bulk-send/${job.id}`);
}

async function processBulkSend(
  jobId: string,
  ctx: { userId: string; orgId: string; role: 'ADMIN' | 'SENDER' | 'VIEWER' },
  targetRoleRecipientId: string,
): Promise<void> {
  const rows = await prisma.bulkSendRow.findMany({
    where: { jobId, status: 'PENDING' },
    orderBy: { rowNumber: 'asc' },
  });
  for (const row of rows) {
    const m = row.recipientMap as { name: string; email: string };
    if (!mayMailRecipient(m.email)) {
      await prisma.bulkSendRow.update({
        where: { id: row.id },
        data: { status: 'SKIPPED_ALLOWLIST', error: 'Email not on allowlist (smtp_relay mode)' },
      });
      continue;
    }
    try {
      const { envelopeId } = await instantiateTemplate({
        ctx,
        templateId: (await prisma.bulkSendJob.findUnique({
          where: { id: jobId }, select: { templateEnvelopeId: true },
        }))!.templateEnvelopeId,
        roleMappings: { [targetRoleRecipientId]: { name: m.name, email: m.email } },
      });
      await sendEnvelope({ ctx, envelopeId });
      await prisma.bulkSendRow.update({
        where: { id: row.id },
        data: { status: 'DISPATCHED', envelopeId },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await prisma.bulkSendRow.update({
        where: { id: row.id },
        data: { status: 'FAILED', error: msg.slice(0, 500) },
      });
    }
  }
  // Aggregate the final counts onto the job row.
  const counts = await prisma.bulkSendRow.groupBy({
    by: ['status'],
    where: { jobId },
    _count: { _all: true },
  });
  const succeeded = counts.find((c) => c.status === 'DISPATCHED')?._count._all ?? 0;
  const failed = (counts.find((c) => c.status === 'FAILED')?._count._all ?? 0)
    + (counts.find((c) => c.status === 'SKIPPED_ALLOWLIST')?._count._all ?? 0);
  await prisma.bulkSendJob.update({
    where: { id: jobId },
    data: {
      succeededRows: succeeded,
      failedRows: failed,
      status: 'COMPLETED',
      completedAt: new Date(),
    },
  });
  revalidatePath(`/dashboard/bulk-send/${jobId}`);
}

// Re-export Prisma for the InputJsonValue cast above without a direct import.
import { Prisma } from '@prisma/client';
