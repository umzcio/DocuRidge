import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { encryptedPdf } from './__fixtures__/encrypted-pdf';
import { sharedKidsFormPdf } from './__fixtures__/hostile-form-pdf';
import { opaqueSquareOverText } from './__fixtures__/policy-pdfs';

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-seal-check-test-'));

type Row = Record<string, unknown> & { id: string };

// A stateful stand-in for the document_file table (see canonical-source.test.ts).
const db = vi.hoisted(() => ({ rows: new Map<string, Row>() }));
vi.mock('../prisma', () => ({
  prisma: {
    documentFile: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = db.rows.get(where.id);
        return row ? structuredClone(row) : null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = db.rows.get(where.id as string);
        if (!row || !Object.entries(where).every(([k, v]) => row[k] === v)) return { count: 0 };
        Object.assign(row, structuredClone(data));
        return { count: 1 };
      },
    },
  },
}));
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir }) }));
const mocks = vi.hoisted(() => ({ decryptPdf: vi.fn() }));
vi.mock('./decrypt', async (orig) => ({
  ...(await orig<typeof import('./decrypt')>()),
  decryptPdf: mocks.decryptPdf,
}));
vi.mock('../pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('../pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

const { EnvelopeNotSealableError, assertEnvelopeItemsSealable } = await import('./envelope-seal-check');
const { PdfWorkerError, runPdfJob } = await import('../pdf-worker/runner');
const { QpdfMissingError } = await import('./decrypt');
const { CURRENT_CANONICAL_VERSION } = await import('./canonical-result');
const { CanonicalCopyFaultError, UNFINISHED_CHECK_WAIT_MS, canonicalWriterVersion, ensureCanonicalChecked } = await import('./canonical-source');
const { reserveResidentBytes, residentBytesHeld } = await import('../resident-bytes');
const { olderCopy } = await import('./__fixtures__/stored-copy');
const { colourPdf, exponential, stateCase } = await import('./__fixtures__/colour-pdf');

const realRun = vi.mocked(runPdfJob).getMockImplementation()!;
const ORG = 'orgs';

async function pagesPdf(count: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < count; i++) doc.addPage([612, 792]).drawText(`page ${i + 1}`, { x: 50, y: 700 });
  return doc.save();
}

/** A legacy row: the original on disk, no canonical columns yet. */
function legacyRow(id: string, bytes: Uint8Array): Row {
  const hash = createHash('sha256').update(bytes).digest('hex');
  mkdirSync(join(uploadsDir, ORG), { recursive: true });
  writeFileSync(join(uploadsDir, ORG, `${hash}.pdf`), bytes);
  const row: Row = {
    id, orgId: ORG, storagePath: `${ORG}/${hash}.pdf`, sha256: hash,
    canonicalStoragePath: null, canonicalSha256: null, canonicalVersion: null,
    canonicalPageCount: null, canonicalSealCost: null, canonicalRefusal: null,
  };
  db.rows.set(id, row);
  return row;
}

const item = (title: string, documentFileId: string) => ({ title, documentFileId });
const jobKinds = () => vi.mocked(runPdfJob).mock.calls.map(([kind]) => kind);
const SEND_FIRST = 'Replace it before sending.';

beforeEach(() => {
  vi.unstubAllEnvs();
  db.rows.clear();
  rmSync(join(uploadsDir, ORG), { recursive: true, force: true });
  vi.mocked(runPdfJob).mockReset();
  vi.mocked(runPdfJob).mockImplementation(realRun);
  mocks.decryptPdf.mockReset();
});

afterAll(() => {
  rmSync(uploadsDir, { recursive: true, force: true });
});

describe('assertEnvelopeItemsSealable', () => {
  it('reads the stored cost without a worker job', async () => {
    legacyRow('a', await pagesPdf(2));
    legacyRow('b', await pagesPdf(3));
    await assertEnvelopeItemsSealable([item('A', 'a'), item('B', 'b')]); // canonicalizes both
    vi.mocked(runPdfJob).mockClear();

    const costs = (await assertEnvelopeItemsSealable([item('A', 'a'), item('B', 'b')])).map((doc) => doc.sealCost);

    expect(costs.map((c) => c.pages)).toEqual([2, 3]);
    expect(vi.mocked(runPdfJob)).toHaveBeenCalledTimes(0);
  });

  it('canonicalizes a legacy item at send', async () => {
    legacyRow('a', await pagesPdf(1));

    const costs = (await assertEnvelopeItemsSealable([item('A', 'a')])).map((doc) => doc.sealCost);

    expect(costs.map((c) => c.pages)).toEqual([1]);
    expect(jobKinds()).toEqual(['canonicalize']);
    expect(db.rows.get('a')!.canonicalSha256).toEqual(expect.any(String));
  });

  describe('a document whose stored copy an earlier canonicalizer wrote', () => {
    /** A row whose copy is `copy`, recorded as written by `version`: a template's row after an upgrade. */
    async function olderRow(id: string, copy: Uint8Array, version: number | null): Promise<Row> {
      const row = legacyRow(id, await pagesPdf(1));
      const sha256 = createHash('sha256').update(copy).digest('hex');
      mkdirSync(join(uploadsDir, ORG, 'canonical'), { recursive: true });
      writeFileSync(join(uploadsDir, ORG, 'canonical', `${sha256}.pdf`), copy);
      Object.assign(row, {
        canonicalStoragePath: `${ORG}/canonical/${sha256}.pdf`, canonicalSha256: sha256, canonicalVersion: version,
        canonicalPageCount: 1, canonicalSealCost: { pages: 1, objects: 10, bytes: 100 },
      });
      return row;
    }
    // Ghostscript's output for PostScript that calls `settransfer`: version
    // 5 kept the /TR, the version 6 seal refuses a copy that holds one.
    const withTransfer = () => colourPdf(stateCase(() => ({ GS0: { TR: exponential([0.1], [0.9]) } }), '/GS0 gs 0 g 100 100 200 200 re f'));

    it('is run through the copy checks at send, once, and recorded as checked', async () => {
      const row = await olderRow('a', await olderCopy(await pagesPdf(1)), CURRENT_CANONICAL_VERSION - 1);

      await assertEnvelopeItemsSealable([item('A', 'a')]);

      expect(jobKinds()).toEqual(['checkCopy']);
      expect(row.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
      // The copy itself is what it was: signers of envelopes already sent saw these bytes.
      expect(row.canonicalSha256).toBe(createHash('sha256').update(await olderCopy(await pagesPdf(1))).digest('hex'));
      // And the row still says which version wrote it, beside the seal cost it had.
      expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: CURRENT_CANONICAL_VERSION - 1 });
      expect(canonicalWriterVersion(row as never)).toBe(CURRENT_CANONICAL_VERSION - 1);
      vi.mocked(runPdfJob).mockClear();
      await assertEnvelopeItemsSealable([item('A', 'a')]);
      expect(jobKinds()).toEqual([]);
    });

    it('is refused at send, before anyone signs, when the seal would refuse it', async () => {
      const row = await olderRow('tr', await olderCopy(await withTransfer()), 5);

      const err = await assertEnvelopeItemsSealable([item('Terms.pdf', 'tr')]).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EnvelopeNotSealableError);
      expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
      expect((err as Error).message).toBe(
        'This envelope can\'t be sent: "Terms.pdf" was prepared by an earlier version of DocuRidge, and its stored copy holds content that the signing page and other PDF viewers would draw differently. Upload the document again and use the new upload.',
      );
      // Nothing is stored: the row serves the envelopes that already hold it as it did.
      expect(row.canonicalVersion).toBe(5);
      expect(row.canonicalRefusal).toBeNull();
    });

    it('is checked when its row records no version at all', async () => {
      await olderRow('tr', await olderCopy(await withTransfer()), null);
      await expect(assertEnvelopeItemsSealable([item('Terms.pdf', 'tr')])).rejects.toThrow(/prepared by an earlier version/);
    });

    it('is not recorded as checked by a worker built with another version of the checks', async () => {
      const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
      vi.mocked(runPdfJob).mockResolvedValue({ ok: true, version: CURRENT_CANONICAL_VERSION - 1 } as never);

      const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);

      expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(true);
      expect(row.canonicalVersion).toBe(5);
    });

    it.each([{ ok: 'yes' }, { ok: false, fault: 'made up' }, null, 'ok'])('takes no verdict but a well-formed one from the worker (%j)', async (output) => {
      const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
      vi.mocked(runPdfJob).mockResolvedValue((output && typeof output === 'object' ? { ...output, version: CURRENT_CANONICAL_VERSION } : output) as never);

      await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toBeInstanceOf(EnvelopeNotSealableError);
      expect(row.canonicalVersion).toBe(5);
    });

    it('leaves the row alone when the check could not finish', async () => {
      const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
      vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));

      await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
      expect(row.canonicalVersion).toBe(5);
    });

    // A verdict is the copy's, for as long as the row names those bytes and
    // the checks are this version's: asked again, it costs no worker job.
    describe('once the current checks have refused it', () => {
      const REFUSED = /prepared by an earlier version/;

      it('is refused again without another job, and its copy and hash stay as they were', async () => {
        const copy = await olderCopy(await withTransfer());
        const row = await olderRow('tr', copy, 5);
        const sha256 = row.canonicalSha256;
        const first = await assertEnvelopeItemsSealable([item('Terms.pdf', 'tr')]).catch((e: unknown) => e);
        expect(jobKinds()).toEqual(['checkCopy']);

        vi.mocked(runPdfJob).mockClear();
        for (let i = 0; i < 3; i++) {
          const again = await assertEnvelopeItemsSealable([item('Terms.pdf', 'tr')]).catch((e: unknown) => e);
          expect(again).toBeInstanceOf(EnvelopeNotSealableError);
          expect((again as Error).message).toBe((first as Error).message);
          expect((again as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
        }
        expect(jobKinds()).toEqual([]);

        // The verdict is in the row (it outlives the process), beside the seal cost; nothing else moved.
        expect(row).toMatchObject({
          canonicalSha256: sha256, canonicalVersion: 5, canonicalRefusal: null, canonicalPageCount: 1,
          canonicalStoragePath: `${ORG}/canonical/${sha256}.pdf`,
          canonicalSealCost: {
            pages: 1, objects: 10, bytes: 100,
            copyCheck: { version: CURRENT_CANONICAL_VERSION, sha256, fault: 'draws_differently' },
          },
        });
        expect(readFileSync(join(uploadsDir, ORG, 'canonical', `${sha256}.pdf`)).equals(Buffer.from(copy))).toBe(true);
        expect(canonicalWriterVersion(row as never)).toBe(5);
      });

      it('keeps the version that wrote the copy on record beside the verdict', async () => {
        const row = await olderRow('tr', await olderCopy(await withTransfer()), 5);
        row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, writtenBy: 4 };
        await expect(assertEnvelopeItemsSealable([item('T', 'tr')])).rejects.toThrow(REFUSED);
        expect(canonicalWriterVersion(row as never)).toBe(4);
      });

      it('is checked again when the verdict is of other bytes or of another version of the checks', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        for (const copyCheck of [
          { version: CURRENT_CANONICAL_VERSION, sha256: '0'.repeat(64), fault: 'draws_differently' },
          { version: CURRENT_CANONICAL_VERSION - 1, sha256: row.canonicalSha256, fault: 'draws_differently' },
          { version: CURRENT_CANONICAL_VERSION, sha256: row.canonicalSha256, fault: 'made up' },
          'draws_differently',
        ]) {
          Object.assign(row, { canonicalVersion: 5, canonicalSealCost: { pages: 1, objects: 10, bytes: 100, copyCheck } });
          vi.mocked(runPdfJob).mockClear();
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
          expect(jobKinds()).toEqual(['checkCopy']);
          // A pass leaves no verdict of a fault behind.
          expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: 5 });
        }
      });

      it('is checked again when asked to (the backfill\'s --recheck), and a dry run records no verdict', async () => {
        const row = await olderRow('tr', await olderCopy(await withTransfer()), 5);
        await expect(ensureCanonicalChecked('tr', { record: false })).rejects.toBeInstanceOf(CanonicalCopyFaultError);
        expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100 });
        await expect(ensureCanonicalChecked('tr')).rejects.toBeInstanceOf(CanonicalCopyFaultError);
        vi.mocked(runPdfJob).mockClear();
        await expect(ensureCanonicalChecked('tr', { record: false })).rejects.toBeInstanceOf(CanonicalCopyFaultError);
        expect(jobKinds()).toEqual([]);
        await expect(ensureCanonicalChecked('tr', { retry: true })).rejects.toBeInstanceOf(CanonicalCopyFaultError);
        expect(jobKinds()).toEqual(['checkCopy']);
      });
    });

    describe('when the check could not give a verdict', () => {
      it.each(['busy', 'unavailable'] as const)('a %s worker stores nothing, and the next send runs the check', async (reason) => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError(reason));
        const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
        expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(true);
        expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100 });

        vi.mocked(runPdfJob).mockReset();
        vi.mocked(runPdfJob).mockImplementation(realRun);
        await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
        expect(jobKinds()).toEqual(['checkCopy']);
        expect(row.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
      });

      it.each([
        ['timeout', () => new PdfWorkerError('timeout')],
        ['out_of_memory', () => new PdfWorkerError('out_of_memory')],
        ['crashed', () => new PdfWorkerError('crashed')],
        ['crashed', () => new Error('child text at /app/pdf-worker.cjs')],
      ] as const)('a job that ended in %s twice is not run again until a wait has passed, and the wait doubles', async (reason, failure) => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const sha256 = row.canonicalSha256;
        const now = vi.spyOn(Date, 'now');
        try {
          const t0 = 1_800_000_000_000;
          now.mockReturnValue(t0);
          vi.mocked(runPdfJob).mockImplementation(async () => { throw failure(); });
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
          expect(jobKinds()).toEqual(['checkCopy']);
          expect(row.canonicalSealCost).toEqual({
            pages: 1, objects: 10, bytes: 100,
            copyCheck: { version: CURRENT_CANONICAL_VERSION, sha256, unfinished: reason, attempts: 1, at: t0 },
          });
          expect(row).toMatchObject({ canonicalVersion: 5, canonicalSha256: sha256, canonicalRefusal: null });

          // One job cut short may be the host's doing: the retry runs at once.
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
          expect(jobKinds()).toEqual(['checkCopy', 'checkCopy']);
          expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ unfinished: reason, attempts: 2, at: t0 });
          vi.mocked(runPdfJob).mockClear();

          // A second in a row starts the wait. Within it: the same answer, and no job.
          now.mockReturnValue(t0 + UNFINISHED_CHECK_WAIT_MS - 1);
          const waiting = await ensureCanonicalChecked('a').catch((e: unknown) => e);
          expect(waiting).toBeInstanceOf(PdfWorkerError);
          expect((waiting as InstanceType<typeof PdfWorkerError>).reason).toBe(reason);
          for (let i = 0; i < 3; i++) await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
          expect(jobKinds()).toEqual([]);

          // After it: one more job, and twice the wait.
          now.mockReturnValue(t0 + UNFINISHED_CHECK_WAIT_MS);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
          expect(jobKinds()).toEqual(['checkCopy']);
          expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ attempts: 3, at: t0 + UNFINISHED_CHECK_WAIT_MS });
          now.mockReturnValue(t0 + 3 * UNFINISHED_CHECK_WAIT_MS - 1);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
          expect(jobKinds()).toEqual(['checkCopy']);

          // A host that was only loaded: the check that finishes later is recorded as any pass is.
          now.mockReturnValue(t0 + 3 * UNFINISHED_CHECK_WAIT_MS);
          vi.mocked(runPdfJob).mockImplementation(realRun);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
          expect(row.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
          expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: 5 });
        } finally {
          now.mockRestore();
        }
      });

      it('the wait never passes a day, and an operator\'s recheck does not wait', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const day = 24 * 60 * 60 * 1000;
        const unfinished = { version: CURRENT_CANONICAL_VERSION, sha256: row.canonicalSha256, unfinished: 'timeout', attempts: 1000 };
        row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: { ...unfinished, at: Date.now() - day + 60_000 } };
        await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(PdfWorkerError);
        expect(jobKinds()).toEqual([]);
        await expect(ensureCanonicalChecked('a', { retry: true, record: false })).resolves.toMatchObject({ rechecked: true });
        expect(jobKinds()).toEqual(['checkCopy']);
        row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: { ...unfinished, at: Date.now() - day } };
        await expect(ensureCanonicalChecked('a')).resolves.toMatchObject({ rechecked: true });
      });
    });

    describe('while a check of it is running', () => {
      /** A `checkCopy` job that waits to be told its answer; `seen` is what the parent held at each start. */
      function heldJob() {
        let answer!: (output: unknown) => void;
        const seen: number[] = [];
        const before = residentBytesHeld();
        vi.mocked(runPdfJob).mockImplementation((async () => {
          seen.push(residentBytesHeld() - before);
          return new Promise((resolve) => { answer = resolve; });
        }) as never);
        return { seen, before, answer: (output: unknown) => answer(output) };
      }
      const started = async () => { await vi.waitFor(() => expect(vi.mocked(runPdfJob)).toHaveBeenCalled()); };

      it('requests for the same copy share the one job and its verdict', async () => {
        const copy = await olderCopy(await withTransfer());
        const row = await olderRow('tr', copy, 5);
        // Another row of the same organisation that names the same stored copy.
        db.rows.set('tr2', { ...structuredClone(row), id: 'tr2' });
        const job = heldJob();

        const requests = ['tr', 'tr', 'tr2', 'tr', 'tr2'].map((id) => assertEnvelopeItemsSealable([item('Terms.pdf', id)]).catch((e: unknown) => e));
        await started();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(jobKinds()).toEqual(['checkCopy']);
        // One copy's bytes are held, not one per request, and not two of it.
        expect(job.seen).toEqual([copy.byteLength]);
        expect(residentBytesHeld() - job.before).toBe(copy.byteLength);

        job.answer({ ok: false, fault: 'draws_differently', version: CURRENT_CANONICAL_VERSION });
        for (const err of await Promise.all(requests)) {
          expect(err).toBeInstanceOf(EnvelopeNotSealableError);
          expect((err as Error).message).toMatch(/prepared by an earlier version/);
        }
        expect(jobKinds()).toEqual(['checkCopy']);
        expect(residentBytesHeld()).toBe(job.before);
        for (const id of ['tr', 'tr2']) {
          expect((db.rows.get(id)!.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ fault: 'draws_differently' });
        }
      });

      it('a shared pass is recorded on every row that asked', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        db.rows.set('a2', { ...structuredClone(row), id: 'a2' });
        const job = heldJob();
        const requests = ['a', 'a2', 'a'].map((id) => assertEnvelopeItemsSealable([item('A', id)]));
        await started();
        job.answer({ ok: true, version: CURRENT_CANONICAL_VERSION });
        await Promise.all(requests);
        expect(jobKinds()).toEqual(['checkCopy']);
        expect(db.rows.get('a')!.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
        expect(db.rows.get('a2')!.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
      });

      it('a copy with no room in the process-wide byte budget is refused as busy, unread and with no job', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        vi.stubEnv('PDF_RESIDENT_BYTES', String(residentBytesHeld() + 1000));
        vi.stubEnv('PDF_WORKER_QUEUE_MS', '30');
        const other = await reserveResidentBytes(1000, 10);
        try {
          const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
          expect(err).toBeInstanceOf(EnvelopeNotSealableError);
          expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(true);
          expect(jobKinds()).toEqual([]);
          expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100 });
        } finally {
          other.release();
        }
        await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
        expect(residentBytesHeld()).toBe(0);
      });

      it('gives its bytes back when the job fails', async () => {
        await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const before = residentBytesHeld();
        vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('busy'));
        await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toBeInstanceOf(EnvelopeNotSealableError);
        expect(residentBytesHeld()).toBe(before);
      });
    });
  });

  it('a refused item names the document and the reason', async () => {
    const { doc } = await opaqueSquareOverText();
    legacyRow('a', await pagesPdf(1));
    legacyRow('marked', await doc.save());

    const err = await assertEnvelopeItemsSealable([item('A', 'a'), item('Marked.pdf', 'marked')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
    expect((err as Error).message).toBe(
      '"Marked.pdf" can\'t be sent: This PDF has comments, markup or stamps that would not appear in the signed copy. Flatten them (for example, print to PDF) and upload again.',
    );
  });

  it('a stored refusal is refused again without a job', async () => {
    legacyRow('a', await pagesPdf(1));
    db.rows.get('a')!.canonicalRefusal = 'hidden_layers';

    await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/^"A" can't be sent: This PDF has hidden layers/);
    expect(vi.mocked(runPdfJob)).toHaveBeenCalledTimes(0);
  });

  it('refuses a document over a per-document cap, naming it', async () => {
    vi.stubEnv('PDF_MAX_PAGES', '2');
    legacyRow('a', await pagesPdf(1));
    legacyRow('big', await pagesPdf(3));

    const err = await assertEnvelopeItemsSealable([item('A', 'a'), item('Big.pdf', 'big')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toMatch(/^"Big\.pdf" can't be sent: This PDF is too large or complex/);
  });

  it('refuses a form that sealing could not flatten within its caps', async () => {
    legacyRow('form', await sharedKidsFormPdf(24));

    await expect(assertEnvelopeItemsSealable([item('Form', 'form')])).rejects.toThrow(/^"Form" can't be sent: /);
  });

  it('refuses a document that cannot be read, without leaking its storage path', async () => {
    const row = legacyRow('gone', await pagesPdf(1));
    rmSync(join(uploadsDir, row.storagePath as string));

    const err = await assertEnvelopeItemsSealable([item('Gone', 'gone')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toBe(`"Gone" could not be read, so it could not be sealed. ${SEND_FIRST}`);
    expect((err as Error).message).not.toMatch(/orgs\//);
  });

  it('refuses an item whose row does not exist', async () => {
    await expect(assertEnvelopeItemsSealable([item('Nope', 'nope')])).rejects.toThrow(/"Nope" could not be read/);
  });

  it('refuses more documents than the envelope item cap, before any lookup', async () => {
    vi.stubEnv('PDF_MAX_ENVELOPE_ITEMS', '2');

    await expect(assertEnvelopeItemsSealable([item('A', 'a'), item('B', 'a'), item('C', 'a')]))
      .rejects.toThrow(/more than 2 documents/);
    expect(vi.mocked(runPdfJob)).toHaveBeenCalledTimes(0);
  });

  it('refuses documents that each fit but together exceed the envelope totals', async () => {
    vi.stubEnv('PDF_MAX_ENVELOPE_PAGES', '4');
    legacyRow('a', await pagesPdf(3));
    legacyRow('b', await pagesPdf(2));

    const err = await assertEnvelopeItemsSealable([item('A', 'a'), item('B', 'b')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toMatch(/more than 4 pages in total/);
  });

  it('counts the cost of a document about to be added', async () => {
    vi.stubEnv('PDF_MAX_ENVELOPE_PAGES', '4');
    legacyRow('a', await pagesPdf(3));

    await expect(assertEnvelopeItemsSealable([item('A', 'a')], [{ pages: 2, objects: 1, bytes: 1 }]))
      .rejects.toThrow(/more than 4 pages in total/);
  });
});

describe('worker and decrypt failures', () => {
  const failWith = (reason: 'busy' | 'unavailable' | 'crashed' | 'timeout') =>
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError(reason, reason));

  it.each(['busy', 'unavailable'] as const)('%s is retryable and not stored', async (reason) => {
    legacyRow('a', await pagesPdf(1));
    failWith(reason);

    const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(true);
    expect((err as Error).message).toBe('DocuRidge is busy processing other documents. Try sending again in a minute.');
    expect(db.rows.get('a')!.canonicalSha256).toBeNull();
    expect(db.rows.get('a')!.canonicalRefusal).toBeNull();

    vi.mocked(runPdfJob).mockImplementation(realRun);
    await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
  });

  it('busy is retryable and every other refusal is not', async () => {
    legacyRow('a', await pagesPdf(1));
    failWith('busy');
    const busy = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
    expect((busy as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(true);

    failWith('crashed');
    const crashed = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
    expect((crashed as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
  });

  it.each(['timeout', 'out_of_memory'] as const)('a worker %s is unreadable now, not stored as a refusal', async (reason) => {
    legacyRow('a', await pagesPdf(1));
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError(reason, reason));

    const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
    expect((err as Error).message).toBe(`"A" could not be read, so it could not be sealed. ${SEND_FIRST}`);
    expect(db.rows.get('a')!.canonicalRefusal).toBeNull();
    expect(db.rows.get('a')!.canonicalSha256).toBeNull();

    // Nothing was stored, so the next send canonicalizes it.
    vi.mocked(runPdfJob).mockImplementation(realRun);
    await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
  });

  it('a canonical copy that cannot be written never shows the file-system text', async () => {
    legacyRow('a', await pagesPdf(1));
    const storage = await import('../storage');
    const write = vi.spyOn(storage, 'writeCanonicalPdf').mockRejectedValue(
      Object.assign(new Error(`EACCES: permission denied, open '${uploadsDir}/orgs/canonical/x.pdf'`), { code: 'EACCES' }),
    );
    try {
      const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EnvelopeNotSealableError);
      expect((err as Error).message).toBe(`"A" could not be read, so it could not be sealed. ${SEND_FIRST}`);
      expect((err as Error).message).not.toMatch(/EACCES|permission|canonical\/|orgs/);
      expect(db.rows.get('a')!.canonicalSha256).toBeNull();
      expect(db.rows.get('a')!.canonicalRefusal).toBeNull();
    } finally {
      write.mockRestore();
    }
  });

  it('any other failure is logged by name and answered with the fixed text', async () => {
    legacyRow('a', await pagesPdf(1));
    const prismaModule = await import('../prisma');
    const find = vi.spyOn(prismaModule.prisma.documentFile, 'findUnique').mockRejectedValue(
      new Error('Invalid `prisma.documentFile.findUnique()` invocation: connection to /var/run/postgresql failed'),
    );
    try {
      const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EnvelopeNotSealableError);
      expect((err as Error).message).toBe(`"A" could not be read, so it could not be sealed. ${SEND_FIRST}`);
      expect((err as Error).message).not.toMatch(/prisma|postgres/i);
    } finally {
      find.mockRestore();
    }
  });

  it('a crashed worker is unreadable, non-retryable and not stored', async () => {
    legacyRow('a', await pagesPdf(1));
    failWith('crashed');

    const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
    expect((err as Error).message).toBe(`"A" could not be read, so it could not be sealed. ${SEND_FIRST}`);
    expect(db.rows.get('a')!.canonicalRefusal).toBeNull();
  });

  it('a job failure never shows the child\'s text', async () => {
    legacyRow('a', await pagesPdf(1));
    vi.mocked(runPdfJob).mockRejectedValue(new Error('child text at /app/pdf-worker.cjs'));

    const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toBe(`"A" could not be read, so it could not be sealed. ${SEND_FIRST}`);
    expect(db.rows.get('a')!.canonicalRefusal).toBeNull();
  });

  it('a missing qpdf is unreadable and not stored', async () => {
    legacyRow('a', await encryptedPdf('aes'));
    mocks.decryptPdf.mockRejectedValue(new QpdfMissingError());

    const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
    expect((err as Error).message).toBe(`"A" could not be read, so it could not be sealed. ${SEND_FIRST}`);
    expect(db.rows.get('a')!.canonicalRefusal).toBeNull();
  });
});
