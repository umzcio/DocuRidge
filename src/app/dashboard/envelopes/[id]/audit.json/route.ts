import { NextRequest, NextResponse } from 'next/server';
import { redirectTo } from '@/lib/request-origin';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { authorize } from '@/lib/authz/can';
import {
  ChainVerifyAbortedError,
  auditEventPages,
  recordEnvelopeEvent,
  verifyEnvelopeChainSlice,
  type ChainVerifyStep,
  type VerifiedChain,
} from '@/lib/audit/envelope';
import { exportStream } from '@/lib/audit/export';
import { ChainVerifyAbandonedError, ChainVerifyBusyError, withChainVerification } from '@/lib/audit/verify-gate';
import { childLogger } from '@/lib/logger';
import { getClientIp } from '@/lib/util';
import { checkRateLimit } from '@/lib/ratelimit';
import {
  CHAIN_SEND_MAX,
  chainRefusalMessage,
  envelopeChainFootprint,
  envelopeEventRefusal,
  getChainSealMax,
  isChainSettled,
} from '@/lib/audit/chain-budget';

/** The answer for an unsettled envelope's chain over the seal ceiling (one grown before the chain's bounds): it is not read to be exported. */
const AUDIT_EXPORT_TOO_LARGE_MESSAGE =
  "This document's audit trail is too large to export while the document is out for signature or awaiting its seal. Ask your administrator to raise AUDIT_CHAIN_SEAL_MAX_EVENTS and AUDIT_CHAIN_SEAL_MAX_BYTES, or export it once the document is sealed, voided, declined or expired.";

/** The answer for a draft whose chain is over the send ceiling. */
const DRAFT_EXPORT_TOO_LARGE_MESSAGE =
  "This draft has been edited too many times for its audit trail to be exported, or for it to be sent. Clone it: the copy starts a trail of its own.";

/**
 * Download the per-envelope audit trail as JSON. Includes the chain head,
 * every event with its prevHash + eventHash + signature placeholders, and
 * the chain-verification result computed at request time.
 *
 * What it costs is bounded before anything of the chain is read:
 *
 *  - the chain is measured (one aggregate query). Until the envelope is
 *    settled (`isChainSettled`) the chain's bounds keep it under the seal
 *    ceiling, and one over it anyway is not exported from here;
 *  - a DRAFT over the send ceiling is not exported either;
 *  - an export whose `envelope.verified` the chain would refuse (a user's
 *    first, on a chain that keeps its remaining room for signers) is refused
 *    before the chain is read or verified;
 *  - the verification runs inside `withChainVerification`: two places
 *    process-wide, one per organisation, given to whoever has cost least
 *    lately; a line bounded per organisation with a deadline, which a
 *    request leaves when its client goes away (503 when there is no place);
 *  - the chain is verified in slices of at most the seal ceiling's events,
 *    each in a place of its own that it gives up when it is done, so no
 *    job in the gate costs more than one at the ceiling ever did (11 to
 *    12 s of CPU for 10,000 full-size events, nearly all signature checks)
 *    and the place goes back to the line between slices. A settled
 *    envelope's chain is no longer held under the ceiling: its thinned
 *    events are bounded by their windows, and a sealed one's share links
 *    by their numbers (chain-budget.ts), so it can grow past it, slowly,
 *    for as long as the document is used. Its export is served whatever
 *    its length, one slice more for each ceiling's worth;
 *  - each slice reads a page at a time, and the export streams a page at a
 *    time, so the request holds one page of events and their JSON whatever
 *    the chain's length (26 MiB of output at the ceiling).
 *
 * The verification's verdict comes before the events in the output, so the
 * chain is read twice: once to verify, once to write. Both reads stop at the
 * head the verification began with, and the second holds every row to that
 * head by its hashes as it is written (`exportStream`), so what ships under
 * a verdict of ok is what was verified; rows that changed in between cut
 * the download short.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) return redirectTo(req, '/DocuRidge/login');
  const { id } = await params;
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const env = await prisma.envelope.findFirst({
    where: { id, orgId: ctx.orgId, deletedAt: null },
  });
  if (!env) return new NextResponse('Not found', { status: 404 });
  authorize(ctx, 'envelope:audit_view', { orgId: env.orgId, createdById: env.createdById });
  // Every download appends `envelope.verified` to the envelope's chain.
  const rl = await checkRateLimit(`${ctx.userId}:${env.id}`, 'envelope_event');
  if (!rl.allowed) {
    return new NextResponse('Too many requests', {
      status: 429,
      headers: { 'retry-after': String(rl.retryAfterSeconds) },
    });
  }

  const ceiling = getChainSealMax();
  const footprint = await envelopeChainFootprint(prisma, env.id);
  if ((footprint.events > ceiling.events || footprint.bytes > ceiling.bytes) && !(await isChainSettled(prisma, env.id))) {
    return new NextResponse(AUDIT_EXPORT_TOO_LARGE_MESSAGE, { status: 409 });
  }
  // A draft's chain is the cheap way to a long one (one builder save appends
  // an event per field), and a draft over the send ceiling cannot be sent
  // as it is: its export is not worth the seconds of verification it costs
  // everyone else.
  if (env.status === 'DRAFT' && footprint.events > CHAIN_SEND_MAX.events) {
    return new NextResponse(DRAFT_EXPORT_TOO_LARGE_MESSAGE, { status: 409 });
  }
  // The event this export records is decided now, before seconds of
  // verification are spent on an answer that would then be refused. The
  // append below still decides, and still refuses, should the chain move.
  const refusal = await envelopeEventRefusal({ envelopeId: env.id, type: 'envelope.verified', actorUserId: ctx.userId });
  if (refusal !== null) return new NextResponse(refusal, { status: 409 });

  let verified: VerifiedChain;
  try {
    // Each slice takes its place before any of its events is read; a request turned away has read none.
    // The slice's length ranks the job: who has cost least lately goes first (verify-gate.ts).
    const slice = ceiling.events;
    const inPlace = (events: number, work: () => Promise<ChainVerifyStep>) =>
      withChainVerification({ orgId: ctx.orgId, userId: ctx.userId }, req.signal, work, Math.max(0, events));
    let step = await inPlace(Math.min(slice, footprint.events), () =>
      verifyEnvelopeChainSlice(env.id, { signal: req.signal, maxEvents: slice }),
    );
    while (!step.done) {
      const { resume } = step;
      step = await inPlace(Math.min(slice, resume.head.seq - resume.afterSeq), () =>
        verifyEnvelopeChainSlice(env.id, { signal: req.signal, maxEvents: slice, resume }),
      );
    }
    verified = step.chain;
  } catch (err) {
    if (err instanceof ChainVerifyBusyError) {
      return new NextResponse(err.message, { status: 503, headers: { 'retry-after': '30' } });
    }
    // The client is gone; nobody reads this answer.
    if (err instanceof ChainVerifyAbandonedError || err instanceof ChainVerifyAbortedError) {
      return new NextResponse(null, { status: 499 });
    }
    throw err;
  }
  const { verification } = verified;

  const recipients = await prisma.recipient.findMany({
    where: { envelopeId: env.id },
    orderBy: { signingOrder: 'asc' },
  });
  const payload = {
    version: 1,
    envelope: {
      id: env.id,
      title: env.title,
      orgId: env.orgId,
      status: env.status,
      routingMode: env.routingMode,
      createdAt: env.createdAt.toISOString(),
      sentAt: env.sentAt?.toISOString() ?? null,
      completedAt: env.completedAt?.toISOString() ?? null,
      voidedAt: env.voidedAt?.toISOString() ?? null,
      declinedAt: env.declinedAt?.toISOString() ?? null,
    },
    recipients: recipients.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      signingOrder: r.signingOrder,
      signingStatus: r.signingStatus,
      signedAt: r.signedAt?.toISOString() ?? null,
      declinedAt: r.declinedAt?.toISOString() ?? null,
      ipAddress: r.ipAddress,
      userAgent: r.userAgent,
    })),
    chain: {
      length: verified.length,
      head: verified.head?.eventHash ?? null,
      verification,
      events: [] as never[],
    },
  };

  try {
    await recordEnvelopeEvent({
      envelopeId: env.id,
      type: 'envelope.verified',
      actorUserId: ctx.userId,
      ipAddress: getClientIp(req.headers),
      userAgent: req.headers.get('user-agent') ?? 'unknown',
      data: { verification },
    });
  } catch (err) {
    // A user's first export that the chain cannot record is not served.
    const refused = chainRefusalMessage(err);
    if (refused) return new NextResponse(refused, { status: 409 });
    throw err;
  }
  childLogger({ route: 'audit-json' }).info(
    { envelopeId: env.id, userId: ctx.userId, verifyOk: verification.ok },
    'audit JSON downloaded',
  );

  // The events the verification covered: through its head, not the event just recorded.
  // A verdict of ok was reached on the first read; the rows are held to it as they are written.
  const body = exportStream(
    payload,
    auditEventPages(env.id, verified.head?.seq ?? 0),
    verification.ok
      ? {
          headHash: verified.head?.eventHash ?? null,
          onChanged: (detail) =>
            childLogger({ route: 'audit-json' }).error(
              { envelopeId: env.id, userId: ctx.userId, ...detail },
              'audit chain changed between its verification and its export; export cut short',
            ),
        }
      : undefined,
  );
  return new NextResponse(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${escapeFilename(env.title)}.audit.json"`,
      'cache-control': 'private, no-cache, no-store, must-revalidate',
    },
  });
}

function escapeFilename(s: string): string {
  return s.replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 80);
}
