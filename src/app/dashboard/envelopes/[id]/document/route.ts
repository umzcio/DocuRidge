import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { getEnvelopeForOwner } from '@/lib/envelopes/service';
import { canonicalFailureResponse, serveCanonicalDocument } from '@/lib/documents/serve';
import { readPdfFromStorage, readSealedPdf } from '@/lib/storage';
import { prisma } from '@/lib/prisma';
import { recordEnvelopeEvent } from '@/lib/audit/envelope';
import { getClientIp } from '@/lib/util';
import { checkRateLimit } from '@/lib/ratelimit';

/**
 * Serve a PDF item of an envelope to the sender. If the envelope has been
 * sealed, prefer the sealed PDF (with stamped signatures and audit page) so
 * "Open in new tab" reflects what the recipient actually signed. Pass
 * ?original=1 to force the pre-seal document, which is the canonical copy
 * (what signers saw). Pass ?upload=1 for the bytes as uploaded, sealed or
 * not; that download is recorded as `envelope.downloaded` with
 * `variant: 'original'` (ordinary previews are not recorded), so it is
 * rate-limited per user and envelope, and the chain records a fixed number
 * of downloads per user (`REPEAT_BUDGETS`, audit/chain-budget.ts): the file
 * is still served past that number, the event is not added.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) return new NextResponse('Sign in required', { status: 401 });
  const { id } = await params;
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  const env = await getEnvelopeForOwner(ctx, id);
  if (!env) return new NextResponse('Not found', { status: 404 });

  const wantsOriginal = req.nextUrl.searchParams.get('original') === '1';
  const wantsUpload = req.nextUrl.searchParams.get('upload') === '1';
  if (!wantsOriginal && !wantsUpload) {
    const sealed = await prisma.sealedDocument.findUnique({
      where: { envelopeId: env.id },
      include: { documentFile: true },
    });
    if (sealed) {
      const buf = await readSealedPdf(sealed.documentFile.storagePath);
      return new NextResponse(new Uint8Array(buf), {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'cache-control': 'private, max-age=60',
        },
      });
    }
  }

  // Optional ?item=N selects which item; default to the first.
  const itemIdx = Math.max(0, parseInt(req.nextUrl.searchParams.get('item') ?? '0', 10));
  const item = env.items[itemIdx] ?? env.items[0];
  if (!item) return new NextResponse('No document', { status: 404 });

  let body: Buffer;
  if (wantsUpload) {
    // Every such download appends `envelope.downloaded` to the envelope's
    // chain, and any member who can read the envelope can ask for it.
    const rl = await checkRateLimit(`${session.user.id}:${env.id}`, 'envelope_event');
    if (!rl.allowed) {
      return new NextResponse('Too many requests', {
        status: 429,
        headers: { 'retry-after': String(rl.retryAfterSeconds) },
      });
    }
    body = await readPdfFromStorage(item.documentFile.storagePath);
    await recordEnvelopeEvent({
      envelopeId: env.id,
      type: 'envelope.downloaded',
      actorUserId: session.user.id,
      data: { itemId: item.id, variant: 'original' },
      ipAddress: getClientIp(req.headers),
      userAgent: req.headers.get('user-agent') ?? 'unknown',
    });
  } else {
    const served = await serveCanonicalDocument(item.documentFileId);
    if (!served.ok) return canonicalFailureResponse(served.status);
    body = served.bytes;
  }
  return new NextResponse(new Uint8Array(body), {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'cache-control': 'private, max-age=60',
    },
  });
}
