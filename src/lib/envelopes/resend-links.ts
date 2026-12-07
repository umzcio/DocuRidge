import { randomBytes } from 'node:crypto';
import { prisma } from '../prisma';
import { authorize, type AuthnContext } from '../authz/can';
import { assertBulkResendAllowed } from '../audit/chain-budget';
import { dispatchSigningInvite, expireEnvelope, openEnvelopeFilter, type InviteOutcome } from './lifecycle';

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
 *   - Each recipient is read again in the claim: the address, link and
 *     cooldown the run works with are the row's at that moment, not what the
 *     run saw when it began, and the pin is conditional on exactly that
 *     address and link. A replacement, reassignment or "Sign now" that lands
 *     in between makes the pin fail, and then nothing is mailed, nothing is
 *     reported as sent, and nothing is put back.
 *   - What is reported comes from what the invite itself says it did
 *     (`InviteOutcome`), never from reading the row afterwards.
 *   - A mail the backend did not accept changes nothing for its recipient:
 *     the link this run replaced is put back, and so is the cooldown. The
 *     put-back is conditional on the row still holding the link this run
 *     pinned and still being addressed to the person it claimed, so it can
 *     never write an old link over someone else's newer one or onto a row
 *     that has changed hands.
 *   - A mail the backend accepted is out, whatever happens next. If its
 *     event could not be written, the link stays and the sender is told the
 *     mail went but is missing from the audit trail.
 *   - The audit chain decides, once and before anyone is claimed or mailed,
 *     whether and to whom (`assertBulkResendAllowed`).
 *   - Bounded in time and in load: never more than RESEND_CONCURRENCY mails
 *     are in flight, counting those that have been given up waiting for; no
 *     new one is started after RESEND_BUDGET_MS; one in flight is waited for
 *     RESEND_MAIL_WAIT_MS at most; and RESEND_CONCURRENCY mails in a row
 *     without one getting through end the run. The worst case is therefore
 *     under RESEND_BUDGET_MS + RESEND_MAIL_WAIT_MS however many recipients
 *     there are and however slow the mail server is. Whatever was still in
 *     flight finishes on its own and is recorded; the envelope page shows
 *     the outcome of the last run from those records (`lastResend`).
 */

/** A recipient mailed an invitation, link or reminder more recently than this is left alone. */
export const RESEND_COOLDOWN_MS = 10 * 60_000;
/** Mails in flight at once, at most, over the whole run. */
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
  /** The mail was accepted, so the new link is out, but its audit event could not be written. */
  sentUnrecorded: string[];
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

type Outcome = 'sent' | 'sentUnrecorded' | 'failed' | 'recentlyMailed' | 'changed';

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
  // Names this run, and when it began, in every event it records, so its
  // outcome can be read back and runs can be told apart and put in order.
  const resendId = randomBytes(9).toString('base64url');
  const resendStartedAt = clock().toISOString();

  const [sender, org] = await Promise.all([
    prisma.user.findUnique({ where: { id: env.createdById } }),
    prisma.organisation.findUnique({ where: { id: env.orgId } }),
  ]);
  const senderName = org?.senderEmailFromName?.trim() || sender?.name || 'A DocuRidge sender';

  type Due = (typeof due)[number];

  /** Claim, mail and settle one recipient. */
  async function mailOne(recipient: Due): Promise<Outcome> {
    const claimedAt = clock();
    const cutoff = new Date(claimedAt.getTime() - RESEND_COOLDOWN_MS);
    const open = openEnvelopeFilter(claimedAt);
    // The claim. One statement decides that the row is still pending, that
    // nothing was mailed to it within the cooldown (a reminder or resend
    // moves lastReminderSentAt; an invitation at send, advance or correction
    // moves sentAt), and that the envelope is still open. Only one request
    // can move lastReminderSentAt across the cooldown. It does not ask who
    // the row is addressed to: that is read next, from the claimed row.
    const pending = { id: recipient.id, envelopeId: env!.id, signingStatus: 'NOT_SIGNED' } as const;
    const claimed = await prisma.recipient.updateMany({
      where: {
        ...pending,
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
      const row = await prisma.recipient.findFirst({ where: { ...pending, envelope: open } });
      return row ? 'recentlyMailed' : 'changed';
    }
    // The holder as of the claim: who the row is addressed to and which link
    // it holds now. Everything below is conditional on exactly these, so a
    // change after this point makes the pin fail instead of being overwritten.
    const holder = await prisma.recipient.findFirst({
      where: { ...pending, lastReminderSentAt: claimedAt },
      select: { email: true, name: true, tokenJti: true, currentTokenExpiresAt: true },
    });
    if (!holder) return 'changed';
    // The cooldown this claim replaced, to put back if no mail goes out. The
    // run's first read is the only place it is known; a reminder between
    // that read and the claim would have stopped the claim.
    const releaseClaim = () =>
      prisma.recipient.updateMany({
        where: { id: recipient.id, lastReminderSentAt: claimedAt, email: holder.email },
        data: { lastReminderSentAt: recipient.lastReminderSentAt },
      });

    let invite: InviteOutcome;
    try {
      invite = await dispatchSigningInvite(
        {
          envelopeId: env!.id,
          orgId: env!.orgId,
          recipientId: recipient.id,
          recipientEmail: holder.email,
          recipientName: holder.name,
          senderName,
          documentTitle: env!.title,
          message: env!.message ?? undefined,
          expiresAt: env!.expiresAt ?? undefined,
          emailSubjectOverride: env!.meta?.emailSubject ?? undefined,
          emailFooter: org?.emailFooter ?? undefined,
          brandColor: org?.brandColor ?? undefined,
        },
        holder.tokenJti,
        // The event names the row (actorRecipientId, which the chain's rule
        // counts by) and the user who asked; `eventData` is how uses are counted.
        { actorUserId: args.ctx.userId, data: { resend: true, resendId, resendStartedAt, ...grant.eventData } },
      );
    } catch {
      // Before the pin (the token could not be minted): nothing was written.
      await releaseClaim();
      return 'failed';
    }
    if (!invite.pinned) {
      // The row or the envelope changed after the claim. Nothing was written
      // or mailed, so there is nothing of ours to put back but the cooldown.
      await releaseClaim();
      return 'changed';
    }
    if (invite.mail === 'accepted') return invite.recorded ? 'sent' : 'sentUnrecorded';

    // Pinned, and the mail did not go. Put back the link this call replaced,
    // only while the row still holds the link this call pinned and is still
    // that person's, and the cooldown, so they can be tried again at once.
    await prisma.recipient.updateMany({
      where: { ...pending, tokenJti: invite.jti, email: holder.email },
      data: { tokenJti: holder.tokenJti, currentTokenExpiresAt: holder.currentTokenExpiresAt },
    });
    await releaseClaim();
    return 'failed';
  }

  const result: ResendLinksResult = {
    sent: [], failed: [], sentUnrecorded: [], recentlyMailed: [], changed: [], notRecordable: [], inProgress: [], notReached: [],
  };
  const queue: Due[] = [];
  for (const recipient of due) {
    if (allowed.has(recipient.id)) queue.push(recipient);
    else result.notRecordable.push(recipient.name);
  }

  const startedAt = Date.now();
  /** Mails handed to mailOne and not finished: what RESEND_CONCURRENCY bounds, waited for or not. */
  let inFlight = 0;
  /** Mails in a row, as they were reported, with none delivered. */
  let withoutDelivery = 0;
  /** One entry per mail the run is still waiting for; resolves when it is reported. */
  const waitingFor = new Set<Promise<void>>();

  const start = (recipient: Due) => {
    inFlight++;
    let reported = false;
    const report = (outcome: Outcome | 'inProgress') => {
      if (reported) return;
      reported = true;
      result[outcome].push(recipient.name);
      if (outcome === 'sent' || outcome === 'sentUnrecorded') withoutDelivery = 0;
      else if (outcome === 'failed' || outcome === 'inProgress') withoutDelivery++;
    };
    let timer: ReturnType<typeof setTimeout>;
    // Past the wait the mail is reported as in progress and finishes on its
    // own, still holding its place among the mails in flight until it does.
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        report('inProgress');
        resolve();
      }, RESEND_MAIL_WAIT_MS);
    });
    const work = mailOne(recipient)
      .catch((): Outcome => 'failed')
      .then((outcome) => {
        inFlight--;
        report(outcome);
      });
    const entry: Promise<void> = Promise.race([work, waited]).finally(() => {
      clearTimeout(timer);
      waitingFor.delete(entry);
    });
    waitingFor.add(entry);
  };

  for (;;) {
    // RESEND_CONCURRENCY mails in a row with none delivered: the mail server
    // is not taking mail, so the rest are not tried.
    while (
      queue.length > 0 &&
      inFlight < RESEND_CONCURRENCY &&
      withoutDelivery < RESEND_CONCURRENCY &&
      Date.now() - startedAt < RESEND_BUDGET_MS
    ) {
      start(queue.shift()!);
    }
    // Nothing left that the run waits for: done, or every place is held by a
    // mail it has already given up waiting for.
    if (waitingFor.size === 0) break;
    await Promise.race(waitingFor);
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
  if (result.sentUnrecorded.length > 0) {
    parts.push(
      `A new signing link was also delivered to ${list(result.sentUnrecorded)}, and their earlier links no longer work, but that email could not be written to this document's audit trail. Tell your administrator.`,
    );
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
    parts.push(`${list(result.changed)}: not mailed, because they signed, were replaced or opened the document themselves, or the document was closed, in the meantime.`);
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
  /** When the run began. */
  at: Date;
  byUserId: string | null;
  /** Recipient rows the run mailed whose latest email, of any kind, was delivered. */
  delivered: string[];
  /** Recipient rows the run mailed whose latest email, of any kind, was not. */
  undelivered: string[];
}

/**
 * The most recent resend recorded among `events` (an envelope's chain, in
 * order), and where each recipient it mailed stands now. This is how the
 * outcome reaches the sender when the request that started the run did not
 * live to report it (a proxy timeout), or reported mails as in progress.
 *
 *   - "Most recent" is the run that began last (`resendStartedAt` in its
 *     events), not the run whose event happens to be last: a mail from an
 *     earlier run can finish, and be recorded, after a later run's.
 *   - Each recipient is judged by the latest email sent to that row, whether
 *     the resend's or a later reminder's or invitation's. A signer whose
 *     resend mail failed and who was then reminded successfully is delivered.
 */
export function lastResend(
  events: ReadonlyArray<{ type: string; createdAt: Date; actorUserId: string | null; actorRecipientId: string | null; data: unknown }>,
): LastResend | null {
  const field = (data: unknown, key: string): string | null => {
    const value = data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : null;
    return typeof value === 'string' ? value : null;
  };
  const mails = events.filter((e) => e.type === 'email.sent' || e.type === 'email.failed');
  /** Each run's start: the time its events carry, or its first event's for events written before they did. */
  const runs = new Map<string, { at: number; byUserId: string | null; rows: Set<string> }>();
  for (const e of mails) {
    const id = field(e.data, 'resendId');
    if (!id) continue;
    const started = Date.parse(field(e.data, 'resendStartedAt') ?? '');
    const run = runs.get(id) ?? { at: Number.isNaN(started) ? e.createdAt.getTime() : started, byUserId: e.actorUserId, rows: new Set() };
    if (e.actorRecipientId) run.rows.add(e.actorRecipientId);
    runs.set(id, run);
  }
  let last: { at: number; byUserId: string | null; rows: Set<string> } | null = null;
  for (const run of runs.values()) if (!last || run.at >= last.at) last = run;
  if (!last) return null;
  const latestMail = new Map<string, string>();
  for (const e of mails) if (e.actorRecipientId) latestMail.set(e.actorRecipientId, e.type);
  const rows = [...last.rows];
  return {
    at: new Date(last.at),
    byUserId: last.byUserId,
    delivered: rows.filter((id) => latestMail.get(id) === 'email.sent'),
    undelivered: rows.filter((id) => latestMail.get(id) === 'email.failed'),
  };
}

/** A run's events the envelope page reads at most: one mail per recipient row (ENVELOPE_MAX_RECIPIENTS) with room to spare. */
const RESEND_RUN_EVENTS_MAX = 500;

/**
 * `lastResend` for an envelope, read with three bounded queries instead of
 * the whole chain, which can hold thousands of events: the envelope page
 * reads only this, never the chain.
 *
 *   1. Which run began last, chosen in the database as `lastResend` chooses
 *      it: each run's start is its first event's `resendStartedAt`, or that
 *      event's own time when it has none in the form this app writes
 *      (`toISOString`), compared as text, which orders that form as time;
 *      ties go to the run that appeared later in the chain.
 *   2. That run's mails (one per recipient it mailed).
 *   3. The latest mail of any kind to each of those recipients.
 *
 * `lastResend` then gives the same answer over these as over the whole
 * chain: the run's events are all there, and each recipient's latest mail
 * is the last of theirs in order. The latest mails are passed without their
 * data, so a mail of another run among them does not count as a run.
 */
export async function loadLastResend(envelopeId: string): Promise<LastResend | null> {
  const chosen = await prisma.$queryRaw<Array<{ rid: string }>>`
    WITH firsts AS (
      SELECT DISTINCT ON (data->>'resendId')
        data->>'resendId' AS rid,
        seq,
        CASE WHEN data->>'resendStartedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'
          THEN data->>'resendStartedAt'
          ELSE to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        END AS started
      FROM audit_event
      WHERE "envelopeId" = ${envelopeId}
        AND type IN ('email.sent', 'email.failed')
        AND jsonb_typeof(data->'resendId') = 'string'
        AND data->>'resendId' <> ''
      ORDER BY data->>'resendId', seq ASC
    )
    SELECT rid FROM firsts ORDER BY started COLLATE "C" DESC, seq DESC LIMIT 1`;
  const rid = chosen[0]?.rid;
  if (!rid) return null;

  const runEvents = await prisma.auditEvent.findMany({
    where: { envelopeId, type: { in: ['email.sent', 'email.failed'] }, data: { path: ['resendId'], equals: rid } },
    orderBy: { seq: 'asc' },
    take: RESEND_RUN_EVENTS_MAX,
    select: { seq: true, type: true, createdAt: true, actorUserId: true, actorRecipientId: true, data: true },
  });
  const rows = [...new Set(runEvents.map((e) => e.actorRecipientId).filter((v): v is string => !!v))];
  const latest = rows.length === 0 ? [] : await prisma.$queryRaw<Array<{
    seq: number; type: string; createdAt: Date; actorUserId: string | null; actorRecipientId: string | null;
  }>>`
    SELECT DISTINCT ON ("actorRecipientId") seq, type, "createdAt", "actorUserId", "actorRecipientId"
    FROM audit_event
    WHERE "envelopeId" = ${envelopeId}
      AND type IN ('email.sent', 'email.failed')
      AND "actorRecipientId" = ANY(${rows}::text[])
    ORDER BY "actorRecipientId", seq DESC`;

  const bySeq = new Map<number, { seq: number; type: string; createdAt: Date; actorUserId: string | null; actorRecipientId: string | null; data: unknown }>();
  for (const e of latest) bySeq.set(e.seq, { ...e, data: null });
  for (const e of runEvents) bySeq.set(e.seq, e);
  return lastResend([...bySeq.values()].sort((a, b) => a.seq - b.seq));
}
