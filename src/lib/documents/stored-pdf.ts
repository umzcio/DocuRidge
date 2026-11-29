/**
 * A stored PDF as a response body, read from disk a chunk at a time: the
 * whole file is never in memory and nothing here hashes more than a chunk
 * between two turns of the event loop.
 *
 * A file with a recorded sha256 (a canonical copy) is hashed twice from the
 * one open file. Once before anything is sent, so a file that is not the
 * bytes its row names is refused with nothing served; and again as it is
 * sent, with the last chunk held back until the digest matches, so bytes
 * changed in place between the two passes never arrive as a complete
 * response (the stream fails, and the declared content-length is not met).
 *
 * The body holds its read slot (read-gate.ts) until it has been read to the
 * end, cancelled or discarded. A consumer that never starts reading loses
 * it STORED_PDF_FIRST_READ_MS after the body was handed over, one that stops reading after
 * STORED_PDF_STALL_MS, and one still reading when the slot's own limit runs
 * out.
 */

import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { withDocumentVerify, type DocumentReadSlot } from './read-gate';

/** Bytes hashed per read in the pass before sending (one reused buffer per read). */
const VERIFY_CHUNK_BYTES = 256 * 1024;
/** Largest chunk handed to the response; at most one is held per read in flight. */
export const STORED_PDF_CHUNK_BYTES = 64 * 1024;
/** Longest wait for the consumer to ask for the next chunk. */
export const STORED_PDF_STALL_MS = 30_000;
/**
 * Longest wait for the consumer to ask for the first chunk, counted from
 * when the route hands the body to its response (`arm`). The server asks for
 * it as soon as the route has answered, whatever the client's speed and
 * whether or not a proxy buffers the response (a slow client only slows the
 * chunks after it), so a body still unread this long after that is one
 * nobody will read: a response that was dropped, or a client gone before it
 * was sent. It is not counted from when the body was opened: whatever a
 * route does in between is the route's time, not the reader's (a download
 * whose audit record waited 5.2 s for the chain's lock was once cut off
 * with nothing sent, though recorded).
 */
export const STORED_PDF_FIRST_READ_MS = 5_000;

/** The file is not the bytes its row names (before or while it was sent). */
export class StoredPdfIntegrityError extends Error {
  constructor() {
    super('The stored file does not match its record');
    this.name = 'StoredPdfIntegrityError';
  }
}

export interface StoredPdfBody {
  /** The file's length, for content-length. */
  size: number;
  stream: ReadableStream<Uint8Array>;
  /**
   * Start the wait for the first read: call it when the body is handed to
   * the response (`storedPdfResponse` does). Until then only the slot's own
   * limit (read-gate.ts) and the request's abort end an unread body.
   * Idempotent, and a no-op once the body is being read.
   */
  arm(): void;
  /** Drop the body unsent: close the file and give the slot back. Idempotent. */
  discard(): void;
  /**
   * Its read slot has been given back (out of time, the request aborted, or
   * discarded): the body ends with it, so it can no longer be served.
   */
  readonly released: boolean;
}

/** sha256 of exactly `size` bytes of the file, or null when it is shorter or longer than that. */
async function digestOf(file: FileHandle, size: number, stopped: () => boolean): Promise<string | null> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(VERIFY_CHUNK_BYTES, size)));
  let at = 0;
  while (at < size) {
    // An awaited read from the thread pool: other requests run between chunks.
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - at), at);
    // The slot was given back (the request was aborted, or ran out of time): nothing more is hashed.
    if (stopped()) throw new Error('The read was given up');
    if (bytesRead === 0) return null;
    hash.update(buffer.subarray(0, bytesRead));
    at += bytesRead;
  }
  if ((await file.read(buffer, 0, 1, size)).bytesRead > 0) return null;
  return hash.digest('hex');
}

/**
 * Open the file at `path` (already checked to lie inside its storage root)
 * as a body for the read holding `slot`. With `expect`, the file must hash
 * to that sha256: StoredPdfIntegrityError otherwise, before anything is
 * served. A missing or unreadable file rejects with the file system's error.
 * On any rejection the slot is still the caller's to release.
 *
 * `onIntegrityFailure` is called when the file's bytes change after the
 * first pass (the stream then fails short of its end).
 */
export async function openStoredPdf(
  path: string,
  slot: DocumentReadSlot,
  expect?: { sha256: string; onIntegrityFailure?: () => void },
): Promise<StoredPdfBody> {
  const file = await open(path, 'r');
  let size: number;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Not a file');
    size = stat.size;
    const stopped = () => slot.released;
    if (expect && (await withDocumentVerify(slot, async () => (stopped() ? null : digestOf(file, size, stopped)))) !== expect.sha256) {
      if (stopped()) throw new Error('The read was given up');
      throw new StoredPdfIntegrityError();
    }
    if (slot.released) throw new Error('The read ran out of time');
  } catch (err) {
    await file.close().catch(() => undefined);
    throw err;
  }

  const hash = expect ? createHash('sha256') : null;
  let at = 0;
  let ended = false;
  let pulled = false;
  let stall: ReturnType<typeof setTimeout> | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;

  /** Close the file and give the slot back; `err` fails the stream for its consumer. */
  const end = (err?: Error) => {
    if (ended) return;
    ended = true;
    clearTimeout(stall);
    if (err) {
      try {
        controller.error(err);
      } catch {
        // Already closed or cancelled.
      }
    }
    void file.close().catch(() => undefined);
    slot.release();
  };
  const watch = (ms: number) => {
    clearTimeout(stall);
    stall = setTimeout(() => end(new Error('The document was not read in time')), ms);
    stall.unref?.();
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      async pull() {
        if (ended) return;
        pulled = true;
        watch(STORED_PDF_STALL_MS);
        try {
          const want = Math.min(STORED_PDF_CHUNK_BYTES, size - at);
          const buffer = Buffer.allocUnsafe(want);
          const bytesRead = want > 0 ? (await file.read(buffer, 0, want, at)).bytesRead : 0;
          if (ended) return;
          // Shorter than it was when it was opened: not the file that was checked.
          if (want > 0 && bytesRead === 0) throw new StoredPdfIntegrityError();
          const chunk = new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
          hash?.update(chunk);
          at += bytesRead;
          if (at < size) return controller.enqueue(chunk);
          // The last chunk leaves only once the whole file has hashed to its record.
          if (hash && hash.digest('hex') !== expect!.sha256) throw new StoredPdfIntegrityError();
          if (bytesRead > 0) controller.enqueue(chunk);
          controller.close();
          end();
        } catch (err) {
          if (err instanceof StoredPdfIntegrityError) expect?.onIntegrityFailure?.();
          end(err instanceof Error ? err : new Error('The document could not be read'));
        }
      },
      cancel() {
        end();
      },
    },
    // Nothing is read from disk until the response asks for it.
    { highWaterMark: 0 },
  );
  // Out of time (read-gate.ts) or released by the caller: the stream ends with it.
  slot.onRelease(() => end(new Error('The document was not read in time')));
  let armed = false;
  const arm = () => {
    if (armed || ended || pulled) return;
    armed = true;
    watch(STORED_PDF_FIRST_READ_MS);
  };
  return {
    size,
    stream,
    arm,
    discard: () => end(new Error('The document was not sent')),
    get released() {
      return slot.released;
    },
  };
}
