import { NextRequest, NextResponse } from 'next/server';
import { loadGatedSigningSession } from '@/lib/signing/session-gate';
import { documentReadLimit, documentRefusalResponse, CANONICAL_RETRY_AFTER_SECONDS } from '@/lib/documents/serve';
import { DocumentReadAbortedError, DocumentReadBusyError, admitDocumentRead } from '@/lib/documents/read-gate';
import { readSigningStamp } from '@/lib/signing/field-meta';
import { readImageValue } from '@/lib/signing/stored-image';
import { maxImageBase64Length } from '@/lib/signing/signature-image';
import { SIGNING_TOKEN_MAX_LENGTH } from '@/lib/signing/form-input';
import { isOthersStampShown } from '@/lib/signing/others-content';

/**
 * One STAMP field's image, for the signing page (`?field=<field id>&v=<digest>`).
 * The page names each distinct image once, by the first field showing it, so
 * the browser fetches it once however many fields show it, and the page
 * itself carries no image bytes (signing/field-meta.ts).
 *
 * Auth as the document route's: the signing token, bound to its recipient,
 * plus the access-code unlock proof when the recipient has a code; only the
 * STAMP fields the page shows them: their own, and the sender's stamps placed
 * for other recipients who sign (signing/others-content.ts). Each GET counts against the recipient's
 * `document_read` limit and then holds a slot of the process-wide limit on
 * reads in flight (shared out per organisation, documents/read-gate.ts) from
 * before the image is read until its last byte has been handed on, so the
 * image bytes the process holds for these requests are bounded by the
 * number of slots, whoever asks. `v` is the image's digest: a URL whose
 * digest is the stored image's may be kept by the browser.
 */
export function GET(req: NextRequest, ctx: { params: Promise<{ token: string }> }) {
  return respond(req, ctx, false);
}

/** HEAD: the same checks, no image read, no slot taken, no limit counted. */
export function HEAD(req: NextRequest, ctx: { params: Promise<{ token: string }> }) {
  return respond(req, ctx, true);
}

const CHUNK_BYTES = 64 * 1024;

async function respond(req: NextRequest, { params }: { params: Promise<{ token: string }> }, head: boolean) {
  const { token } = await params;
  if (token.length > SIGNING_TOKEN_MAX_LENGTH) return new NextResponse('Not available', { status: 403 });
  const session = await loadGatedSigningSession(token);
  if (!session.ok) return new NextResponse('Not available', { status: 403 });
  const search = new URL(req.url).searchParams;
  const fieldId = search.get('field') ?? '';
  if (fieldId.length === 0 || fieldId.length > 128) return new NextResponse('No stamp', { status: 404 });
  const own = session.envelope.fields.some(
    (f) => f.id === fieldId && f.recipientId === session.recipient.id && f.type === 'STAMP',
  );
  if (!own && !(await isOthersStampShown(session.envelope.id, session.recipient.id, fieldId))) {
    return new NextResponse('No stamp', { status: 404 });
  }
  if (head) return new NextResponse(null, { status: 200, headers: { 'cache-control': 'private, no-store' } });

  const reader = { key: `sign:${session.recipient.id}`, org: session.envelope.orgId };
  const over = await documentReadLimit(reader);
  if (over) return documentRefusalResponse(over);
  let slot;
  try {
    slot = await admitDocumentRead(reader.key, reader.org, req.signal);
  } catch (err) {
    if (!(err instanceof DocumentReadBusyError || err instanceof DocumentReadAbortedError)) throw err;
    return documentRefusalResponse({ ok: false, status: 503, retryAfterSeconds: CANONICAL_RETRY_AFTER_SECONDS });
  }
  let bytes: Buffer;
  let format: string;
  let cacheable: boolean;
  try {
    const stored = await readSigningStamp(session.envelope.id, fieldId);
    const read = stored ? readImageValue(stored.stamp, maxImageBase64Length() + 64) : null;
    if (!stored || !read?.ok || !read.format) {
      slot.release();
      return new NextResponse('No stamp', { status: 404 });
    }
    bytes = read.bytes;
    format = read.format;
    cacheable = search.get('v') === stored.digest;
  } catch (err) {
    slot.release();
    throw err;
  }

  // Handed on a chunk at a time as the response asks for it; the slot is
  // given back with the last chunk, a cancel, or the gate's time limit.
  let at = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      pull(c) {
        if (slot.released) return;
        const end = Math.min(at + CHUNK_BYTES, bytes.length);
        c.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset + at, end - at));
        at = end;
        if (at >= bytes.length) {
          c.close();
          slot.release();
        }
      },
      cancel() {
        slot.release();
      },
    },
    { highWaterMark: 0 },
  );
  slot.onRelease(() => {
    if (at < bytes.length) {
      try {
        controller?.error(new Error('The stamp was not read in time'));
      } catch {
        // Already closed or errored.
      }
    }
  });
  return new NextResponse(stream, {
    status: 200,
    headers: {
      'content-type': `image/${format}`,
      'content-length': String(bytes.length),
      'cache-control': cacheable ? 'private, max-age=3600, immutable' : 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}
