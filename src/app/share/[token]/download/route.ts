import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { documentRefusalResponse, serveStoredPdf, storedPdfResponse } from '@/lib/documents/serve';

export const dynamic = 'force-dynamic';

/**
 * Public sealed-PDF download route gated by the share token. Mirrors
 * /share/[token]/page.tsx's checks (token exists, not expired, not
 * revoked, envelope completed) and serves the sealed PDF stream. Each
 * download counts against the link's `document_read` limit and the
 * process-wide limit on reads in flight (documents/serve.ts).
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ token: string }> },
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

  const served = await serveStoredPdf('sealed', sealed.documentFile.storagePath, { key: `share:${share.id}` });
  if (!served.ok) return documentRefusalResponse(served);
  // Suggest a friendly filename to clients without leaking the envelope id.
  const filename = `${share.envelope.title.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'document'}.pdf`;
  return storedPdfResponse(served.body, {
    'content-type': 'application/pdf',
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'private, max-age=30',
  });
}
