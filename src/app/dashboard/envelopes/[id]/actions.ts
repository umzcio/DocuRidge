'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { getSession } from '@/lib/auth/session';
import { AuthorizationError, can } from '@/lib/authz/can';
import {
  voidEnvelope,
  sendReminderToNextSigner,
  dispatchSigningInvite,
  rebindRecipient,
  removePendingRecipient,
  retryEnvelopeSealing,
  expireEnvelope,
  checkLayoutBeforeChange,
  withLayout,
  type InviteOutcome,
} from '@/lib/envelopes/lifecycle';
import { createDraft, addEnvelopeFile, addRecipient, addField } from '@/lib/envelopes/service';
import { DOCUMENT_WORK_BUSY_MESSAGE, beginDocumentWork } from '@/lib/envelopes/document-work';
import {
  DEFAULT_BULK_VOID_REASON,
  VOID_REASON_MAX,
  VOID_REASON_TOO_LONG_MESSAGE,
} from '@/lib/envelopes/void-reason';
import { commitWithEnvelopeEvents, recordEnvelopeEvent } from '@/lib/audit/envelope';
import {
  CorrectEnvelopeSchema,
  canCorrectEnvelope,
  canMutateRecipient,
  canRemoveRecipient,
  isActionableRole,
  parseExpirationInput,
} from './correction';
import { readPdfFromStorage, UploadValidationError } from '@/lib/storage';
import { reclaimDeletedEnvelopes } from '@/lib/storage-reclaim';
import { prisma } from '@/lib/prisma';
import { revalidatePath } from 'next/cache';
import { childLogger } from '@/lib/logger';
import { formulasProblem } from '@/lib/fields/rules';
import { fieldDefaultsProblem, storedFieldDefaults } from '@/lib/fields/defaults';
import { renameFormulaReferences } from '@/lib/formula/eval';
import { checkRateLimit } from '@/lib/ratelimit';
import { StampBudgetError, assertOrgStampRoom, stampImageBytes } from '@/lib/envelopes/stamp-budget';
import { chainRefusalMessage } from '@/lib/audit/chain-budget';
import { claimForwardMails, forwardOutcome, queueForwardMails, retryableForward, settleForwardMail } from '@/lib/share/forward-retry';
import { EMAIL_ADDRESS_MAX, EMAIL_ADDRESS_TOO_LONG_MESSAGE, isEmailAddress } from '@/lib/email-address';
import { revokeShare, ShareNotFoundError } from '@/lib/share/revoke';

export interface VoidActionState {
  ok: boolean;
  error?: string;
}

export async function voidEnvelopeAction(
  _prev: VoidActionState,
  formData: FormData,
): Promise<VoidActionState> {
  const log = childLogger({ action: 'envelope_void' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const parsed = z
    .object({
      envelopeId: z.string().min(1),
      reason: z.string().trim().min(1, 'Reason is required').max(VOID_REASON_MAX, VOID_REASON_TOO_LONG_MESSAGE),
    })
    .safeParse({
      envelopeId: formData.get('envelopeId'),
      reason: formData.get('reason'),
    });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid request.' };
  }

  try {
    await voidEnvelope({ ctx, envelopeId: parsed.data.envelopeId, reason: parsed.data.reason });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to void envelope';
    log.error({ err: message, envelopeId: parsed.data.envelopeId }, 'void failed');
    return { ok: false, error: message };
  }
  redirect(`/dashboard/envelopes/${parsed.data.envelopeId}`);
}

/**
 * How a correction's success message ends: what the invite to the new
 * recipient actually did. "Sent" is said only when the mail backend took it.
 */
function inviteSentence(invite: InviteOutcome | null): string {
  if (!invite) return '.';
  if (!invite.pinned) return ', but no invitation was sent: the document stopped awaiting signature in the meantime.';
  if (invite.mail === 'accepted') return ' and sent the signing invite.';
  return ', but the invitation email was not delivered. Use Send reminder to try again.';
}

export interface ReminderActionState {
  ok: boolean;
  error?: string;
  messageText?: string;
}

export async function sendReminderAction(
  _prev: ReminderActionState,
  formData: FormData,
): Promise<ReminderActionState> {
  const log = childLogger({ action: 'envelope_reminder' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const envelopeId = String(formData.get('envelopeId') ?? '').trim();
  if (!envelopeId) return { ok: false, error: 'Envelope ID is required.' };

  try {
    const result = await sendReminderToNextSigner({ ctx, envelopeId });
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    return { ok: true, messageText: `Reminder sent to ${result.recipientName}.` };
  } catch (err) {
    // Owner-scoped like resend: refused before anything is written or mailed.
    if (err instanceof AuthorizationError) {
      log.warn({ envelopeId, userId: ctx.userId, role: ctx.role }, 'reminder refused: not owner');
      return { ok: false, error: "Only the envelope's sender or an org admin can send a reminder." };
    }
    const message = err instanceof Error ? err.message : 'Failed to send reminder';
    log.error({ err: message, envelopeId }, 'reminder failed');
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    return { ok: false, error: message };
  }
}

/**
 * Seal an envelope whose signers are all done but which has no sealed
 * document (see `retryEnvelopeSealing`). Owner or ADMIN, like corrections.
 * Each attempt runs a full seal build, so attempts are rate-limited per user
 * and envelope, in a bucket of their own (`seal_retry`): the downloads and
 * comments that share `envelope_event` cannot hold a retry back.
 */
export async function retrySealingAction(
  _prev: ReminderActionState,
  formData: FormData,
): Promise<ReminderActionState> {
  const log = childLogger({ action: 'envelope_retry_seal' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const envelopeId = String(formData.get('envelopeId') ?? '').trim();
  if (!envelopeId) return { ok: false, error: 'Envelope ID is required.' };

  const rl = await checkRateLimit(`${ctx.userId}:${envelopeId}`, 'seal_retry');
  if (!rl.allowed) {
    return { ok: false, error: `Too many attempts. Try again in ${rl.retryAfterSeconds} seconds.` };
  }

  try {
    const outcome = await retryEnvelopeSealing({ ctx, envelopeId });
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    return {
      ok: true,
      messageText: outcome === 'sealed' ? 'Document sealed. Completion emails were sent.' : 'This document is already sealed.',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Sealing failed.';
    log.error({ err: message, envelopeId }, 'retry sealing failed');
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    return { ok: false, error: message };
  }
}

/**
 * Clone an envelope — produces a fresh DRAFT with copies of every item,
 * recipient (signing order preserved), and field (with all meta —
 * conditions, formulas, options, validation, defaults). Skipped: signing
 * tokens, signatures, audit chain, attachments, send/sign timestamps. The
 * source envelope is untouched apart from a single `envelope.cloned` audit
 * event recording the new envelope's id. Redirects to the new draft's
 * builder so the sender can edit before send. Refusals (an upload the
 * pipeline refuses, a missing envelope, no permission) come back as state.
 */
export interface CloneEnvelopeState {
  error?: string;
}

export async function cloneEnvelopeAction(
  _prev: CloneEnvelopeState,
  formData: FormData,
): Promise<CloneEnvelopeState> {
  const session = await getSession();
  if (!session) return { error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  if (!can(ctx, 'envelope:create', { orgId: ctx.orgId, createdById: ctx.userId })) {
    return { error: 'You do not have permission to create envelopes.' };
  }
  // A clone canonicalizes every document again (one worker job each): one
  // at a time per user, with the builder's previews and saves.
  const endWork = beginDocumentWork(ctx.userId);
  if (!endWork) return { error: DOCUMENT_WORK_BUSY_MESSAGE };
  try {
    return await cloneEnvelope(session, ctx, formData);
  } finally {
    endWork();
  }
}

async function cloneEnvelope(
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>,
  ctx: { userId: string; orgId: string; role: NonNullable<Awaited<ReturnType<typeof getSession>>>['role'] },
  formData: FormData,
): Promise<CloneEnvelopeState> {
  const log = childLogger({ action: 'envelope_clone' });
  const sourceId = String(formData.get('envelopeId') ?? '').trim();
  if (!sourceId) return { error: 'Envelope ID is required.' };

  // Authz + load — `getEnvelopeForOwner`-style guard. We also need every
  // field's full meta + recipient + item linkage, so a single deep query.
  const source = await prisma.envelope.findFirst({
    where: { id: sourceId, orgId: session.orgId, deletedAt: null },
    include: {
      items: { include: { documentFile: true }, orderBy: { order: 'asc' } },
      recipients: { orderBy: { signingOrder: 'asc' } },
      // Everything but the runtime state (value / filledAt), which a copy drops.
      fields: {
        select: {
          id: true, envelopeItemId: true, recipientId: true, type: true, page: true,
          x: true, y: true, w: true, h: true, required: true, defaultValue: true, meta: true,
        },
      },
      meta: true,
    },
  });
  if (!source) return { error: 'Envelope not found.' };
  // The copy's formulas are the source's, their references renamed: one an
  // earlier version stored that the evaluator cannot read is refused here,
  // before anything is created, as the builder refuses it (fields/rules.ts).
  const formulaProblem = formulasProblem(source.fields);
  if (formulaProblem) return { error: `This envelope cannot be copied. ${formulaProblem}` };
  // Likewise a default or read-only flag stored before they were checked (fields/defaults.ts).
  const defaultsProblem = fieldDefaultsProblem(storedFieldDefaults(source.fields));
  if (defaultsProblem) return { error: `This envelope cannot be copied. ${defaultsProblem}` };
  // The copy keeps its own copy of every stamp image: held to the
  // organisation's budget before anything is created, and charged with each
  // field's row (addField), so a clone refused later costs only what it stored.
  try {
    await assertOrgStampRoom(ctx.orgId, stampImageBytes(source.fields));
  } catch (err) {
    if (err instanceof StampBudgetError) return { error: `This envelope cannot be copied. ${err.message}` };
    throw err;
  }

  // 1. New draft
  const draft = await createDraft(ctx, {
    title: `Copy of ${source.title}`.slice(0, 200),
    message: source.message ?? undefined,
  });

  // 2. Items — re-read each PDF buffer from storage and add via the same
  //    upload pipeline so storagePath is content-addressed (sha matches the
  //    source). A new EnvelopeItem row is created, with the page count of
  //    its canonical copy.
  //    The canonical copy made here may differ from the source's (a newer
  //    canonicalizer): the clone is a DRAFT, and its sender reviews the
  //    server's canonical copy on the draft page before sending it.
  const itemMap = new Map<string, string>(); // sourceItemId → newItemId
  for (const it of source.items) {
    try {
      const buf = await readPdfFromStorage(it.documentFile.storagePath);
      const { item: newItem } = await addEnvelopeFile({
        ctx,
        envelopeId: draft.id,
        buffer: Buffer.from(buf),
        declaredMime: 'application/pdf',
        filename: it.title,
      });
      itemMap.set(it.id, newItem.id);
    } catch (err) {
      if (!(err instanceof UploadValidationError)) throw err;
      log.warn({ sourceId, newId: draft.id, code: err.code }, 'clone document refused');
      return { error: `"${it.title}" could not be copied: ${err.message} The new draft "Copy of ${source.title}" is incomplete; delete it from your drafts.` };
    }
  }

  // 3. Recipients — preserve signingOrder + role + roleLabel. Routing
  //    condition (recipient.meta.condition.whenFieldId) will be remapped in
  //    a second pass once the field id map is built.
  const recipientMap = new Map<string, string>(); // sourceRecipId → newRecipId
  for (const r of source.recipients) {
    const created = await addRecipient({
      ctx,
      envelopeId: draft.id,
      email: r.email,
      name: r.name,
      signingOrder: r.signingOrder,
      role: r.recipientRole === 'CC' ? 'CC' : 'SIGNER',
    });
    recipientMap.set(r.id, created.id);
  }

  // 4. Fields — preserve everything except runtime state (value/filledAt).
  const fieldMap = new Map<string, string>(); // sourceFieldId → newFieldId
  for (const f of source.fields) {
    const newItemId = itemMap.get(f.envelopeItemId);
    const newRecipientId = recipientMap.get(f.recipientId);
    if (!newItemId || !newRecipientId) continue;
    let created: { id: string };
    try {
      created = await addField({
      ctx,
      envelopeItemId: newItemId,
      recipientId: newRecipientId,
      type: f.type,
      page: f.page,
      x: Number(f.x),
      y: Number(f.y),
      w: Number(f.w),
      h: Number(f.h),
      required: f.required,
      defaultValue: f.defaultValue ?? undefined,
      meta: (f.meta && typeof f.meta === 'object' ? f.meta : {}) as Record<string, unknown>,
      });
    } catch (err) {
      // Another request took the organisation past its stamp budget since the check above.
      if (!(err instanceof StampBudgetError)) throw err;
      return { error: `${err.message} The new draft "Copy of ${source.title}" is incomplete; delete it from your drafts.` };
    }
    fieldMap.set(f.id, created.id);
  }

  // 5. Remap cross-field references (condition.whenFieldId, formula refs)
  //    inside each new field's meta now that all DB ids exist.
  for (const f of source.fields) {
    const newId = fieldMap.get(f.id);
    if (!newId) continue;
    const meta = (f.meta && typeof f.meta === 'object' ? f.meta : {}) as {
      condition?: { whenFieldId: string; equals: string };
      formula?: string;
    };
    if (!meta.condition && !meta.formula) continue;
    const next: Record<string, unknown> = { ...meta };
    if (meta.condition) {
      const remappedSrc = fieldMap.get(meta.condition.whenFieldId);
      if (remappedSrc) {
        next.condition = { whenFieldId: remappedSrc, equals: meta.condition.equals };
      } else {
        delete next.condition;
      }
    }
    if (typeof meta.formula === 'string' && meta.formula) {
      // The evaluator's own references (`renameFormulaReferences`); every
      // formula was found readable above.
      next.formula = renameFormulaReferences(meta.formula, (ref) => fieldMap.get(ref) ?? ref) ?? meta.formula;
    }
    await prisma.field.update({
      where: { id: newId },
      data: { meta: next as Prisma.InputJsonValue },
    });
  }

  // 6. Remap recipient routing conditions.
  for (const r of source.recipients) {
    const newId = recipientMap.get(r.id);
    if (!newId) continue;
    const meta = (r.meta && typeof r.meta === 'object' ? r.meta : {}) as {
      condition?: { whenFieldId: string; equals: string };
    };
    if (!meta.condition) continue;
    const remappedSrc = fieldMap.get(meta.condition.whenFieldId);
    if (!remappedSrc) continue;
    await prisma.recipient.update({
      where: { id: newId },
      data: {
        meta: { condition: { whenFieldId: remappedSrc, equals: meta.condition.equals } } as Prisma.InputJsonValue,
      },
    });
  }

  // 7. Audit — record the clone on the SOURCE envelope so the sender can
  //    trace which copies came from this one.
  await recordEnvelopeEvent({
    envelopeId: source.id,
    type: 'envelope.cloned',
    actorUserId: session.user.id,
    data: { newEnvelopeId: draft.id },
  });

  log.info({ sourceId, newId: draft.id }, 'envelope cloned');
  redirect(`/dashboard/envelopes/${draft.id}`);
}

/**
 * Forward a completed envelope to additional email addresses by minting a
 * view-only share link that bypasses dashboard auth. The token is random
 * 32-byte base64url; valid until `expiresAt`. Each forwarded email gets the
 * same link (one share row per forward action). Expiration default 30 days.
 *
 * Auth: caller must own the source envelope (org match) and the envelope
 * must be COMPLETED. Anything else surfaces a clean error to the form.
 */
export interface ForwardActionState {
  ok: boolean;
  error?: string;
  success?: string;
  /** The addresses the mail reached, and those it could not be sent to. */
  delivered?: string[];
  failed?: string[];
}

/** Most addresses one share is forwarded to. */
const FORWARD_MAX_RECIPIENTS = 25;
/**
 * Longest `emails` text read: room for FORWARD_MAX_RECIPIENTS addresses of
 * the greatest length (320) with their separators, and little more. Nothing
 * else bounds the field below the request body limit, and megabytes of
 * addresses are megabytes of work before the recipient cap can refuse them.
 */
const FORWARD_EMAILS_MAX_LENGTH = 10_000;
const FORWARD_TOO_MANY_MESSAGE = `Forward to at most ${FORWARD_MAX_RECIPIENTS} recipients per share.`;

const ForwardSchema = z.object({
  envelopeId: z.string().min(1),
  emails: z
    .string()
    .max(FORWARD_EMAILS_MAX_LENGTH, `The recipient list is too long. ${FORWARD_TOO_MANY_MESSAGE}`)
    .trim()
    .min(3, 'Add at least one email address'),
  note: z.string().trim().max(1000).optional(),
  expiresInDays: z.coerce.number().int().min(1).max(365).optional().default(30),
});

export async function forwardCompletedAction(
  _prev: ForwardActionState,
  formData: FormData,
): Promise<ForwardActionState> {
  const log = childLogger({ action: 'envelope_forward' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  // Forwarding mails an outside share link to the sealed document, so it is
  // a send, not a read: VIEWERs may look but not distribute.
  if (!can({ userId: session.user.id, orgId: session.orgId, role: session.role }, 'envelope:send')) {
    log.warn({ userId: session.user.id, role: session.role }, 'forward refused: no send permission');
    return { ok: false, error: 'You do not have permission to forward documents.' };
  }

  const parsed = ForwardSchema.safeParse({
    envelopeId: formData.get('envelopeId'),
    emails: formData.get('emails'),
    note: formData.get('note') || undefined,
    expiresInDays: formData.get('expiresInDays') || undefined,
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid input.' };
  }

  const env = await prisma.envelope.findFirst({
    where: { id: parsed.data.envelopeId, orgId: session.orgId, deletedAt: null },
    include: { createdBy: true, org: true },
  });
  if (!env) return { ok: false, error: 'Envelope not found.' };
  if (env.status !== 'COMPLETED') {
    return { ok: false, error: 'Forward is only available on completed envelopes.' };
  }

  // Email parsing — accept comma, semicolon, or newline-separated input.
  // Keep validation strict so a typo doesn't quietly drop a recipient.
  // Repeats are dropped through a Set (one pass; the valid.includes() scan
  // this replaced was quadratic in the list), and the recipient cap is
  // checked on the count before any single address is.
  const distinct = new Set(
    parsed.data.emails
      .split(/[,;\n]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  if (distinct.size === 0) return { ok: false, error: 'Add at least one email address.' };
  if (distinct.size > FORWARD_MAX_RECIPIENTS) return { ok: false, error: FORWARD_TOO_MANY_MESSAGE };
  const valid = [...distinct];
  for (const e of valid) {
    // Length before anything reads the address, and an over-long one is not echoed back.
    if (e.length > EMAIL_ADDRESS_MAX) return { ok: false, error: EMAIL_ADDRESS_TOO_LONG_MESSAGE };
    if (!isEmailAddress(e)) {
      return { ok: false, error: `"${e}" is not a valid email address.` };
    }
  }

  const { sendMail, mayMailRecipient } = await import('@/lib/mail');
  const { envelopeForwardTemplate } = await import('@/lib/email/templates');
  const { getEnv } = await import('@/lib/env');
  const cryptoNode = await import('node:crypto');

  // Allowlist gate — enforced only in smtp_relay mode. Refuse the entire
  // action rather than silently dropping recipients — sender expects 100%
  // delivery or none.
  for (const e of valid) {
    if (!mayMailRecipient(e)) {
      return { ok: false, error: `Email allowlist refused "${e}". Update MAIL_ALLOWLIST or pick a different recipient.` };
    }
  }

  // The same form sent again after its mail failed is a retry of the share
  // it made, not another forward (src/lib/share/forward-retry.ts).
  const retry = await retryableForward({ envelopeId: env.id, userId: session.user.id, addresses: valid });
  let attempt: { shareId: string; token: string; expiresAt: Date; note: string | null };
  if (retry) {
    attempt = retry;
  } else {
    const token = cryptoNode.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + parsed.data.expiresInDays * 24 * 60 * 60 * 1000);
    // The share and its `envelope.forwarded` in one transaction, before any
    // mail: the chain decides under its lock whether it takes the event (so
    // concurrent forwards cannot pass the day's number together), and a
    // refused forward leaves no share behind.
    try {
      const shareId = await commitWithEnvelopeEvents(env.id, async (tx, record) => {
        const share = await tx.envelopeShare.create({
          data: {
            envelopeId: env.id,
            token,
            recipientEmails: valid.join(', '),
            note: parsed.data.note ?? null,
            createdById: session.user.id,
            expiresAt,
          },
        });
        // Where each address's mail stands, from the start: what a retry goes by.
        await queueForwardMails(tx, { orgId: env.orgId, envelopeId: env.id, shareId: share.id, addresses: valid });
        await record({
          envelopeId: env.id,
          type: 'envelope.forwarded',
          actorUserId: session.user.id,
          data: { shareId: share.id, recipientCount: valid.length, expiresAt: expiresAt.toISOString() },
        });
        return share.id;
      });
      attempt = { shareId, token, expiresAt, note: parsed.data.note ?? null };
    } catch (err) {
      const refused = chainRefusalMessage(err);
      if (refused) return { ok: false, error: refused };
      throw err;
    }
  }

  const viewUrl = `${getEnv().PUBLIC_URL}/share/${encodeURIComponent(attempt.token)}`;
  // The member who forwards is the sharer, and the author of the note: the
  // same user the share row records (`createdById`) and the share page names.
  // A retry is that user's too (retryableForward finds only their shares).
  // The envelope's creator, when someone else, is named only as the original
  // sender, so no colleague's name ever stands over another's note. A member
  // without a name is "A DocuRidge user": this mail goes outside the
  // organisation, and a member's email address is not ours to hand out.
  const memberName = (name: string | null | undefined) => name?.trim() || 'A DocuRidge user';
  const forwarderName = memberName(session.user.name);
  const originalSenderName =
    env.createdById !== session.user.id ? memberName(env.createdBy?.name) : undefined;

  // The addresses still to be mailed are claimed, one conditional update for
  // them all: an address is mailed by the one request that claimed it, so a
  // retry submitted twice mails nobody twice, and one already reached is
  // never claimed again.
  const claimed = await claimForwardMails({ envelopeId: env.id, shareId: attempt.shareId });
  if (claimed.length === 0) {
    return { ok: false, error: 'This forward is being mailed by another request right now. Reload in a moment to see how it went.' };
  }

  // Each address has its own outcome: a mail that is not delivered, or
  // whose sending throws, is a failure for that address and no reason to
  // stop mailing the rest.
  const delivered: string[] = [];
  const failed: string[] = [];
  for (const { id: mailId, toAddress: email } of claimed) {
    const tmpl = envelopeForwardTemplate({
      recipientEmail: email,
      forwarderName,
      originalSenderName,
      documentTitle: env.title,
      viewUrl,
      note: attempt.note ?? undefined,
      expiresAt: attempt.expiresAt,
      emailFooter: env.org?.emailFooter ?? undefined,
      brandColor: env.org?.brandColor ?? undefined,
    });
    try {
      const result = await sendMail({
        to: email,
        subject: tmpl.subject,
        text: tmpl.text,
        html: tmpl.html,
        orgId: env.orgId,
        envelopeId: env.id,
      });
      (result.delivered ? delivered : failed).push(email);
      await settleForwardMail(mailId, result.delivered);
    } catch (err) {
      log.error({ envelopeId: env.id, err: err instanceof Error ? err.name : 'unknown' }, 'forward mail failed');
      failed.push(email);
      await settleForwardMail(mailId, false).catch(() => undefined);
    }
  }

  // What happened to the mail is part of the record: the link exists, and
  // was counted, whether or not anyone received it.
  const outcome = forwardOutcome({ shareId: attempt.shareId, retry: !!retry, delivered: delivered.length, failed: failed.length });
  if (outcome) {
    await recordEnvelopeEvent({ envelopeId: env.id, type: outcome.type, actorUserId: session.user.id, data: outcome.data });
  }

  log.info({ envelopeId: env.id, delivered: delivered.length, failed: failed.length, retry: !!retry }, 'envelope forwarded');
  revalidatePath(`/dashboard/envelopes/${env.id}`);
  const count = (n: number) => `${n} recipient${n === 1 ? '' : 's'}`;
  if (failed.length > 0) {
    return {
      ok: false,
      delivered,
      failed,
      error:
        `${delivered.length > 0 ? `Forwarded to ${count(delivered.length)}, but the` : 'The'} email to ${failed.join(', ')} could not be sent. ` +
        'The link exists; forward to the same addresses again within 30 minutes to retry those, which does not count as another forward.',
    };
  }
  return { ok: true, delivered, failed, success: `${retry ? 'Sent again' : 'Forwarded'} to ${count(delivered.length)}.` };
}

/**
 * Turn off one share link of a completed envelope (see `revokeShare`): an
 * ADMIN of the org, or the SENDER who forwarded it or sent the envelope.
 * Recorded as `envelope.share_revoked`; from then on the link's page and
 * download refuse it. Not rate-limited: each link is revoked once, and
 * turning a leaked link off must never have to wait.
 */
export interface RevokeShareActionState {
  ok: boolean;
  error?: string;
  messageText?: string;
}

export async function revokeShareAction(
  _prev: RevokeShareActionState,
  formData: FormData,
): Promise<RevokeShareActionState> {
  const log = childLogger({ action: 'envelope_revoke_share' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const envelopeId = String(formData.get('envelopeId') ?? '').trim();
  const shareId = String(formData.get('shareId') ?? '').trim();
  if (!envelopeId || !shareId) return { ok: false, error: 'Share link not found.' };

  try {
    const outcome = await revokeShare({ ctx, envelopeId, shareId });
    log.info({ envelopeId, shareId, outcome }, 'share link revoked');
    revalidatePath(`/dashboard/envelopes/${envelopeId}`);
    return {
      ok: true,
      messageText: outcome === 'revoked' ? 'Link revoked. It no longer opens the document.' : 'This link was already revoked.',
    };
  } catch (err) {
    if (err instanceof AuthorizationError) {
      log.warn({ envelopeId, shareId, userId: ctx.userId, role: ctx.role }, 'share revoke refused');
      return { ok: false, error: 'Only the member who forwarded this link, the envelope\'s sender or an org admin can revoke it.' };
    }
    if (err instanceof ShareNotFoundError) return { ok: false, error: err.message };
    const message = err instanceof Error ? err.message : 'Failed to revoke the link.';
    log.error({ err: message, envelopeId, shareId }, 'share revoke failed');
    return { ok: false, error: 'The link could not be revoked. Try again.' };
  }
}

/**
 * Bulk-void a set of in-progress envelopes. Each id must belong to the
 * caller's org and be in SENT or IN_PROGRESS — anything else is silently
 * skipped (we don't error the whole batch on one mismatch). Reason is
 * shared across all voided envelopes; defaults to "Voided in bulk by sender".
 * The UI sends no reason, but a crafted form can: it is held to the single
 * void's VOID_REASON_MAX, and an oversized one refuses the whole batch
 * before anything is read or written.
 */
export async function bulkVoidAction(formData: FormData): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error('Sign in required.');
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  const ids = formData.getAll('ids').map(String).filter(Boolean);
  const parsedReason = z
    .string()
    .trim()
    .max(VOID_REASON_MAX, VOID_REASON_TOO_LONG_MESSAGE)
    .safeParse(String(formData.get('reason') ?? ''));
  if (!parsedReason.success) {
    throw new Error(parsedReason.error.errors[0]?.message ?? VOID_REASON_TOO_LONG_MESSAGE);
  }
  const reason = parsedReason.data || DEFAULT_BULK_VOID_REASON;
  if (ids.length === 0) return;

  // Authz + status filter via a single query.
  const eligible = await prisma.envelope.findMany({
    where: {
      id: { in: ids },
      orgId: session.orgId,
      deletedAt: null,
      status: { in: ['SENT', 'IN_PROGRESS'] },
    },
    select: { id: true },
  });
  for (const e of eligible) {
    try { await voidEnvelope({ ctx, envelopeId: e.id, reason }); } catch { /* skip individual failures */ }
  }
  revalidatePath('/dashboard/envelopes');
  revalidatePath('/dashboard/sent');
}

/**
 * Bulk soft-delete drafts and templates. Only rows with status === DRAFT in
 * the caller's org are candidates; sent / in-progress / completed envelopes
 * are skipped (they need to be voided instead, intentionally).
 *
 * Each row is authorized on its own — `envelope:delete` for DOCUMENT drafts,
 * `template:delete` for TEMPLATE rows (both owner-scoped for SENDER) — and
 * rows the caller may not delete are skipped, as bulkVoidAction skips rows
 * voidEnvelope refuses. Every deletion is recorded as `envelope.deleted`.
 */
export async function bulkDeleteDraftsAction(formData: FormData): Promise<void> {
  const log = childLogger({ action: 'envelope_bulk_delete' });
  const session = await getSession();
  if (!session) throw new Error('Sign in required.');
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  const ids = [...new Set(formData.getAll('ids').map(String).filter(Boolean))];
  if (ids.length === 0) return;

  const candidates = await prisma.envelope.findMany({
    where: {
      id: { in: ids },
      orgId: session.orgId,
      deletedAt: null,
      status: 'DRAFT',
    },
    select: { id: true, orgId: true, type: true, createdById: true },
  });

  const refused: string[] = [];
  const deleted: string[] = [];
  for (const e of candidates) {
    const action = e.type === 'TEMPLATE' ? 'template:delete' : 'envelope:delete';
    if (!can(ctx, action, { orgId: e.orgId, createdById: e.createdById })) {
      refused.push(e.id);
      continue;
    }
    try {
      await commitWithEnvelopeEvents(e.id, async (tx, record) => {
        // Re-check org + DRAFT inside the write so a row sent since the read
        // above is left alone.
        const res = await tx.envelope.updateMany({
          where: { id: e.id, orgId: session.orgId, deletedAt: null, status: 'DRAFT' },
          data: { deletedAt: new Date() },
        });
        if (res.count === 0) return;
        await record({
          envelopeId: e.id,
          type: 'envelope.deleted',
          actorUserId: session.user.id,
          data: { kind: e.type },
        });
      });
      deleted.push(e.id);
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err), envelopeId: e.id }, 'delete failed');
    }
  }
  // The documents only these held are removed from storage, and from the
  // organisation's storage count (storage-reclaim.ts). Best effort: the
  // operator's sweep finds whatever is left.
  await reclaimDeletedEnvelopes(session.orgId, deleted).catch((err: unknown) => {
    log.error({ err: err instanceof Error ? err.name : 'unknown' }, 'reclaiming deleted documents failed');
  });
  if (refused.length > 0) {
    log.warn({ userId: ctx.userId, role: ctx.role, refused }, 'bulk delete skipped rows the caller may not delete');
  }
  revalidatePath('/dashboard/envelopes');
  revalidatePath('/dashboard/drafts');
  revalidatePath('/dashboard/templates');
}

/**
 * Correct a sent, unsigned envelope (DocuSign-style envelope correction).
 * Operations, each recorded in the audit chain as `envelope.corrected` with
 * before/after detail:
 *
 *   - updateDetails  — message and/or expiration (SENT / IN_PROGRESS only)
 *   - addRecipient   — appends at the end of the pending sequence
 *                      (signingOrder = max+1), mints a token, sends the invite
 *   - replaceRecipient — pending (NOT_SIGNED) recipients only; the row is
 *                      mutated in place (fields stay assigned), the old token
 *                      is revoked by pinning a fresh jti, and the invite is
 *                      re-sent to the new address
 *   - removeRecipient — pending recipients only; refused if it would leave
 *                      the envelope with no remaining signer
 *
 * Auth: `envelope:correct` — the envelope's creator (SENDER) or any org
 * ADMIN, the same ownership rule as void. Draft editing (`envelope:update`)
 * is org-shared, but a correction rewrites who signs an envelope another
 * sender is responsible for. COMPLETED / DECLINED / VOIDED / EXPIRED
 * envelopes refuse every mutation.
 */
export interface CorrectEnvelopeState {
  ok: boolean;
  error?: string;
  corrected?: boolean;
  messageText?: string;
}

export async function correctEnvelopeAction(
  _prev: CorrectEnvelopeState,
  formData: FormData,
): Promise<CorrectEnvelopeState> {
  const log = childLogger({ action: 'envelope_correct' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const parsed = CorrectEnvelopeSchema.safeParse({
    envelopeId: formData.get('envelopeId'),
    operation: formData.get('operation'),
    recipientId: formData.get('recipientId') || undefined,
    name: formData.get('name') || undefined,
    email: formData.get('email') || undefined,
    role: formData.get('role') || undefined,
    message: formData.get('message') || undefined,
    expiration: formData.get('expiration') || undefined,
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid request.' };
  }
  const input = parsed.data;

  try {
    const env = await prisma.envelope.findFirst({
      where: { id: input.envelopeId, orgId: session.orgId, deletedAt: null },
      include: {
        recipients: { orderBy: { signingOrder: 'asc' } },
        meta: true,
        createdBy: true,
        org: true,
      },
    });
    if (!env) return { ok: false, error: 'Envelope not found.' };
    // Owner-scoped like void: a SENDER may correct only envelopes they
    // created. Checked before any write, invite or audit event.
    if (!can(ctx, 'envelope:correct', { orgId: env.orgId, createdById: env.createdById })) {
      log.warn({ envelopeId: env.id, userId: ctx.userId, role: ctx.role }, 'correction refused: not owner');
      return { ok: false, error: "Only the envelope's sender or an org admin can correct it." };
    }
    if (!canCorrectEnvelope(env.status)) {
      return { ok: false, error: 'This envelope can no longer be corrected.' };
    }

    // Shared invite context — mirrors sendEnvelope's sender-name resolution
    // and dispatches through the exact same path as the initial send.
    const senderName =
      env.org?.senderEmailFromName?.trim() || env.createdBy?.name || 'A DocuRidge sender';
    const inviteArgs = {
      envelopeId: env.id,
      orgId: env.orgId,
      senderName,
      documentTitle: env.title,
      message: env.message ?? undefined,
      expiresAt: env.expiresAt ?? undefined,
      emailSubjectOverride: env.meta?.emailSubject ?? undefined,
      emailFooter: env.org?.emailFooter ?? undefined,
      brandColor: env.org?.brandColor ?? undefined,
    };

    if (input.operation === 'updateDetails') {
      let changed = false;

      const nextMessage = input.message ?? '';
      if (nextMessage !== (env.message ?? '')) {
        await commitWithEnvelopeEvents(env.id, async (tx, record) => {
          await tx.envelope.update({
            where: { id: env.id },
            data: { message: nextMessage || null },
          });
          await record({
            envelopeId: env.id,
            type: 'envelope.corrected',
            actorUserId: session.user.id,
            data: { operation: 'updateMessage', before: env.message, after: nextMessage || null },
          });
        });
        changed = true;
      }

      const exp = parseExpirationInput(input.expiration);
      if (!exp.ok) return { ok: false, error: exp.error };
      const day = (d: Date | null) =>
        d ? new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() : null;
      if (day(exp.value) !== day(env.expiresAt)) {
        await commitWithEnvelopeEvents(env.id, async (tx, record) => {
          await tx.envelope.update({
            where: { id: env.id },
            data: { expiresAt: exp.value },
          });
          await record({
            envelopeId: env.id,
            type: 'envelope.corrected',
            actorUserId: session.user.id,
            data: {
              operation: 'updateExpiration',
              before: env.expiresAt?.toISOString() ?? null,
              after: exp.value?.toISOString() ?? null,
            },
          });
        });
        changed = true;
      }

      revalidatePath(`/dashboard/envelopes/${env.id}`);
      return changed
        ? { ok: true, corrected: true, messageText: 'Envelope corrected.' }
        : { ok: true, corrected: false, messageText: 'No changes to save.' };
    }

    // Adding or replacing a recipient issues a signing link. An envelope past
    // its deadline cannot have one (the pin refuses), so it is expired here,
    // before anything is written, instead of gaining a recipient nobody mails.
    if ((input.operation === 'addRecipient' || input.operation === 'replaceRecipient')
        && env.expiresAt && env.expiresAt.getTime() <= Date.now()) {
      await expireEnvelope(env.id);
      revalidatePath(`/dashboard/envelopes/${env.id}`);
      return { ok: false, error: 'This envelope has expired, so its recipients can no longer be changed.' };
    }

    if (input.operation === 'addRecipient') {
      const maxOrder = env.recipients.reduce((m, r) => Math.max(m, r.signingOrder), 0);
      const recipient = await commitWithEnvelopeEvents(env.id, async (tx, record) => {
        // The rows as they are, before this one is added, held to the layout
        // the chain last recorded (with its lock held): only then is the
        // layout after the change worth recording.
        const checked = await checkLayoutBeforeChange(tx, env.id);
        const created = await tx.recipient.create({
          data: {
            envelopeId: env.id,
            email: input.email!.toLowerCase(),
            name: input.name!,
            recipientRole: input.role ?? 'SIGNER',
            signingOrder: maxOrder + 1,
          },
        });
        // With the layout as it is now, which the seal holds the recipients to.
        await record(await withLayout(tx, {
          envelopeId: env.id,
          type: 'envelope.corrected',
          actorUserId: session.user.id,
          data: {
            operation: 'addRecipient',
            recipient: {
              id: created.id,
              name: created.name,
              email: created.email,
              role: created.recipientRole,
            },
            signingOrder: created.signingOrder,
          },
        }, checked, {
          kind: 'add',
          recipient: {
            id: created.id, recipientRole: created.recipientRole, name: created.name, email: created.email,
            signingOrder: created.signingOrder,
          },
        }));
        return created;
      });
      // CC / VIEWER roles hold no signing turn — they're notified at
      // completion instead of getting an invite now.
      const invite = isActionableRole(recipient.recipientRole)
        ? await dispatchSigningInvite({
            ...inviteArgs,
            recipientId: recipient.id,
            recipientEmail: recipient.email,
            recipientName: recipient.name,
          })
        : null;
      revalidatePath(`/dashboard/envelopes/${env.id}`);
      return {
        ok: true,
        corrected: true,
        messageText: `Added ${recipient.name}${inviteSentence(invite)}`,
      };
    }

    if (input.operation === 'replaceRecipient') {
      const recipient = env.recipients.find((r) => r.id === input.recipientId);
      if (!recipient) return { ok: false, error: 'Recipient not found.' };
      if (!canMutateRecipient(recipient)) {
        return { ok: false, error: 'Only recipients who have not signed yet can be replaced.' };
      }
      const from = { name: recipient.name, email: recipient.email };
      const to = { name: input.name!, email: input.email!.toLowerCase() };
      // Non-actionable roles hold no signing link, so no invite follows.
      const invite = await rebindRecipient({
        recipientId: recipient.id,
        from,
        to,
        data: { lastReminderSentAt: null },
        event: {
          envelopeId: env.id,
          type: 'envelope.corrected',
          actorUserId: session.user.id,
          actorRecipientId: recipient.id,
          data: { operation: 'replaceRecipient', recipientId: recipient.id, from, to },
        },
        invite: isActionableRole(recipient.recipientRole) ? inviteArgs : null,
      });
      revalidatePath(`/dashboard/envelopes/${env.id}`);
      return {
        ok: true,
        corrected: true,
        messageText: `Replaced ${from.email} with ${to.email}${inviteSentence(invite)}`,
      };
    }

    // removeRecipient
    const recipient = env.recipients.find((r) => r.id === input.recipientId);
    if (!recipient) return { ok: false, error: 'Recipient not found.' };
    const removable = canRemoveRecipient({ recipient, recipients: env.recipients });
    if (!removable.ok) return { ok: false, error: removable.reason };
    // The recipient's fields can't be filled by anyone else — drop them so
    // the required-field gate and the seal step never see orphans. The
    // delete is refused if the recipient signed in the meantime.
    await removePendingRecipient({
      envelopeId: env.id,
      recipientId: recipient.id,
      event: {
        envelopeId: env.id,
        type: 'envelope.corrected',
        actorUserId: session.user.id,
        data: {
          operation: 'removeRecipient',
          recipient: {
            id: recipient.id,
            name: recipient.name,
            email: recipient.email,
            role: recipient.recipientRole,
          },
        },
      },
    });
    revalidatePath(`/dashboard/envelopes/${env.id}`);
    return {
      ok: true,
      corrected: true,
      messageText: `Removed ${recipient.name} (${recipient.email}).`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to correct envelope';
    log.error({ err: message, envelopeId: input.envelopeId }, 'correction failed');
    return { ok: false, error: message };
  }
}
