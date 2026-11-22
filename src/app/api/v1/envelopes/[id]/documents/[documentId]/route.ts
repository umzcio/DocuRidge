import { NextRequest, NextResponse } from 'next/server';
import { uploadedOriginalDisposition } from '@/lib/documents/original-download';
import { prisma } from '@/lib/prisma';
import { guardApiRequest, notFoundJson } from '@/lib/api/guard';
import { resolveApiActor } from '@/lib/api/auth';
import { authorize, AuthorizationError } from '@/lib/authz/can';
import {
  canonicalRefusal,
  documentRefusalMessage,
  recordDownload,
  serveRecorded,
  storedPdfRefusal,
  type CanonicalServe,
  type DocumentRefusal,
  type StoredServe,
  downloadNotRecordedStatus,
  isHeadRequest,
  serveCanonicalDocument,
  serveStoredPdf,
  storedPdfHeadResponse,
  storedPdfResponse,
  type RecordedDownload,
} from '@/lib/documents/serve';
import { getClientIp } from '@/lib/util';
import { childLogger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const MIME_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
};

/**
 * GET /api/v1/envelopes/:id/documents/:documentId — raw file bytes for one
 * envelope document, served with the document's stored content type. The
 * default is the canonical copy (what signers see); `?original=1` returns the
 * bytes as uploaded.
 *
 * Authorization mirrors the sealed-download can semantics: the same
 * `envelope:download_sealed` permission is checked through the centralized
 * `authorize()` matrix, using a synthetic AuthnContext built from the token's
 * creator (userId/orgId + their current org role). Downloads are recorded as
 * `envelope.downloaded` audit events naming the item and which bytes were
 * served (`variant: 'canonical' | 'original'`), as the dashboard route
 * records its `?upload=1` downloads.
 *
 * The token's per-minute read limit was counted by the guard; the download
 * also waits for a slot in the process-wide limit on reads in flight (503
 * with Retry-After when none comes free), and the file is streamed
 * (documents/serve.ts).
 */
type RouteContext = { params: Promise<{ id: string; documentId: string }> };

export function GET(req: NextRequest, ctx: RouteContext) {
  return respond(req, ctx, isHeadRequest(req));
}

/**
 * HEAD: the same checks (the token's read limit included) and headers, no
 * file opened, no read slot taken and no download recorded. Without this
 * export Next answers HEAD by running GET and dropping the body unread, which
 * held a slot until the stream gave up waiting to be read (and recorded a
 * download that never happened).
 */
export function HEAD(req: NextRequest, ctx: RouteContext) {
  return respond(req, ctx, true);
}

async function respond(req: NextRequest, { params }: RouteContext, head: boolean) {
  const guard = await guardApiRequest(req, 'read');
  if (!guard.ok) return guard.response;

  const { id, documentId } = await params;
  const env = await prisma.envelope.findFirst({
    where: { id, orgId: guard.auth.token.orgId, deletedAt: null, type: 'DOCUMENT' },
    include: { items: { include: { documentFile: true }, orderBy: { order: 'asc' } } },
  });
  if (!env) return notFoundJson('Envelope not found.');

  const item = env.items.find((i) => i.id === documentId);
  if (!item) return notFoundJson('Document not found.');

  const ctx = await resolveApiActor(guard.auth.token.orgId, guard.auth.token.userId);
  if (!ctx) {
    return NextResponse.json({ error: 'Token creator is no longer a member of this organization.' }, { status: 403 });
  }
  try {
    authorize(ctx, 'envelope:download_sealed', { orgId: env.orgId, createdById: env.createdById });
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }

  const variant = req.nextUrl.searchParams.get('original') === '1' ? 'original' : 'canonical';
  const ext = MIME_EXT[item.documentFile.mimeType] ?? '';
  const headers = {
    'content-type': item.documentFile.mimeType,
    // The upload is named as such, never as the copy that is signed (documents/original-download.ts).
    'content-disposition': variant === 'original'
      ? uploadedOriginalDisposition(item.title)
      : `attachment; filename="${escapeFilename(item.title)}${ext}"`,
    'cache-control': 'private, no-cache, no-store, must-revalidate',
  };
  if (head) return storedPdfHeadResponse(headers);

  const reader = { key: `api:${guard.auth.token.id}`, org: guard.auth.token.orgId, limited: true, signal: req.signal };
  const refusal = (refused: DocumentRefusal) =>
    NextResponse.json(
      { error: documentRefusalMessage(refused) },
      {
        status: refused.status,
        headers: refused.retryAfterSeconds ? { 'retry-after': String(refused.retryAfterSeconds) } : undefined,
      },
    );
  // A document that cannot be shown is refused before anything is recorded.
  // So is an upload whose file is gone (it used to end in a 500).
  const unavailable =
    variant === 'canonical'
      ? await canonicalRefusal(item.documentFileId, reader)
      : await storedPdfRefusal('upload', item.documentFile.storagePath);
  if (unavailable) return refusal(unavailable);
  const download = {
    envelopeId: env.id,
    actorUserId: ctx.userId,
    data: { itemId: item.id, variant },
    ipAddress: getClientIp(req.headers),
    userAgent: req.headers.get('user-agent') ?? 'unknown',
  };
  // The record first, then the slot and the file: nothing is held while the
  // record waits on the chain (its lock, or a seal's fence). A download that
  // cannot be recorded is not served; one recorded whose file then cannot be
  // served (409, 503) stays recorded, as one cut off partway does.
  let recorded: RecordedDownload;
  try {
    recorded = await recordDownload(download);
  } catch (err) {
    const refused = downloadNotRecordedStatus(err);
    if (refused) return NextResponse.json({ error: refused.message }, { status: refused.status });
    throw err;
  }
  // Recorded; if this server then cannot serve it (not: the client dropped it), the chain is told.
  const served = await serveRecorded<StoredServe | CanonicalServe>(recorded, () =>
    variant === 'original'
      ? serveStoredPdf('upload', item.documentFile.storagePath, reader)
      : serveCanonicalDocument(item.documentFileId, reader),
  );
  if (!served.ok) return refusal(served);
  childLogger({ route: 'api-document-download' }).info(
    { envelopeId: env.id, documentId: item.id, userId: ctx.userId },
    'document downloaded via API',
  );

  return storedPdfResponse(served.body, headers);
}

function escapeFilename(s: string): string {
  return s.replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 80);
}
