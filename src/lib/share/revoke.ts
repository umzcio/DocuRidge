import { commitWithEnvelopeEvents } from '../audit/envelope';
import { AuthorizationError, can, type AuthnContext } from '../authz/can';
import { prisma } from '../prisma';

/**
 * Turning a share link off. A forward mints a bearer link to the sealed PDF
 * that lives up to a year (`EnvelopeShare`); the page and the download route
 * refuse a link whose `revokedAt` is set, and this is what sets it, for a
 * link mailed to the wrong address, one passed on, or one whose sharer has
 * left.
 *
 *   - Who: an ADMIN of the envelope's organisation; a SENDER who made the
 *     link (forwarded it) or who sent the envelope. Nobody outside the
 *     organisation: the share is looked up through its envelope's org, so
 *     another org's link is "not found", not refused.
 *   - Scoped by organisation and envelope: the share must belong to the
 *     envelope named, and the envelope to the caller's org.
 *   - Recorded: `envelope.share_revoked` naming the share and the user, in
 *     the transaction that sets `revokedAt`. The update is conditional on the
 *     link not being revoked yet, so two revocations at once record one event
 *     and the first time stands.
 *   - From the commit on, `/share/<token>` and `/share/<token>/download`
 *     (GET and HEAD) refuse the token: both read the row on every request.
 *     A download already being streamed is not cut off.
 *   - Final: nothing turns a revoked link back on. Forward again for a new one.
 */

export type RevokeShareOutcome = 'revoked' | 'already_revoked';

/** Whether `ctx` may revoke a share made by `share.createdById` for an envelope sent by `envelope.createdById`. */
export function mayRevokeShare(
  ctx: AuthnContext,
  share: { createdById: string },
  envelope: { orgId: string; createdById: string },
): boolean {
  return (
    can(ctx, 'envelope:revoke_share', { orgId: envelope.orgId, createdById: share.createdById })
    || can(ctx, 'envelope:revoke_share', { orgId: envelope.orgId, createdById: envelope.createdById })
  );
}

export class ShareNotFoundError extends Error {
  constructor() {
    super('Share link not found.');
    this.name = 'ShareNotFoundError';
  }
}

export async function revokeShare(args: {
  ctx: AuthnContext;
  envelopeId: string;
  shareId: string;
  now?: Date;
}): Promise<RevokeShareOutcome> {
  const { ctx, envelopeId, shareId } = args;
  const share = await prisma.envelopeShare.findFirst({
    where: { id: shareId, envelopeId, envelope: { orgId: ctx.orgId, deletedAt: null } },
    select: {
      id: true,
      createdById: true,
      revokedAt: true,
      envelope: { select: { orgId: true, createdById: true } },
    },
  });
  if (!share) throw new ShareNotFoundError();
  // Before anything is written or recorded.
  if (!mayRevokeShare(ctx, share, share.envelope)) {
    throw new AuthorizationError('envelope:revoke_share', ctx, { orgId: share.envelope.orgId, createdById: share.createdById });
  }
  if (share.revokedAt) return 'already_revoked';

  const revokedAt = args.now ?? new Date();
  const revoked = await commitWithEnvelopeEvents(envelopeId, async (tx, record) => {
    const { count } = await tx.envelopeShare.updateMany({
      where: { id: share.id, envelopeId, revokedAt: null },
      data: { revokedAt },
    });
    if (count === 0) return false;
    await record({
      envelopeId,
      type: 'envelope.share_revoked',
      actorUserId: ctx.userId,
      data: { shareId: share.id },
    });
    return true;
  });
  return revoked ? 'revoked' : 'already_revoked';
}
