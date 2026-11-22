import { NextResponse } from 'next/server';
import { captureClientContext } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { recordShareAccess } from '@/lib/share/access';
import {
  documentRefusalResponse,
  isHeadRequest,
  serveStoredPdf,
  storedPdfHeadResponse,
  storedPdfResponse,
} from '@/lib/documents/serve';

export const dynamic = 'force-dynamic';

/**
 * Public sealed-PDF download route gated by the share token. Mirrors
 * /share/[token]/page.tsx's checks (token exists, not expired, not
 * revoked, envelope completed) and serves the sealed PDF stream. Each
 * download counts against the link's `document_read` limit and the
 * process-wide limit on reads in flight (documents/serve.ts).
 *
 * A download that is served is counted on the share row and offered to the
 * envelope's audit chain (`envelope.share_downloaded`, share/access.ts),
 * whether or not the page was ever loaded: this URL is all a holder of the
 * link needs, and it used to leave no trace. That happens once the file is
 * open and its read slot held, so what is recorded is a download the server
 * was about to send, never one it then refused as busy; the envelope is
 * sealed, so the chain has no seal to wait behind, and the slot is held for
 * one short append more. A HEAD, a refusal or a link that is no longer good
 * records nothing.
 */
export function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  return respond(req, ctx, isHeadRequest(req));
}

/**
 * HEAD: the same checks and headers, no file opened and no read slot taken.
 * Without this export Next answers HEAD by running GET and dropping the body
 * unread, which held a slot until the stream gave up waiting to be read.
 */
export function HEAD(req: Request, ctx: { params: Promise<{ token: string }> }) {
  return respond(req, ctx, true);
}

async function respond(
  req: Request,
  { params }: { params: Promise<{ token: string }> },
  head: boolean,
) {
  const { token } = await params;
  const share = await prisma.envelopeShare.findUnique({
    where: { token },
    include: {
      envelope: {
        include: {
          sealed: { include: { documentFile: true } },
        },
      },
    },
  });
  if (!share) return new NextResponse('Not found', { status: 404 });
  if (share.revokedAt) return new NextResponse('Revoked', { status: 410 });
  if (share.expiresAt.getTime() < Date.now()) return new NextResponse('Expired', { status: 410 });
  if (share.envelope.status !== 'COMPLETED') return new NextResponse('Not available', { status: 404 });
  const sealed = share.envelope.sealed;
  if (!sealed) return new NextResponse('Not sealed', { status: 404 });

  // Suggest a friendly filename to clients without leaking the envelope id.
  const filename = `${share.envelope.title.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'document'}.pdf`;
  const headers = {
    'content-type': 'application/pdf',
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'private, max-age=30',
  };
  if (head) return storedPdfHeadResponse(headers);
  const served = await serveStoredPdf('sealed', sealed.documentFile.storagePath, {
    key: `share:${share.id}`,
    org: share.envelope.orgId,
    signal: req.signal,
  });
  if (!served.ok) return documentRefusalResponse(served);
  await recordShareAccess({
    share,
    envelopeId: share.envelopeId,
    kind: 'download',
    ...captureClientContext(req.headers),
  });
  return storedPdfResponse(served.body, headers);
}
