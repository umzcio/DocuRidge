import { recordEnvelopeEvent } from '../audit/envelope';
import { childLogger } from '../logger';
import { prisma } from '../prisma';

const log = childLogger({ module: 'share-access' });

/**
 * One use of a share link, by anyone who holds it: the page was shown
 * (`view`) or the sealed PDF was served (`download`). Both leave the same
 * two marks, so a holder who asks for the download URL without ever loading
 * the page is counted and recorded like one who goes through it:
 *
 *   - the share row's counter (`viewCount`: uses of the link, of either
 *     kind) and `lastViewedAt` always move. They are cheap, and they are the
 *     sender's own count;
 *   - the use is offered to the envelope's audit chain, with the address
 *     and user agent it came from, as `envelope.share_viewed` or
 *     `envelope.share_downloaded`. The chain alone decides whether it is a
 *     repeat to leave out (EVENT_POLICY in audit/chain-budget.ts: per link
 *     and per address block, never refused), each kind counted apart, so a
 *     viewer's page views do not keep their download off the chain. Never
 *     by the row's `lastViewedAt`, which every use moves: a holder who came
 *     back just inside the window each time would then keep every later use,
 *     their own and everyone else's, off the chain.
 *
 * The event carries the counter as this use left it (not a guess from the
 * row as it was read, which two uses at once would both read alike).
 *
 * Never throws: the link's holder is served whether or not the use could be
 * counted or recorded, as a view always was.
 */
export async function recordShareAccess(args: {
  share: { id: string; viewCount: number };
  envelopeId: string;
  kind: 'view' | 'download';
  ipAddress: string;
  userAgent: string;
}): Promise<void> {
  const { share, envelopeId, kind } = args;
  let viewCount = share.viewCount + 1;
  try {
    const row = await prisma.envelopeShare.update({
      where: { id: share.id },
      data: { lastViewedAt: new Date(), viewCount: { increment: 1 } },
      select: { viewCount: true },
    });
    if (typeof row?.viewCount === 'number') viewCount = row.viewCount;
  } catch (err) {
    log.warn({ shareId: share.id, kind, err: err instanceof Error ? err.name : 'unknown' }, 'a share link\'s use was not counted');
  }
  try {
    await recordEnvelopeEvent({
      envelopeId,
      type: kind === 'download' ? 'envelope.share_downloaded' : 'envelope.share_viewed',
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
      data: { shareId: share.id, viewCount },
    });
  } catch (err) {
    log.warn({ shareId: share.id, kind, err: err instanceof Error ? err.name : 'unknown' }, 'a share link\'s use was not recorded');
  }
}
