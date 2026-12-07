'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { createHash } from 'node:crypto';
import { getSession } from '@/lib/auth/session';
import { can } from '@/lib/authz/can';
import { checkRateLimit } from '@/lib/ratelimit';
import { BULK_CSV_MAX_BYTES, BULK_CSV_TOO_LARGE_MESSAGE, bulkRowError, parseBulkCsv } from '@/lib/bulk-send/csv';
import { admitBulkSend, signalBulkSend, stopBulkSend } from '@/lib/bulk-send/queue';
import {
  BULK_JOB_MAX_HOLD_MS,
  NOT_SENT_CANCELLED,
  NOT_SENT_WAIT_EXPIRED,
  endBulkSendJob,
  endInterruptedBulkSends,
  endInterruptedBulkSendsOnce,
  runBulkSendJob,
} from '@/lib/bulk-send/runner';
import { prisma } from '@/lib/prisma';
import { childLogger } from '@/lib/logger';
import { StorageFullError, assertBulkSendFits } from '@/lib/storage-quota';

const log = childLogger({ action: 'bulk_send' });

export interface BulkSendActionState {
  ok: boolean;
  error?: string;
  jobId?: string;
}

export interface BulkSendCancelState {
  ok: boolean;
  error?: string;
}

const StartSchema = z.object({
  templateId: z.string().min(1),
  csv: z.string().trim().min(1, 'CSV file is empty'),
  filename: z.string().max(200).optional(),
});

/**
 * Start a bulk-send job. Parses the CSV, writes the job + per-row records,
 * and hands the job to the queue (src/lib/bulk-send/queue.ts), which runs
 * its loop when it gets a place: one envelope instantiated and sent per
 * row, in order (src/lib/bulk-send/runner.ts). The request returns as soon
 * as the job is queued.
 *
 * CSV shape: header row with at least `name` and `email` columns; any other
 * column is ignored. v1 only routes to a single SIGNER role.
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

  // Storage too, for every row at once (storage-quota.ts): a job whose
  // envelopes would pass the organisation's budget, or the volume's reserve,
  // is refused now rather than stopping at the row that passes it.
  try {
    await assertBulkSendFits(ctx.orgId, tpl.id, rows.length);
  } catch (err) {
    if (!(err instanceof StorageFullError)) throw err;
    log.warn({ userId: ctx.userId, rows: rows.length, reason: err.reason }, 'bulk send refused: storage');
    return { ok: false, error: bulkStorageMessage(err, rows.length) };
  }

  // Jobs a restart left PENDING or RUNNING are ended first, so none of them
  // is mistaken for work in flight.
  await endInterruptedBulkSendsOnce();
  await endInterruptedBulkSends({ orgId: ctx.orgId });

  // A place in the queue (queue.ts), reserved once nothing else can refuse
  // the upload and before anything is written: one job per user, a few
  // waiting per organisation and across the process.
  const admission = admitBulkSend({ userId: ctx.userId, orgId: ctx.orgId });
  if (!admission.ok) {
    log.warn({ userId: ctx.userId }, 'bulk send refused: queue bounds');
    return { ok: false, error: admission.error };
  }

  // Create the job + row records in one transaction so the dashboard always
  // shows the full picture even if processing fails halfway. The job is
  // PENDING until its loop gets a place and claims it.
  const csvSha256 = createHash('sha256').update(parsed.data.csv).digest('hex');
  let job: { id: string };
  try {
    job = await prisma.$transaction(async (tx) => {
      const j = await tx.bulkSendJob.create({
        data: {
          orgId: session.orgId,
          templateEnvelopeId: tpl.id,
          createdById: session.user.id,
          status: 'PENDING',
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
    admission.ticket.release();
    throw err;
  }

  // Hand the send loop to the queue. The job id is already returned to the
  // caller so the UI can redirect into the status page; rows update as each
  // send completes, and the page says when the job is still waiting.
  const jobId = job.id;
  const onError = (err: unknown) => {
    log.error({ err: err instanceof Error ? err.message : String(err), jobId }, 'bulk send loop failed');
  };
  const placed = admission.ticket.start(jobId, {
    run: (signal) => runBulkSendJob({ jobId, ctx, targetRoleRecipientId: targetRole.id, signal }),
    onWaitExpired: async () => {
      log.warn({ jobId }, 'bulk send not started: waited too long for a place');
      await endBulkSendJob(jobId, 'FAILED', NOT_SENT_WAIT_EXPIRED);
    },
    maxRunMs: BULK_JOB_MAX_HOLD_MS,
    onError,
  });

  log.info({ jobId, rowCount: rows.length, templateId: tpl.id, placed }, 'bulk send queued');
  redirect(`/dashboard/bulk-send/${jobId}`);
}

const MiB = 1024 * 1024;

/** What a bulk send refused for storage tells the sender. */
function bulkStorageMessage(err: StorageFullError, rows: number): string {
  if (err.reason === 'volume_low' || !err.sizes) return err.message;
  const need = Math.ceil(err.sizes.needBytes / MiB);
  const left = Math.floor(err.sizes.leftBytes / MiB);
  return (
    `These ${rows} envelopes would need about ${need} MB of storage once signed, and your organisation has ${left} MB ` +
    'of its storage allowance left. Nothing was sent. Send fewer rows at a time, delete drafts and templates you no ' +
    'longer need, or ask your DocuRidge administrator for more.'
  );
}

/**
 * Stop a job that is waiting or running. Its creator may, and an ADMIN may
 * stop any job of the organisation (`bulksend:cancel`, owner-scoped for a
 * SENDER); a VIEWER may not.
 * No send is started after this: rows not begun are marked not sent, and a
 * row whose envelope was being prepared is left as an unsent draft. A row
 * whose send had already begun finishes and shows its real outcome; until
 * then it shows as sending. Nothing is undone: envelopes already sent stay sent.
 * A job that has already ended is left as it ended.
 */
export async function cancelBulkSendAction(
  _prev: BulkSendCancelState,
  formData: FormData,
): Promise<BulkSendCancelState> {
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  const jobId = String(formData.get('jobId') ?? '');
  if (!jobId || jobId.length > 64) return { ok: false, error: 'Bulk send not found.' };

  const job = await prisma.bulkSendJob.findFirst({
    where: { id: jobId, orgId: ctx.orgId },
    select: { id: true, orgId: true, createdById: true },
  });
  if (!job) return { ok: false, error: 'Bulk send not found.' };
  if (!can(ctx, 'bulksend:cancel', { orgId: job.orgId, createdById: job.createdById })) {
    log.warn({ userId: ctx.userId, role: ctx.role, jobId }, 'bulk send cancel refused: no permission');
    return { ok: false, error: 'You do not have permission to cancel this bulk send.' };
  }

  // The signal first: from here on the job's loop starts no further send
  // (it reads the signal immediately before each one). Then the record.
  // Only then is a waiting job let go of: while this process still holds
  // it, a concurrent look at the job cannot take it for one a restart left
  // behind and end it as interrupted instead of cancelled.
  const held = signalBulkSend(job.id);
  let ended: boolean;
  try {
    ended = await endBulkSendJob(job.id, 'CANCELLED', NOT_SENT_CANCELLED);
  } finally {
    stopBulkSend(job.id);
  }
  // A job no loop holds (a restart left it): its begun row is settled from
  // the envelope's own record. A held job's flight settles its own row.
  if (held === 'absent') await endInterruptedBulkSends({ orgId: ctx.orgId, jobId: job.id });
  if (ended) log.info({ jobId, userId: ctx.userId, held }, 'bulk send cancelled');
  revalidatePath(`/dashboard/bulk-send/${job.id}`);
  // A job that had already ended is not an error: the page now shows how.
  return { ok: true };
}

// Re-export Prisma for the InputJsonValue cast above without a direct import.
import { Prisma } from '@prisma/client';
