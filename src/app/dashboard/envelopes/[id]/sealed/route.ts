import { checkRateLimit } from '@/lib/ratelimit';
import { NextRequest, NextResponse } from 'next/server';
import { redirectTo } from '@/lib/request-origin';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { authorize } from '@/lib/authz/can';
import {
  documentReadLimit,
  documentRefusalResponse,
  recordDownload,
  serveRecorded,
  downloadNotRecordedStatus,
  isHeadRequest,
  serveStoredPdf,
  storedPdfRefusal,
  storedPdfHeadResponse,
  storedPdfResponse,
  type RecordedDownload,
} from '@/lib/documents/serve';
import { childLogger } from '@/lib/logger';
import { getClientIp } from '@/lib/util';

export function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return respond(req, ctx, isHeadRequest(req));
}

/**
 * HEAD: the same checks and headers, no file opened, no read slot taken and
 * no download recorded. Without this export Next answers HEAD by running GET
 * and dropping the body unread, which held a slot until the stream gave up
 * waiting to be read (and recorded a download that never happened).
 */
export function HEAD(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return respond(req, ctx, true);
}

async function respond(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
  head: boolean,
) {
  const session = await getSession();
  if (!session) return redirectTo(req, '/DocuRidge/login');
  const { id } = await params;
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const env = await prisma.envelope.findFirst({
    where: { id, orgId: ctx.orgId, deletedAt: null },
    include: { sealed: { include: { documentFile: true } } },
  });
  if (!env || !env.sealed) {
    return new NextResponse('Sealed PDF not available', { status: 404 });
  }
  authorize(ctx, 'envelope:download_sealed', { orgId: env.orgId, createdById: env.createdById });

  const headers = {
    'content-type': 'application/pdf',
    'content-disposition': `attachment; filename="${escapeFilename(env.title)}.signed.pdf"`,
    'cache-control': 'private, no-cache, no-store, must-revalidate',
  };
  if (head) return storedPdfHeadResponse(headers);

  // In this order, so that no read slot and no open file waits on the audit
  // chain (its lock, or a seal's fence, can hold a record for seconds to
  // minutes): the user's `document_read` limit, then the record, then the
  // slot and the file, streamed (documents/serve.ts). A download that cannot
  // be recorded is not served; one recorded whose file then cannot be opened
  // stays recorded, as one cut off partway does.
  const reader = { key: `user:${ctx.userId}`, org: ctx.orgId, signal: req.signal };
  // This download appends to the envelope's chain, like the upload download
  // and the audit export: the same per-user-and-envelope limit, first.
  const events = await checkRateLimit(`${ctx.userId}:${env.id}`, 'envelope_event');
  if (!events.allowed) {
    return new NextResponse('Too many requests', {
      status: 429,
      headers: { 'retry-after': String(events.retryAfterSeconds) },
    });
  }
  const over = await documentReadLimit(reader);
  if (over) return documentRefusalResponse(over);
  // A file that is gone is refused before anything is recorded.
  const gone = await storedPdfRefusal('sealed', env.sealed.documentFile.storagePath);
  if (gone) return documentRefusalResponse(gone);
  const download = {
    envelopeId: env.id,
    actorUserId: ctx.userId,
    ipAddress: getClientIp(req.headers),
    userAgent: req.headers.get('user-agent') ?? 'unknown',
  };
  let recorded: RecordedDownload;
  try {
    recorded = await recordDownload(download);
  } catch (err) {
    const refused = downloadNotRecordedStatus(err);
    if (refused) return new Response(refused.message, { status: refused.status });
    throw err;
  }
  // Recorded; if this server then cannot serve it (not: the client dropped it), the chain is told.
  const sealedPath = env.sealed.documentFile.storagePath;
  const served = await serveRecorded(recorded, () => serveStoredPdf('sealed', sealedPath, { ...reader, limited: true }));
  if (!served.ok) return documentRefusalResponse(served);
  childLogger({ route: 'envelope-sealed-download' }).info(
    { envelopeId: env.id, userId: ctx.userId },
    'sealed PDF downloaded',
  );

  return storedPdfResponse(served.body, headers);
}

function escapeFilename(s: string): string {
  return s.replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 80);
}
