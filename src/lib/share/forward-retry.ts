import { prisma } from '../prisma';
import { FORWARD_RETRIES, FORWARD_RETRY_WINDOW_MS } from '../audit/chain-budget';

/**
 * Trying a forward again after its mail failed.
 *
 * A forward creates its share link and records `envelope.forwarded` before
 * any mail goes out (so the day's forwards are counted under the chain
 * lock), which means a mail that then fails leaves a link nobody received,
 * already counted. So the outcome is recorded too: `email.failed` when
 * someone could not be mailed, naming the share and, when they fit, the
 * addresses. A forward to the same addresses by the same user within
 * FORWARD_RETRY_WINDOW_MS of a share whose last attempt failed is a retry
 * of that share: the same link is mailed again, to those it failed for, and
 * no new share or `envelope.forwarded` is made. A share takes
 * FORWARD_RETRIES retries; after that, or once a retry got through, the
 * same form is a new forward and counts as one.
 */
export interface ForwardRetry {
  shareId: string;
  token: string;
  expiresAt: Date;
  note: string | null;
  /** Whom the last attempt could not mail; everyone, when the event could not hold the list. */
  mailTo: string[];
}

/** The share a forward of `addresses` would be a retry of, or null when it is a new forward. */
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
  const outcomes = await prisma.auditEvent.findMany({
    where: {
      envelopeId: args.envelopeId,
      type: { in: ['email.sent', 'email.failed'] },
      data: { path: ['shareId'], equals: share.id },
    },
    orderBy: { seq: 'asc' },
    select: { type: true, data: true },
  });
  const last = outcomes.at(-1);
  // Everyone was mailed (no outcome recorded, or the last retry got through): the same form is a new forward.
  if (!last || last.type !== 'email.failed') return null;
  // The first failure and FORWARD_RETRIES failed retries: this share has had its tries.
  if (outcomes.filter((o) => o.type === 'email.failed').length > FORWARD_RETRIES) return null;
  const listed = (last.data as { failedTo?: unknown } | null)?.failedTo;
  const failedTo = Array.isArray(listed) ? args.addresses.filter((a) => listed.includes(a)) : [];
  return {
    shareId: share.id, token: share.token, expiresAt: share.expiresAt, note: share.note,
    mailTo: failedTo.length > 0 ? failedTo : [...args.addresses],
  };
}

/** Most bytes of addresses an outcome event lists; a longer list is left out and the count alone recorded. */
const FAILED_LIST_MAX_BYTES = 1_200;

/**
 * The data of the event that records a forward attempt's outcome, when
 * there is one to record: `email.failed` if anyone could not be mailed,
 * `email.sent` if a retry got through to everyone; nothing for a first
 * attempt that reached everyone (its `envelope.forwarded` says so).
 */
export function forwardOutcome(args: {
  shareId: string;
  retry: boolean;
  delivered: readonly string[];
  failed: readonly string[];
}): { type: 'email.sent' | 'email.failed'; data: Record<string, unknown> } | null {
  const counts = { forward: true, shareId: args.shareId, deliveredCount: args.delivered.length, failedCount: args.failed.length };
  if (args.failed.length > 0) {
    const fits = Buffer.byteLength(JSON.stringify(args.failed), 'utf8') <= FAILED_LIST_MAX_BYTES;
    return { type: 'email.failed', data: { ...counts, ...(args.retry ? { retry: true } : {}), ...(fits ? { failedTo: [...args.failed] } : {}) } };
  }
  return args.retry ? { type: 'email.sent', data: { ...counts, retry: true } } : null;
}
