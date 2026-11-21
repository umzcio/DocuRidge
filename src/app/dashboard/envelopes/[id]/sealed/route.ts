import { NextRequest, NextResponse } from 'next/server';
import { redirectTo } from '@/lib/request-origin';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { authorize } from '@/lib/authz/can';
import {
  documentReadLimit,
  documentRefusalResponse,
  notServedReason,
  recordDownloadNotServed,
  downloadNotRecordedStatus,
  isHeadRequest,
  serveStoredPdf,
  storedPdfRefusal,
  storedPdfHeadResponse,
  storedPdfResponse,
} from '@/lib/documents/serve';
import { recordEnvelopeEvent } from '@/lib/audit/envelope';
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
  const reader = { key: `user:${ctx.userId}`, signal: req.signal };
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
  try {
    await recordEnvelopeEvent({ ...download, type: 'envelope.downloaded' });
  } catch (err) {
    const refused = downloadNotRecordedStatus(err);
    if (refused) return new Response(refused.message, { status: refused.status });
    throw err;
  }
  const served = await serveStoredPdf('sealed', env.sealed.documentFile.storagePath, { ...reader, limited: true });
  if (!served.ok) {
    // Recorded, and then not served: the chain is told what became of it.
    await recordDownloadNotServed(download, notServedReason(served));
    return documentRefusalResponse(served);
  }
  childLogger({ route: 'envelope-sealed-download' }).info(
    { envelopeId: env.id, userId: ctx.userId },
    'sealed PDF downloaded',
  );

  return storedPdfResponse(served.body, headers);
}

function escapeFilename(s: string): string {
  return s.replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 80);
}
