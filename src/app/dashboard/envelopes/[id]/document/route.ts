import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { getEnvelopeForOwner } from '@/lib/envelopes/service';
import {
  documentReadLimit,
  documentRefusalResponse,
  recordDownload,
  serveRecorded,
  downloadNotRecordedStatus,
  isHeadRequest,
  serveCanonicalDocument,
  serveStoredPdf,
  storedPdfRefusal,
  storedPdfHeadResponse,
  storedPdfResponse,
  type RecordedDownload,
} from '@/lib/documents/serve';
import { prisma } from '@/lib/prisma';
import { uploadedOriginalDisposition } from '@/lib/documents/original-download';
import { getClientIp } from '@/lib/util';
import { checkRateLimit } from '@/lib/ratelimit';

/**
 * Serve a PDF item of an envelope to the sender. If the envelope has been
 * sealed, prefer the sealed PDF (with stamped signatures and audit page) so
 * "Open in new tab" reflects what the recipient actually signed. Pass
 * ?original=1 to force the pre-seal document, which is the canonical copy
 * (what signers saw). Pass ?upload=1 for the bytes as uploaded, sealed or
 * not, for their text (canonical copies are flattened), always as an
 * attachment named as the uploaded file and not the signed record
 * (documents/original-download.ts); that download is recorded as `envelope.downloaded` with
 * `variant: 'original'` (ordinary previews are not recorded), so it is
 * rate-limited per user and envelope. The chain thins that record
 * (`EVENT_POLICY`, audit/chain-budget.ts): a user's first download of each
 * upload is always recorded, and a repeat when their last recorded download
 * of the same upload is older than a window that starts at an hour and
 * widens to a day; a repeat in between is served and adds no event. A first
 * download the chain cannot record (an unsealed chain down to the room it
 * keeps for signers) is answered 409, not served. Whichever file
 * it is, the request also counts against the user's `document_read` limit
 * and the process-wide limit on reads in flight, and the file is streamed
 * (documents/serve.ts).
 */
export function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return respond(req, ctx, isHeadRequest(req));
}

/**
 * HEAD: the same checks and headers, no file opened and no read slot taken,
 * and for ?upload=1 nothing counted or recorded (nothing is downloaded).
 * Without this export Next answers HEAD by running GET and dropping the body
 * unread, which held a slot until the stream gave up waiting to be read.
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
  if (!session) return new NextResponse('Sign in required', { status: 401 });
  const { id } = await params;
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  const env = await getEnvelopeForOwner(ctx, id);
  if (!env) return new NextResponse('Not found', { status: 404 });
  const reader = { key: `user:${session.user.id}`, org: session.orgId, signal: req.signal };
  const headers = { 'content-type': 'application/pdf', 'cache-control': 'private, max-age=60' };

  const wantsOriginal = req.nextUrl.searchParams.get('original') === '1';
  const wantsUpload = req.nextUrl.searchParams.get('upload') === '1';
  if (!wantsOriginal && !wantsUpload) {
    const sealed = await prisma.sealedDocument.findUnique({
      where: { envelopeId: env.id },
      include: { documentFile: true },
    });
    if (sealed) {
      if (head) return storedPdfHeadResponse(headers);
      const served = await serveStoredPdf('sealed', sealed.documentFile.storagePath, reader);
      return served.ok ? storedPdfResponse(served.body, headers) : documentRefusalResponse(served);
    }
  }

  // Optional ?item=N selects which item; default to the first.
  const itemIdx = Math.max(0, parseInt(req.nextUrl.searchParams.get('item') ?? '0', 10));
  const item = env.items[itemIdx] ?? env.items[0];
  if (!item) return new NextResponse('No document', { status: 404 });
  if (head) {
    return storedPdfHeadResponse(wantsUpload ? { ...headers, 'content-disposition': uploadedOriginalDisposition(item.title) } : headers);
  }

  if (!wantsUpload) {
    const served = await serveCanonicalDocument(item.documentFileId, reader);
    return served.ok ? storedPdfResponse(served.body, headers) : documentRefusalResponse(served);
  }
  // Every such download appends `envelope.downloaded` to the envelope's
  // chain, and any member who can read the envelope can ask for it. This
  // limit comes before the read's own: it is the tighter of the two, so the
  // request it refuses spends none of the user's `document_read` limit,
  // waits for no read slot and opens no file.
  const rl = await checkRateLimit(`${session.user.id}:${env.id}`, 'envelope_event');
  if (!rl.allowed) {
    return new NextResponse('Too many requests', {
      status: 429,
      headers: { 'retry-after': String(rl.retryAfterSeconds) },
    });
  }
  // Then the read's own limit, then the record, and only then the slot and
  // the file: nothing is held while the record waits on the chain (its lock,
  // or a seal's fence). A download that cannot be recorded is not served.
  const over = await documentReadLimit(reader);
  if (over) return documentRefusalResponse(over);
  // A file that is gone is refused before anything is recorded.
  const gone = await storedPdfRefusal('upload', item.documentFile.storagePath);
  if (gone) return documentRefusalResponse(gone);
  const download = {
    envelopeId: env.id,
    actorUserId: session.user.id,
    data: { itemId: item.id, variant: 'original' },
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
  const served = await serveRecorded(recorded, () =>
    serveStoredPdf('upload', item.documentFile.storagePath, { ...reader, limited: true }),
  );
  if (!served.ok) return documentRefusalResponse(served);
  // Saved under a name that says what it is: the upload, not the signed record.
  return storedPdfResponse(served.body, { ...headers, 'content-disposition': uploadedOriginalDisposition(item.title) });
}
