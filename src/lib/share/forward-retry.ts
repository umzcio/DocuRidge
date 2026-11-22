import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { FORWARD_RETRIES, FORWARD_RETRY_WINDOW_MS } from '../audit/chain-budget';

/**
 * Who a forward's link still has to be mailed to, and trying again after a
 * mail failed.
 *
 * A forward creates its share link and records `envelope.forwarded` before
 * any mail goes out (so the day's forwards are counted under the chain
 * lock), which means a mail that then fails leaves a link someone did not
 * receive, already counted. So each address of a share has a row of its own
 * saying where its mail stands, written with the share:
 *
 *   queued -> sending -> delivered | failed -> sending -> ...
 *
 * The rows live in `email_event` (type `forward.<state>`, `toAddress`, and
 * the share in `data`): the mail log's own table, which holds any type of
 * row per envelope and address, so the state always fits, whatever the
 * number and length of the addresses, and needs no table of its own.
 *
 * Mailing is claimed, never assumed: `claimForwardMails` moves the rows that
 * still need a mail to `sending` in one conditional UPDATE and returns only
 * the rows it moved, so of two requests at the same moment (a retry sent
 * twice) each address is mailed by one of them, and an address already
 * reached is never mailed again. A claim whose request died is taken over
 * after FORWARD_CLAIM_STALE_MS.
 *
 * A forward to the same addresses by the same user within
 * FORWARD_RETRY_WINDOW_MS of a share with mail still to send is a retry of
 * that share: no new share and no new `envelope.forwarded`. A share takes
 * FORWARD_RETRIES retries (counted from the `email.failed` events its
 * attempts recorded); after that, or once everyone was reached, the same
 * form is a new forward and counts as one.
 */
const QUEUED = 'forward.queued';
const SENDING = 'forward.sending';
const DELIVERED = 'forward.delivered';
const FAILED = 'forward.failed';

/** How long a claim stands before another request may take its rows over: far longer than mailing 25 addresses takes. */
export const FORWARD_CLAIM_STALE_MS = 2 * 60_000;

const ofShare = (shareId: string): Prisma.EmailEventWhereInput => ({ data: { path: ['shareId'], equals: shareId } });

/** One row per address of a new share, inside the transaction that creates the share. */
export async function queueForwardMails(
  tx: Pick<Prisma.TransactionClient, 'emailEvent'>,
  args: { orgId: string; envelopeId: string; shareId: string; addresses: readonly string[] },
): Promise<void> {
  await tx.emailEvent.createMany({
    data: args.addresses.map((toAddress) => ({
      orgId: args.orgId, envelopeId: args.envelopeId, type: QUEUED, toAddress, data: { shareId: args.shareId },
    })),
  });
}

export interface ClaimedForwardMail {
  id: string;
  toAddress: string;
}

/**
 * Claim the share's addresses that still need a mail: those never tried,
 * those whose mail failed, and those claimed longer than
 * FORWARD_CLAIM_STALE_MS ago by a request that did not finish. Returns the
 * rows this call claimed, which no other call holds; empty when everyone
 * was reached or another request is mailing the rest right now.
 */
export async function claimForwardMails(args: { envelopeId: string; shareId: string; now?: Date }): Promise<ClaimedForwardMail[]> {
  const now = (args.now ?? new Date()).getTime();
  const claim = randomUUID();
  // One statement: a row matched by two requests at once is updated by one,
  // and the other, re-reading it once the first commits, no longer matches.
  await prisma.emailEvent.updateMany({
    where: {
      envelopeId: args.envelopeId,
      AND: [
        ofShare(args.shareId),
        {
          OR: [
            { type: { in: [QUEUED, FAILED] } },
            { type: SENDING, data: { path: ['claimedAt'], lt: now - FORWARD_CLAIM_STALE_MS } },
          ],
        },
      ],
    },
    data: { type: SENDING, data: { shareId: args.shareId, claim, claimedAt: now } },
  });
  return prisma.emailEvent.findMany({
    where: { envelopeId: args.envelopeId, type: SENDING, data: { path: ['claim'], equals: claim } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, toAddress: true },
  });
}

/** Record how a claimed address's mail went. Only the claim's holder settles it (the row is still `sending`). */
export async function settleForwardMail(id: string, delivered: boolean): Promise<void> {
  await prisma.emailEvent.updateMany({ where: { id, type: SENDING }, data: { type: delivered ? DELIVERED : FAILED } });
}

export interface ForwardRetry {
  shareId: string;
  token: string;
  expiresAt: Date;
  note: string | null;
}

/**
 * The share a forward of `addresses` would be a retry of, or null when it
 * is a new forward: a recent, live share of the same addresses by the same
 * user, with someone still to be reached and retries left.
 */
export async function retryableForward(args: {
  envelopeId: string;
  userId: string;
  /** In the order they were given: a retry is the same form sent again. */
  addresses: readonly string[];
  now?: Date;
}): Promise<ForwardRetry | null> {
  const now = args.now ?? new Date();
  const share = await prisma.envelopeShare.findFirst({
    where: {
      envelopeId: args.envelopeId,
      createdById: args.userId,
      recipientEmails: args.addresses.join(', '),
      revokedAt: null,
      expiresAt: { gt: now },
      createdAt: { gt: new Date(now.getTime() - FORWARD_RETRY_WINDOW_MS) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, token: true, expiresAt: true, note: true },
  });
  if (!share) return null;
  // Everyone was reached (or the share predates these rows): the same form is a new forward.
  const unreached = await prisma.emailEvent.count({
    where: { envelopeId: args.envelopeId, type: { in: [QUEUED, SENDING, FAILED] }, AND: [ofShare(share.id)] },
  });
  if (unreached === 0) return null;
  // The first failure and FORWARD_RETRIES failed retries: this share has had its tries.
  const failures = await prisma.auditEvent.count({
    where: { envelopeId: args.envelopeId, type: 'email.failed', data: { path: ['shareId'], equals: share.id } },
  });
  if (failures > FORWARD_RETRIES) return null;
  return { shareId: share.id, token: share.token, expiresAt: share.expiresAt, note: share.note };
}

/**
 * The data of the event that records a forward attempt's outcome, when
 * there is one to record: `email.failed` if anyone could not be mailed,
 * `email.sent` if a retry got through to everyone it tried; nothing for a
 * first attempt that reached everyone (its `envelope.forwarded` says so).
 * Counts only: which addresses are in which state is in the rows above.
 */
export function forwardOutcome(args: {
  shareId: string;
  retry: boolean;
  delivered: number;
  failed: number;
}): { type: 'email.sent' | 'email.failed'; data: Record<string, unknown> } | null {
  const data = { forward: true, shareId: args.shareId, deliveredCount: args.delivered, failedCount: args.failed, ...(args.retry ? { retry: true } : {}) };
  if (args.failed > 0) return { type: 'email.failed', data };
  return args.retry ? { type: 'email.sent', data } : null;
}
