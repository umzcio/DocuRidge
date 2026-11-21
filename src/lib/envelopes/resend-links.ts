import { randomBytes } from 'node:crypto';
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
 * envelope, on an explicit request by its sender or an admin of its org.
 *
 *   - Who gets a link: exactly the recipients whose turn it is. Everyone who
 *     has not signed when the envelope went to all at once (PARALLEL); the
 *     one recipient who is up when it goes in order (SEQUENTIAL), since
 *     later ones have no link yet and get theirs when their turn comes.
 *   - Only while the envelope is open. Whether it is (awaiting signature,
 *     not past its deadline) is part of the statement that claims each
 *     recipient, and of the one that pins the new link (`pinSigningToken`),
 *     so once it is voided, declined or expired mid-run nobody further is
 *     claimed, pinned or mailed.
 *   - Once each: a recipient is claimed with one conditional UPDATE before
 *     anything is minted or mailed, and one who was sent an invitation, a
 *     link or a reminder within RESEND_COOLDOWN_MS is not claimed. The time
 *     written is that of the claim itself. Two requests at the same moment,
 *     or a second click, cannot mail anyone twice.
 *   - Each mail goes through the same mint, pin, template and mail path as
 *     the original invitation (`dispatchSigningInvite`), and is recorded as
 *     `email.sent` or `email.failed` naming the recipient row, the user who
 *     asked, and this run (`resendId`).
 *   - A mail the backend did not accept changes nothing for its recipient:
 *     the link they had is put back (a new one that never arrived must not
 *     replace it) and so is their cooldown, so the next click or "Send
 *     reminder" tries them again.
 *   - The audit chain decides, once and before anyone is claimed or mailed,
 *     whether and to whom (`assertBulkResendAllowed`).
 *   - Bounded in time: mails go out RESEND_CONCURRENCY at a time, no new one
 *     is started after RESEND_BUDGET_MS, a mail still in flight is waited
 *     for RESEND_MAIL_WAIT_MS at most, and a batch in which no mail got
 *     through ends the run. The worst case is therefore under
 *     RESEND_BUDGET_MS + RESEND_MAIL_WAIT_MS however many recipients there
 *     are and however slow the mail server is. Whatever was still in flight
 *     finishes on its own and is recorded; the envelope page shows the
 *     outcome of the last run from those records (`lastResend`).
 */

/** A recipient mailed an invitation, link or reminder more recently than this is left alone. */
export const RESEND_COOLDOWN_MS = 10 * 60_000;
/** Mails in flight at once. */
export const RESEND_CONCURRENCY = 8;
/** No new mail is started this long after the run began. */
export const RESEND_BUDGET_MS = 30_000;
/** How long the run waits for one mail before reporting it as still in progress. */
export const RESEND_MAIL_WAIT_MS = 15_000;

const ACTIONABLE_ROLES: readonly string[] = ['SIGNER', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER'];
const OPEN_STATUSES = ['SENT', 'IN_PROGRESS'] as const;

export interface ResendLinksResult {
  /** Names of the recipients a new link was mailed to. Their earlier links no longer work. */
  sent: string[];
  /** The mail backend did not accept the mail. The link they had was put back. */
  failed: string[];
  /** Mailed an invitation, link or reminder within the cooldown: left alone. */
  recentlyMailed: string[];
  /** Signed, replaced, or the envelope closed, while this ran: not mailed. */
  changed: string[];
  /** Not mailed: the audit chain is full and this recipient's reserved mails are used up. */
  notRecordable: string[];
  /** The mail was handed over but its outcome was not known in time; the envelope page will show it. */
  inProgress: string[];
  /** Not attempted: the run ran out of time, or the mail server was not accepting mail. */
  notReached: string[];
}

type Outcome = 'sent' | 'failed' | 'recentlyMailed' | 'changed';

export async function resendSigningLinks(args: {
  ctx: AuthnContext;
  envelopeId: string;
  /** The clock, for tests. */
  now?: () => Date;
}): Promise<ResendLinksResult> {
  const clock = args.now ?? (() => new Date());
  const env = await prisma.envelope.findFirst({
    where: { id: args.envelopeId, orgId: args.ctx.orgId, deletedAt: null },
    include: { recipients: { orderBy: { signingOrder: 'asc' } }, meta: true },
  });
  if (!env) throw new Error('Envelope not found');
  authorize(args.ctx, 'envelope:resend_links', { orgId: env.orgId, createdById: env.createdById });

  if (env.status !== 'SENT' && env.status !== 'IN_PROGRESS') {
    throw new Error('Signing links can only be resent while the envelope is awaiting signature.');
  }
  if (env.expiresAt && env.expiresAt.getTime() <= clock().getTime()) {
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
  const grant = await assertBulkResendAllowed(env.id, due.map((r) => r.id), clock());
  const allowed = new Set(grant.recipientIds);
  // Names this run in every event it records, so its outcome can be read back.
  const resendId = randomBytes(9).toString('base64url');

  const [sender, org] = await Promise.all([
    prisma.user.findUnique({ where: { id: env.createdById } }),
    prisma.organisation.findUnique({ where: { id: env.orgId } }),
  ]);
  const senderName = org?.senderEmailFromName?.trim() || sender?.name || 'A DocuRidge sender';

  type Due = (typeof due)[number];

  /** Claim, mail and settle one recipient. Never throws. */
  async function mailOne(recipient: Due): Promise<Outcome> {
    const claimedAt = clock();
    const cutoff = new Date(claimedAt.getTime() - RESEND_COOLDOWN_MS);
    // The claim. One statement decides that the row is still this person's
    // and unsigned, that nothing was mailed to it within the cooldown (a
    // reminder or resend moves lastReminderSentAt; an invitation at send,
    // advance or correction moves sentAt), and that the envelope is still
    // open. Only one request can move lastReminderSentAt across the cooldown.
    const open = { status: { in: [...OPEN_STATUSES] }, OR: [{ expiresAt: null }, { expiresAt: { gt: claimedAt } }] };
    const stillDue = { id: recipient.id, envelopeId: env!.id, signingStatus: 'NOT_SIGNED', email: recipient.email } as const;
    const claimed = await prisma.recipient.updateMany({
      where: {
        ...stillDue,
        envelope: open,
        AND: [
          { OR: [{ lastReminderSentAt: null }, { lastReminderSentAt: { lt: cutoff } }] },
          { OR: [{ sentAt: null }, { sentAt: { lt: cutoff } }] },
        ],
      },
      data: { lastReminderSentAt: claimedAt },
    });
    if (claimed.count === 0) {
      // Which of the two it was decides what the sender is told.
      const row = await prisma.recipient.findFirst({ where: { ...stillDue, envelope: open } });
      return row ? 'recentlyMailed' : 'changed';
    }

    let threw = false;
    try {
      await dispatchSigningInvite(
        {
          envelopeId: env!.id,
          orgId: env!.orgId,
          recipientId: recipient.id,
          recipientEmail: recipient.email,
          recipientName: recipient.name,
          senderName,
          documentTitle: env!.title,
          message: env!.message ?? undefined,
          expiresAt: env!.expiresAt ?? undefined,
          emailSubjectOverride: env!.meta?.emailSubject ?? undefined,
          emailFooter: org?.emailFooter ?? undefined,
          brandColor: org?.brandColor ?? undefined,
        },
        recipient.tokenJti,
        // The event names the row (actorRecipientId, which the chain's rule
        // counts by) and the user who asked; `eventData` is how uses are counted.
        { actorUserId: args.ctx.userId, data: { resend: true, resendId, ...grant.eventData } },
      );
    } catch {
      threw = true;
    }
    // dispatchSigningInvite reports through the row: a new jti means the link
    // was replaced, and sendStatus says what the mail backend answered.
    const after = await prisma.recipient.findUnique({
      where: { id: recipient.id },
      select: { tokenJti: true, sendStatus: true },
    });
    const pinned = !!after && after.tokenJti !== recipient.tokenJti;
    if (pinned && !threw && after.sendStatus === 'SENT') return 'sent';

    // Not delivered. Put back what the recipient had: the cooldown, so they
    // can be tried again at once, and the link, so a mail that never arrived
    // has not cost them a link that worked. Each only if it is still ours.
    await prisma.recipient.updateMany({
      where: { id: recipient.id, lastReminderSentAt: claimedAt },
      data: { lastReminderSentAt: recipient.lastReminderSentAt },
    });
    if (!pinned) return threw ? 'failed' : 'changed';
    await prisma.recipient.updateMany({
      where: { id: recipient.id, tokenJti: after.tokenJti, signingStatus: 'NOT_SIGNED' },
      data: { tokenJti: recipient.tokenJti, currentTokenExpiresAt: recipient.currentTokenExpiresAt },
    });
    return 'failed';
  }

  const result: ResendLinksResult = {
    sent: [], failed: [], recentlyMailed: [], changed: [], notRecordable: [], inProgress: [], notReached: [],
  };
  const queue: Due[] = [];
  for (const recipient of due) {
    if (allowed.has(recipient.id)) queue.push(recipient);
    else result.notRecordable.push(recipient.name);
  }

  const startedAt = Date.now();
  const timedOut = Symbol('timed out');
  while (queue.length > 0) {
    if (Date.now() - startedAt >= RESEND_BUDGET_MS) break;
    const batch = queue.splice(0, RESEND_CONCURRENCY);
    const outcomes = await Promise.all(
      batch.map((recipient) => {
        let timer: ReturnType<typeof setTimeout>;
        const waited = new Promise<typeof timedOut>((resolve) => {
          timer = setTimeout(() => resolve(timedOut), RESEND_MAIL_WAIT_MS);
        });
        // mailOne never rejects; past the wait it finishes on its own.
        return Promise.race([mailOne(recipient).catch((): Outcome => 'failed'), waited]).finally(() => clearTimeout(timer));
      }),
    );
    outcomes.forEach((outcome, i) => {
      result[outcome === timedOut ? 'inProgress' : outcome].push(batch[i]!.name);
    });
    // A whole batch with nothing delivered and at least one mail failed or
    // stuck: the mail server is not taking mail, so the rest are not tried.
    const delivered = outcomes.some((o) => o === 'sent');
    const stuck = outcomes.some((o) => o === 'failed' || o === timedOut);
    if (!delivered && stuck) break;
  }
  for (const recipient of queue) result.notReached.push(recipient.name);
  return result;
}

const count = (names: string[]) => `${names.length} signer${names.length === 1 ? '' : 's'}`;
const list = (names: string[]) => names.join(', ');

/**
 * What a run did, in the sender's words. Every sentence is exact about who
 * has a working link afterwards: the people named may be waiting on it.
 */
export function describeResend(result: ResendLinksResult): string {
  const parts: string[] = [];
  if (result.sent.length > 0) {
    parts.push(`New signing links sent to ${count(result.sent)}. Their earlier links no longer work.`);
  }
  if (result.failed.length > 0) {
    parts.push(
      `The email to ${list(result.failed)} was not delivered. No new link reached them, and the link they had before was left as it was: it works only if it worked before. Use Send reminder to mail each of them a new one.`,
    );
  }
  if (result.inProgress.length > 0) {
    parts.push(
      `The email to ${list(result.inProgress)} is still being delivered. Reload this page in a minute to see whether it went out.`,
    );
  }
  if (result.notReached.length > 0) {
    parts.push(
      `${list(result.notReached)}: not mailed, because ${result.failed.length + result.inProgress.length > 0 ? 'the mail server was not accepting mail' : 'this took too long'}. Their links are unchanged. Click Resend signing links again to continue with them.`,
    );
  }
  if (result.recentlyMailed.length > 0) {
    parts.push(
      `${list(result.recentlyMailed)}: not mailed again, because ${result.recentlyMailed.length === 1 ? 'an email with a signing link was' : 'emails with signing links were'} sent to them in the last 10 minutes.`,
    );
  }
  if (result.changed.length > 0) {
    parts.push(`${list(result.changed)}: not mailed, because they signed, were replaced, or the document was closed in the meantime.`);
  }
  if (result.notRecordable.length > 0) {
    parts.push(
      `${list(result.notRecordable)}: not mailed, because this document's audit trail is full and cannot record another email to them. Their links are unchanged. If those links no longer work, void the document and send a new copy.`,
    );
  }
  return parts.join(' ');
}

/** One past run of `resendSigningLinks`, read back from the envelope's audit events. */
export interface LastResend {
  at: Date;
  byUserId: string | null;
  /** Recipient row ids. */
  sent: string[];
  failed: string[];
}

/**
 * The most recent resend recorded among `events` (an envelope's chain, in
 * order): who was mailed and whose mail failed. This is how the outcome
 * reaches the sender when the request that started the run did not live to
 * report it (a proxy timeout), or reported some mails as still in progress.
 */
export function lastResend(
  events: ReadonlyArray<{ type: string; createdAt: Date; actorUserId: string | null; actorRecipientId: string | null; data: unknown }>,
): LastResend | null {
  const idOf = (data: unknown): string | null => {
    const id = data && typeof data === 'object' ? (data as Record<string, unknown>).resendId : null;
    return typeof id === 'string' ? id : null;
  };
  const mails = events.filter((e) => (e.type === 'email.sent' || e.type === 'email.failed') && idOf(e.data));
  const last = mails[mails.length - 1];
  if (!last) return null;
  const run = mails.filter((e) => idOf(e.data) === idOf(last.data));
  const rows = (type: string) => run.filter((e) => e.type === type && e.actorRecipientId).map((e) => e.actorRecipientId!);
  return { at: run[0]!.createdAt, byUserId: last.actorUserId, sent: rows('email.sent'), failed: rows('email.failed') };
}
