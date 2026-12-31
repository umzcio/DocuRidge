import { NextRequest, NextResponse } from 'next/server';
import { redirectTo } from '@/lib/request-origin';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { getOrgKeyOnVolume } from '@/lib/crypto/org-key';
import { getOrgPqKeyOnVolume } from '@/lib/crypto/org-pq-key';
import { labelledFingerprint } from '@/lib/crypto/ml-dsa';
import { authorize } from '@/lib/authz/can';
import { recordEnvelopeEvent } from '@/lib/audit/envelope';
import { buildCompletionCertificate } from '@/lib/completion-certificate';
import { childLogger } from '@/lib/logger';
import { getClientIp } from '@/lib/util';
import { downloadNotRecordedStatus } from '@/lib/documents/serve';

/**
 * Download the completion package certificate: a one-page, human-readable
 * PDF summarizing the completed signing ceremony (envelope metadata,
 * recipient outcomes, audit-chain digest, offline verify instructions).
 * Available for COMPLETED envelopes only. Auth and authorization mirror the
 * sibling sealed/route.ts and audit.json/route.ts.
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
    include: {
      recipients: { orderBy: { signingOrder: 'asc' } },
      createdBy: { select: { name: true, email: true } },
    },
  });
  if (!env) return new NextResponse('Not found', { status: 404 });
  if (env.status !== 'COMPLETED') {
    return new NextResponse('Certificate is only available for completed envelopes', { status: 404 });
  }
  authorize(ctx, 'envelope:download_sealed', { orgId: env.orgId, createdById: env.createdById });

  // The key that sealed this envelope, so the certificate can tell an offline
  // verifier which fingerprint to pin (the PDF's own key proves nothing).
  const sealedDoc = await prisma.sealedDocument.findUnique({
    where: { envelopeId: env.id },
    select: { signedByKeyId: true, signedByPqKeyId: true },
  });
  // Taken from the key volume: a fingerprint only the table vouches for is not printed.
  const signingKey = sealedDoc?.signedByKeyId ? await getOrgKeyOnVolume(env.orgId, sealedDoc.signedByKeyId) : null;
  const pqKey = sealedDoc ? await getOrgPqKeyOnVolume(env.orgId, sealedDoc.signedByPqKeyId) : null;

  const head = await prisma.auditEvent.findFirst({
    where: { envelopeId: env.id },
    orderBy: { seq: 'desc' },
    select: { eventHash: true },
  });

  const bytes = await buildCompletionCertificate({
    envelopeTitle: env.title,
    completedAt: env.completedAt ?? new Date(),
    senderName: env.createdBy?.name ?? env.createdBy?.email ?? '(unknown)',
    recipients: env.recipients.map((r) => ({
      name: r.name,
      email: r.email,
      signedAt: r.signedAt,
      declinedAt: r.declinedAt,
      ipAddress: r.ipAddress,
    })),
    auditChainHash: head?.eventHash ?? '',
    verifyInstructions: signingKey
      ? 'The sealed PDF for this envelope re-verifies offline, forever. Run: ' +
        `npm run verify -- --fingerprint ${signingKey.fingerprint} ${pqKey ? `--pq-fingerprint ${labelledFingerprint(pqKey.fingerprint)} ` : ''}<sealed.pdf> ` +
        "to recompute the audit chain and confirm the manifest was signed by this organization's key. " +
        'Without a trusted fingerprint or key the verifier reports UNTRUSTED.' +
        (pqKey ? '' : ' No ML-DSA (post-quantum) key could be shown for this document, so this command checks its Ed25519 signature only.')
      : 'The sealed PDF for this envelope re-verifies offline. Run: npm run verify -- --fingerprint ' +
        "<your organization's signing-key fingerprint> <sealed.pdf>. Without it the verifier reports UNTRUSTED.",
  });

  try {
    await recordEnvelopeEvent({
      envelopeId: env.id,
      type: 'envelope.downloaded',
      actorUserId: ctx.userId,
      ipAddress: getClientIp(req.headers),
      userAgent: req.headers.get('user-agent') ?? 'unknown',
      data: { artifact: 'completion_certificate' },
    });
  } catch (err) {
    // Not recorded, so not served.
    const refused = downloadNotRecordedStatus(err);
    if (refused) return new NextResponse(refused.message, { status: refused.status });
    throw err;
  }
  childLogger({ route: 'envelope-certificate' }).info(
    { envelopeId: env.id, userId: ctx.userId },
    'completion certificate downloaded',
  );

  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="completion-certificate.pdf"',
      'cache-control': 'private, no-cache, no-store, must-revalidate',
    },
  });
}
