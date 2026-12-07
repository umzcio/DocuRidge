import { prisma } from '@/lib/prisma';

/**
 * What the envelope page reads from the audit chain, each a bounded query.
 *
 * A chain can hold thousands of events (an envelope's, up to the seal
 * ceiling; a settled one, its share views besides), so the page never reads
 * it whole: the activity tab shows it a page at a time with the columns it
 * prints, the certificate tab reads only the latest event's hash, and the
 * banners ask for the one event they report (`loadLastResend` in
 * lib/envelopes/resend-links.ts for the last resend). The whole chain is in
 * the audit JSON download, which has limits of its own.
 */

/** Events per page of the activity tab. */
export const ACTIVITY_PAGE_SIZE = 50;

export interface ActivityEvent {
  id: string;
  seq: number;
  type: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  ipAddress: string | null;
  createdAt: Date;
}

/** The `before` of an activity link: a chain position, or undefined for the newest page. */
export function activityCursor(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return undefined;
  const n = Number.parseInt(raw, 10);
  return n > 0 ? n : undefined;
}

/**
 * One page of the activity tab, newest first: the ACTIVITY_PAGE_SIZE events
 * before chain position `before` (the newest when it is unset), and where
 * the next older page starts, or null when this one reaches the chain's start.
 */
export async function activityPage(
  envelopeId: string,
  before?: number,
): Promise<{ events: ActivityEvent[]; olderBefore: number | null }> {
  const rows = await prisma.auditEvent.findMany({
    where: { envelopeId, ...(before ? { seq: { lt: before } } : {}) },
    orderBy: { seq: 'desc' },
    take: ACTIVITY_PAGE_SIZE + 1,
    select: {
      id: true, seq: true, type: true, actorUserId: true, actorName: true, actorEmail: true, ipAddress: true, createdAt: true,
    },
  });
  const events = rows.slice(0, ACTIVITY_PAGE_SIZE);
  return { events, olderBefore: rows.length > ACTIVITY_PAGE_SIZE ? events[events.length - 1]!.seq : null };
}

/** The hash of the chain's latest event, or null for an empty chain. */
export async function latestEventHash(envelopeId: string): Promise<string | null> {
  const head = await prisma.auditEvent.findFirst({
    where: { envelopeId },
    orderBy: { seq: 'desc' },
    select: { eventHash: true },
  });
  return head?.eventHash ?? null;
}

/** The data of the envelope's latest `envelope.seal_failed`, or undefined when it has none. */
export async function findLastSealFailure(envelopeId: string): Promise<{ data: unknown } | undefined> {
  const row = await prisma.auditEvent.findFirst({
    where: { envelopeId, type: 'envelope.seal_failed' },
    orderBy: { seq: 'desc' },
    select: { data: true },
  });
  return row ?? undefined;
}
