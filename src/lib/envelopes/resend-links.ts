import { prisma } from '../prisma';
import { authorize, type AuthnContext } from '../authz/can';
import { assertBulkResendAllowed } from '../audit/chain-budget';
import { dispatchSigningInvite, expireEnvelope } from './lifecycle';

/**
 * Give every signer who is waiting on an envelope a new signing link.
 *
 * For when the links already sent can no longer work, above all after
 * JWS_SIGNING_TOKEN_SECRET was rotated (DEPLOYMENT.md §6): every outstanding
 * link is then dead at once. "Send reminder" is not the tool for that: it
 * mails one recipient per click, and on an envelope sent to everyone at once
 * always the same one, so the other signers would keep their dead links.
 *
 * This mails real people, so it is never automatic and never implied: one
 * envelope, on an explicit request by someone who may send it.
 *
 *   - Who gets a link: exactly the recipients whose turn it is. Everyone who
 *     has not signed when the envelope went to all at once (PARALLEL); the
 *     one recipient who is up when it goes in order (SEQUENTIAL), since
 *     later ones have no link yet and get theirs when their turn comes.
 *   - Once each: a recipient is claimed with one conditional UPDATE before
 *     anything is minted or mailed, and a recipient who was sent a link or a
 *     reminder within RESEND_COOLDOWN_MS is not claimed. Two requests at the
 *     same moment, or a second click, cannot mail anyone twice.
 *   - Each mail goes through the same mint, pin, template and mail path as
 *     the original invitation (`dispatchSigningInvite`), so the new link
 *     replaces the old one, and is recorded as `email.sent` or
 *     `email.failed` carrying the user who asked and `resend: true`.
 *   - The audit chain decides, once and before anyone is claimed or mailed,
 *     whether and to whom (`assertBulkResendAllowed`): a few uses per
 *     envelope a day, and, on a chain at its append ceiling, only the
 *     recipients who still have a reserved mail. A mail that could not be
 *     recorded is not sent, and whoever was left out is reported by name.
 */

/** A recipient sent a link or reminder more recently than this is left alone. */
export const RESEND_COOLDOWN_MS = 10 * 60_000;

const ACTIONABLE_ROLES: readonly string[] = ['SIGNER', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER'];

export interface ResendLinksResult {
  /** Names of the recipients a new link was mailed to. */
  sent: string[];
  /** Mail was refused or failed; "Send reminder" retries these. */
  failed: string[];
  /** Sent a link or reminder within the cooldown, or changed while this ran. */
  skipped: string[];
  /** Not mailed: the audit chain is full and this recipient's reserved mails are used up. */
  notRecordable: string[];
}

export async function resendSigningLinks(args: {
  ctx: AuthnContext;
  envelopeId: string;
  now?: Date;
}): Promise<ResendLinksResult> {
  const env = await prisma.envelope.findFirst({
    where: { id: args.envelopeId, orgId: args.ctx.orgId, deletedAt: null },
    include: { recipients: { orderBy: { signingOrder: 'asc' } }, meta: true },
  });
  if (!env) throw new Error('Envelope not found');
  authorize(args.ctx, 'envelope:send', { orgId: env.orgId, createdById: env.createdById });

  if (env.status !== 'SENT' && env.status !== 'IN_PROGRESS') {
    throw new Error('Signing links can only be resent while the envelope is awaiting signature.');
  }
  if (env.expiresAt && env.expiresAt.getTime() <= Date.now()) {
    await expireEnvelope(env.id);
    throw new Error('This envelope has expired, so no links were sent.');
  }

  const pending = env.recipients.filter(
    (r) => ACTIONABLE_ROLES.includes(r.recipientRole) && r.signingStatus === 'NOT_SIGNED',
  );
  const due = env.routingMode === 'PARALLEL' ? pending : pending.slice(0, 1);
  if (due.length === 0) throw new Error('No pending signer to send a link to.');

  // The chain's rule, once, before anyone is claimed or mailed. Throws when
  // this envelope's resends for the day are used up, or when no one who is
  // due can still have a mail recorded.
  const grant = await assertBulkResendAllowed(env.id, due.map((r) => r.id), args.now);
  const allowed = new Set(grant.recipientIds);

  const [sender, org] = await Promise.all([
    prisma.user.findUnique({ where: { id: env.createdById } }),
    prisma.organisation.findUnique({ where: { id: env.orgId } }),
  ]);
  const senderName = org?.senderEmailFromName?.trim() || sender?.name || 'A DocuRidge sender';

  const result: ResendLinksResult = { sent: [], failed: [], skipped: [], notRecordable: [] };
  const now = args.now ?? new Date();
  for (const recipient of due) {
    if (!allowed.has(recipient.id)) {
      result.notRecordable.push(recipient.name);
      continue;
    }
    // The claim. Only one request can move lastReminderSentAt across the
    // cooldown for this row, and only while the row is still this person's
    // and still unsigned.
    const claimed = await prisma.recipient.updateMany({
      where: {
        id: recipient.id,
        envelopeId: env.id,
        signingStatus: 'NOT_SIGNED',
        email: recipient.email,
        OR: [{ lastReminderSentAt: null }, { lastReminderSentAt: { lt: new Date(now.getTime() - RESEND_COOLDOWN_MS) } }],
      },
      data: { lastReminderSentAt: now },
    });
    if (claimed.count === 0) {
      result.skipped.push(recipient.name);
      continue;
    }
    await dispatchSigningInvite(
      {
        envelopeId: env.id,
        orgId: env.orgId,
        recipientId: recipient.id,
        recipientEmail: recipient.email,
        recipientName: recipient.name,
        senderName,
        documentTitle: env.title,
        message: env.message ?? undefined,
        expiresAt: env.expiresAt ?? undefined,
        emailSubjectOverride: env.meta?.emailSubject ?? undefined,
        emailFooter: org?.emailFooter ?? undefined,
        brandColor: org?.brandColor ?? undefined,
      },
      recipient.tokenJti,
      // The event names the row (actorRecipientId, which the chain's rule
      // counts by) and the user who asked; `eventData` is how uses are counted.
      { actorUserId: args.ctx.userId, data: { resend: true, ...grant.eventData } },
    );
    // dispatchSigningInvite reports through the row: a new jti means the link
    // was replaced, and sendStatus says what the mail backend answered.
    const after = await prisma.recipient.findUnique({
      where: { id: recipient.id },
      select: { tokenJti: true, sendStatus: true },
    });
    if (!after || after.tokenJti === recipient.tokenJti) result.skipped.push(recipient.name);
    else if (after.sendStatus === 'SENT') result.sent.push(recipient.name);
    else result.failed.push(recipient.name);
  }
  return result;
}
