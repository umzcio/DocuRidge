import { NextRequest, NextResponse } from 'next/server';
import { loadGatedSigningSession } from '@/lib/signing/session-gate';
import {
  documentRefusalResponse,
  isHeadRequest,
  serveCanonicalDocument,
  storedPdfHeadResponse,
  storedPdfResponse,
} from '@/lib/documents/serve';

/**
 * Serve one of the envelope's PDFs for a signing session. Auth: signing token,
 * recipient bound, plus the access-code unlock proof when the recipient has a
 * code. `?item=<envelope item id>` picks the document; without it, the first.
 * A signer is only ever shown the canonical copy (what the seal starts from),
 * never the uploaded original; if it cannot be shown, nothing is served.
 * Each request counts against the recipient's `document_read` limit and the
 * process-wide limit on reads in flight, and the file is streamed, never
 * held whole (documents/serve.ts).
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
  const headers = { 'content-type': 'application/pdf', 'cache-control': 'private, max-age=60' };
  if (head) return storedPdfHeadResponse(headers);
  const served = await serveCanonicalDocument(item.documentFileId, {
    key: `sign:${session.recipient.id}`,
    signal: req.signal,
  });
  if (!served.ok) return documentRefusalResponse(served);
  return storedPdfResponse(served.body, headers);
}
