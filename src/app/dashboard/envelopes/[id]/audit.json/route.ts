import { NextRequest, NextResponse } from 'next/server';
import { redirectTo } from '@/lib/request-origin';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { authorize } from '@/lib/authz/can';
import {
  ChainVerifyAbortedError,
  auditEventPages,
  recordEnvelopeEvent,
  verifyEnvelopeChainPaged,
  type VerifiedChain,
} from '@/lib/audit/envelope';
import { exportStream } from '@/lib/audit/export';
import { ChainVerifyAbandonedError, ChainVerifyBusyError, withChainVerification } from '@/lib/audit/verify-gate';
import { childLogger } from '@/lib/logger';
import { getClientIp } from '@/lib/util';
import { checkRateLimit } from '@/lib/ratelimit';
import { chainRefusalMessage, envelopeChainFootprint, getChainSealMax } from '@/lib/audit/chain-budget';

/** The answer for a chain over the seal ceiling: it is not read into this process to be exported. */
const AUDIT_EXPORT_TOO_LARGE_MESSAGE =
  "This document's audit trail is too large to export here. A sealed document carries its audit trail in the PDF itself; for this one, ask your administrator to raise AUDIT_CHAIN_SEAL_MAX_EVENTS and AUDIT_CHAIN_SEAL_MAX_BYTES.";

/**
 * Download the per-envelope audit trail as JSON. Includes the chain head,
 * every event with its prevHash + eventHash + signature placeholders, and
 * the chain-verification result computed at request time.
 *
 * What it costs is bounded before anything of the chain is read:
 *
 *  - the chain is measured (one aggregate query), and one over the seal
 *    ceiling is not exported from here;
 *  - the verification runs inside `withChainVerification`: a few at a time
 *    process-wide, one per organisation, a bounded line with a deadline that
 *    a request leaves when its client goes away (503 when there is no
 *    place);
 *  - the chain is verified a page at a time and then streamed a page at a
 *    time, so the request holds one page of events and their JSON whatever
 *    the chain's length. At the ceiling of 10,000 full-size events that is
 *    11 to 12 s of CPU (nearly all signature checks) for 26 MiB of output.
 *
 * The verification's verdict comes before the events in the output, so the
 * chain is read twice: once to verify, once to write. Both reads stop at the
 * head the verification began with, so they are of the same events.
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
  if (footprint.events > ceiling.events || footprint.bytes > ceiling.bytes) {
    return new NextResponse(AUDIT_EXPORT_TOO_LARGE_MESSAGE, { status: 409 });
  }

  let verified: VerifiedChain;
  try {
    // The place is taken before any event is read; a request turned away has read none.
    verified = await withChainVerification({ orgId: ctx.orgId, userId: ctx.userId }, req.signal, () =>
      verifyEnvelopeChainPaged(env.id, { signal: req.signal }),
    );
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
  const body = exportStream(payload, auditEventPages(env.id, verified.head?.seq ?? 0));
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
