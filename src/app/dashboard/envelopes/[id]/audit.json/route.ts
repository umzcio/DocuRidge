import { NextRequest, NextResponse } from 'next/server';
import { redirectTo } from '@/lib/request-origin';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { authorize } from '@/lib/authz/can';
import { ChainVerifyBusyError, recordEnvelopeEvent, verifyEnvelopeChain } from '@/lib/audit/envelope';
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

  // The export reads the whole chain into this process, verifies every event
  // and serializes it all, so the chain is measured first (one aggregate
  // query): one over the seal ceiling is not exported from here. At the
  // ceiling the request costs about 11 s of CPU, nearly all of it signature
  // checks, and some 150 MB while it runs (the rows, the payload, 27 MiB of
  // JSON); `verifyEnvelopeChain` runs one at a time, process-wide.
  const ceiling = getChainSealMax();
  const footprint = await envelopeChainFootprint(prisma, env.id);
  if (footprint.events > ceiling.events || footprint.bytes > ceiling.bytes) {
    return new NextResponse(AUDIT_EXPORT_TOO_LARGE_MESSAGE, { status: 409 });
  }

  const events = await prisma.auditEvent.findMany({
    where: { envelopeId: env.id },
    orderBy: { seq: 'asc' },
  });
  const recipients = await prisma.recipient.findMany({
    where: { envelopeId: env.id },
    orderBy: { signingOrder: 'asc' },
  });
  let verification: Awaited<ReturnType<typeof verifyEnvelopeChain>>;
  try {
    // The rows just read, so they are held once.
    verification = await verifyEnvelopeChain(env.id, events);
  } catch (err) {
    if (!(err instanceof ChainVerifyBusyError)) throw err;
    return new NextResponse(err.message, { status: 503, headers: { 'retry-after': '30' } });
  }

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
      length: events.length,
      head: events[events.length - 1]?.eventHash ?? null,
      verification,
      events: events.map((e) => ({
        seq: e.seq,
        type: e.type,
        createdAt: e.createdAt.toISOString(),
        actor: { userId: e.actorUserId, recipientId: e.actorRecipientId, email: e.actorEmail, name: e.actorName },
        ipAddress: e.ipAddress,
        userAgent: e.userAgent,
        data: e.data,
        prevHash: e.prevHash,
        eventHash: e.eventHash,
        signature: e.signature,
        signedByKeyId: e.signedByKeyId,
      })),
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

  return new NextResponse(JSON.stringify(payload, null, 2), {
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
