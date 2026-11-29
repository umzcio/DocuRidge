import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, openSync, rmSync, writeFileSync, writeSync, closeSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitDocumentRead, documentReadsInFlight } from './read-gate';
import {
  STORED_PDF_CHUNK_BYTES,
  STORED_PDF_FIRST_READ_MS,
  STORED_PDF_STALL_MS,
  StoredPdfIntegrityError,
  openStoredPdf,
} from './stored-pdf';

const dir = mkdtempSync(join(tmpdir(), 'docuridge-stored-pdf-'));
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
let n = 0;
function fileOf(bytes: Uint8Array): string {
  const path = join(dir, `f${n++}.pdf`);
  writeFileSync(path, bytes);
  return path;
}
/** Overwrite bytes in place: the same file (inode) an open handle reads. */
function overwrite(path: string, at: number, bytes: Uint8Array): void {
  const fd = openSync(path, 'r+');
  writeSync(fd, bytes, 0, bytes.byteLength, at);
  closeSync(fd);
}
async function readAll(stream: ReadableStream<Uint8Array>): Promise<{ chunks: Uint8Array[]; error: unknown }> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { chunks, error: null };
      chunks.push(value);
    }
  } catch (error) {
    return { chunks, error };
  }
}

afterEach(() => {
  vi.useRealTimers();
  expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('openStoredPdf', () => {
  it.each([0, 1, STORED_PDF_CHUNK_BYTES, STORED_PDF_CHUNK_BYTES + 1, 1_000_003])(
    'streams a %d-byte file whole, in chunks no larger than the chunk size, then gives its slot back',
    async (size) => {
      const bytes = randomBytes(size);
      const slot = await admitDocumentRead('k', 'org:k');
      const body = await openStoredPdf(fileOf(bytes), slot, { sha256: sha256(bytes) });
      expect(body.size).toBe(size);
      expect(slot.released).toBe(false);
      const { chunks, error } = await readAll(body.stream);
      expect(error).toBeNull();
      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
      expect(chunks.every((c) => c.byteLength <= STORED_PDF_CHUNK_BYTES)).toBe(true);
      expect(slot.released).toBe(true);
    },
  );

  it('reads nothing from the file until the consumer asks', async () => {
    const bytes = randomBytes(500_000);
    const path = fileOf(bytes);
    const slot = await admitDocumentRead('k', 'org:k');
    // No sha256: nothing reads the file before the stream is pulled.
    const body = await openStoredPdf(path, slot);
    overwrite(path, 0, Buffer.from('changed before the first pull'));
    const { chunks } = await readAll(body.stream);
    expect(Buffer.concat(chunks).subarray(0, 7).toString()).toBe('changed');
  });

  it('refuses a file that is not the bytes its record names, serving nothing', async () => {
    const bytes = randomBytes(200_000);
    const slot = await admitDocumentRead('k', 'org:k');
    await expect(openStoredPdf(fileOf(bytes), slot, { sha256: sha256(randomBytes(8)) })).rejects.toBeInstanceOf(
      StoredPdfIntegrityError,
    );
    // The slot stays the caller's to release when opening fails.
    expect(slot.released).toBe(false);
    slot.release();
  });

  it('refuses a file with bytes after the ones that hash to its record', async () => {
    const bytes = randomBytes(1000);
    const path = fileOf(bytes);
    const slot = await admitDocumentRead('k', 'org:k');
    const body = await openStoredPdf(path, slot, { sha256: sha256(bytes) });
    body.discard();
    // The same prefix with more appended is another file.
    const longer = fileOf(Buffer.concat([bytes, Buffer.from('x')]));
    const slot2 = await admitDocumentRead('k', 'org:k');
    const size1000 = { sha256: sha256(bytes) };
    await expect(openStoredPdf(longer, slot2, size1000)).rejects.toBeInstanceOf(StoredPdfIntegrityError);
    slot2.release();
  });

  it('rejects for a missing file and leaves the slot to the caller', async () => {
    const slot = await admitDocumentRead('k', 'org:k');
    await expect(openStoredPdf(join(dir, 'missing.pdf'), slot)).rejects.toMatchObject({ code: 'ENOENT' });
    slot.release();
  });

  it.each([
    ['at its start', 0],
    ['in its last chunk', 5 * STORED_PDF_CHUNK_BYTES + 10],
  ])('bytes changed %s after the check never arrive as a whole response', async (_where, at) => {
    const bytes = randomBytes(5 * STORED_PDF_CHUNK_BYTES + 100);
    const path = fileOf(bytes);
    const slot = await admitDocumentRead('k', 'org:k');
    const changed = vi.fn();
    const body = await openStoredPdf(path, slot, { sha256: sha256(bytes), onIntegrityFailure: changed });
    overwrite(path, at, Buffer.from('forged'));

    const { chunks, error } = await readAll(body.stream);
    expect(error).toBeInstanceOf(StoredPdfIntegrityError);
    // The stream failed with the last chunk unsent: fewer bytes than the declared length.
    expect(Buffer.concat(chunks).byteLength).toBe(5 * STORED_PDF_CHUNK_BYTES);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(slot.released).toBe(true);
  });

  it('a file cut short after the check fails the stream', async () => {
    const bytes = randomBytes(3 * STORED_PDF_CHUNK_BYTES);
    const path = fileOf(bytes);
    const slot = await admitDocumentRead('k', 'org:k');
    const body = await openStoredPdf(path, slot, { sha256: sha256(bytes) });
    writeFileSync(path, bytes.subarray(0, STORED_PDF_CHUNK_BYTES));
    const { chunks, error } = await readAll(body.stream);
    expect(error).toBeInstanceOf(StoredPdfIntegrityError);
    expect(Buffer.concat(chunks).byteLength).toBe(STORED_PDF_CHUNK_BYTES);
  });

  it('a file that grows after the check is served only up to the bytes that were checked', async () => {
    const bytes = randomBytes(STORED_PDF_CHUNK_BYTES + 5);
    const path = fileOf(bytes);
    const slot = await admitDocumentRead('k', 'org:k');
    const body = await openStoredPdf(path, slot, { sha256: sha256(bytes) });
    appendFileSync(path, 'appended');
    const { chunks, error } = await readAll(body.stream);
    expect(error).toBeNull();
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  });

  it('cancelling or discarding the body closes it and gives the slot back', async () => {
    const bytes = randomBytes(300_000);
    const cancelled = await admitDocumentRead('k', 'org:k');
    const a = await openStoredPdf(fileOf(bytes), cancelled, { sha256: sha256(bytes) });
    const reader = a.stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(cancelled.released).toBe(true);

    const discarded = await admitDocumentRead('k', 'org:k');
    const b = await openStoredPdf(fileOf(bytes), discarded);
    expect(b.released).toBe(false);
    b.discard();
    b.discard();
    expect(discarded.released).toBe(true);
    expect(b.released).toBe(true);
    expect((await readAll(b.stream)).error).toBeInstanceOf(Error);
  });

  it('a body nobody starts reading gives its slot back after the short first-read wait, not the mid-stream one', async () => {
    const bytes = randomBytes(300_000);
    const slot = await admitDocumentRead('k', 'org:k');
    vi.useFakeTimers();
    // What a dropped response is: a body that is never read and never cancelled.
    const body = await openStoredPdf(fileOf(bytes), slot, { sha256: sha256(bytes) });
    body.arm();
    expect(STORED_PDF_FIRST_READ_MS).toBeLessThanOrEqual(STORED_PDF_STALL_MS / 4);
    vi.advanceTimersByTime(STORED_PDF_FIRST_READ_MS - 1);
    expect(slot.released).toBe(false);
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    expect(slot.released).toBe(true);
    await expect(body.stream.getReader().read()).rejects.toThrow('not read in time');
  });

  it.each([0, 6_000, 20_000])(
    'the wait for the first read starts when the body is handed over, not when it was opened: %d ms of route work first',
    async (routeWorkMs) => {
      const bytes = randomBytes(300_000);
      const slot = await admitDocumentRead('k', 'org:k');
      vi.useFakeTimers();
      const body = await openStoredPdf(fileOf(bytes), slot, { sha256: sha256(bytes) });
      // The route's own work between opening the body and answering (once, an audit record
      // waiting on the chain's lock): 5.2 s of it used to end the download with nothing sent.
      vi.advanceTimersByTime(routeWorkMs);
      expect(slot.released).toBe(false);
      body.arm();
      body.arm();
      vi.advanceTimersByTime(STORED_PDF_FIRST_READ_MS - 1);
      expect(slot.released).toBe(false);
      vi.useRealTimers();
      const { chunks, error } = await readAll(body.stream);
      expect(error).toBeNull();
      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    },
  );

  it('a body never handed over is still ended, by its slot\'s own limit', async () => {
    const bytes = randomBytes(300_000);
    vi.useFakeTimers();
    const slot = await admitDocumentRead('k', 'org:k');
    const body = await openStoredPdf(fileOf(bytes), slot, { sha256: sha256(bytes) });
    expect(body.released).toBe(false);
    vi.advanceTimersByTime(2 * 60_000);
    vi.useRealTimers();
    expect(slot.released).toBe(true);
    // What a repeat download asking the chain meanwhile looks at (serve.ts `confirmThinned`).
    expect(body.released).toBe(true);
    await expect(body.stream.getReader().read()).rejects.toThrow('not read in time');
  });

  it('a consumer that started reading has the longer wait between chunks', async () => {
    const bytes = randomBytes(300_000);
    const slot = await admitDocumentRead('k', 'org:k');
    vi.useFakeTimers();
    const body = await openStoredPdf(fileOf(bytes), slot, { sha256: sha256(bytes) });
    const reader = body.stream.getReader();
    await reader.read();
    vi.advanceTimersByTime(STORED_PDF_STALL_MS - 1);
    expect(slot.released).toBe(false);
    vi.useRealTimers();
    await reader.cancel();
  });

  it('a consumer that stops reading loses the stream and its slot', async () => {
    const bytes = randomBytes(300_000);
    const slot = await admitDocumentRead('k', 'org:k');
    const body = await openStoredPdf(fileOf(bytes), slot, { sha256: sha256(bytes) });
    const reader = body.stream.getReader();
    await reader.read();
    vi.useFakeTimers();
    // The timer armed by the last pull is a real one; a pull under fake timers arms the one advanced here.
    await reader.read();
    vi.advanceTimersByTime(STORED_PDF_STALL_MS);
    vi.useRealTimers();
    expect(slot.released).toBe(true);
    await expect(reader.read()).rejects.toThrow('not read in time');
  });

  it('a body whose slot is released from outside (its time ran out) fails for its consumer', async () => {
    const bytes = randomBytes(300_000);
    const slot = await admitDocumentRead('k', 'org:k');
    const body = await openStoredPdf(fileOf(bytes), slot, { sha256: sha256(bytes) });
    const reader = body.stream.getReader();
    await reader.read();
    slot.release();
    await expect(reader.read()).rejects.toThrow('not read in time');
  });

  it('many large bodies open at once hold a chunk each, not their files', async () => {
    const bytes = randomBytes(48 * 1024 * 1024);
    const path = fileOf(bytes);
    const expected = { sha256: sha256(bytes) };
    globalThis.gc?.();
    const before = process.memoryUsage();
    const bodies = [];
    for (let i = 0; i < 12; i++) {
      bodies.push(await openStoredPdf(path, await admitDocumentRead(`k${i}`, 'org:k'), expected));
    }
    const readers = bodies.map((b) => b.stream.getReader());
    for (const reader of readers) expect((await reader.read()).value!.byteLength).toBe(STORED_PDF_CHUNK_BYTES);
    const after = process.memoryUsage();
    // Read whole, twelve copies are 576 MiB. Streamed, they are twelve chunks and a hash buffer.
    const grown = after.arrayBuffers + after.external - (before.arrayBuffers + before.external);
    expect(grown).toBeLessThan(16 * 1024 * 1024);
    await Promise.all(readers.map((r) => r.cancel()));
  });
});
