import { NextRequest, NextResponse } from 'next/server';
import { loadGatedSigningSession } from '@/lib/signing/session-gate';
import {
  documentRefusalResponse,
  isHeadRequest,
  serveCanonicalDocument,
  serveStoredPdf,
  storedPdfHeadResponse,
  storedPdfResponse,
} from '@/lib/documents/serve';
import { uploadedOriginalDisposition } from '@/lib/documents/original-download';

/**
 * Serve one of the envelope's PDFs for a signing session. Auth: signing token,
 * recipient bound, plus the access-code unlock proof when the recipient has a
 * code. `?item=<envelope item id>` picks the document; without it, the first.
 * A signer is shown the canonical copy (what the seal starts from); if it
 * cannot be shown, nothing is served. `?upload=1` downloads the file as it
 * was uploaded instead, for its text (a flattened copy has none): always as
 * an attachment named as the uploaded file and not the signed record
 * (documents/original-download.ts), never in the signing view, and never
 * what is sealed. Each request, either kind, counts against the recipient's
 * `document_read` limit and the process-wide limit on reads in flight, and
 * the file is streamed, never held whole (documents/serve.ts).
 * Intentionally separate from the sender-facing sealed-PDF download route.
 */
export function GET(req: NextRequest, ctx: { params: Promise<{ token: string }> }) {
  return respond(req, ctx, isHeadRequest(req));
}

/**
 * HEAD: the same checks and headers, no file opened and no read slot taken.
 * Without this export Next answers HEAD by running GET and dropping the body
 * unread, which held a slot until the stream gave up waiting to be read.
 */
export function HEAD(req: NextRequest, ctx: { params: Promise<{ token: string }> }) {
  return respond(req, ctx, true);
}

async function respond(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> },
  head: boolean,
) {
  const { token } = await params;
  const session = await loadGatedSigningSession(token);
  if (!session.ok) {
    return new NextResponse('Document not available', { status: 403 });
  }
  const itemId = new URL(req.url).searchParams.get('item');
  const item = itemId
    ? session.envelope.items.find((i) => i.id === itemId)
    : session.envelope.items[0];
  if (!item) return new NextResponse('No document', { status: 404 });
  const reader = { key: `sign:${session.recipient.id}`, org: session.envelope.orgId, signal: req.signal };
  if (new URL(req.url).searchParams.get('upload') === '1') {
    const original = {
      'content-type': 'application/pdf',
      'cache-control': 'private, max-age=60',
      'content-disposition': uploadedOriginalDisposition(item.title),
    };
    if (head) return storedPdfHeadResponse(original);
    const served = await serveStoredPdf('upload', item.documentFile.storagePath, reader);
    return served.ok ? storedPdfResponse(served.body, original) : documentRefusalResponse(served);
  }
  const headers = { 'content-type': 'application/pdf', 'cache-control': 'private, max-age=60' };
  if (head) return storedPdfHeadResponse(headers);
  const served = await serveCanonicalDocument(item.documentFileId, reader);
  if (!served.ok) return documentRefusalResponse(served);
  return storedPdfResponse(served.body, headers);
}
