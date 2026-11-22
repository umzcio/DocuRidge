import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { encryptedPdf } from './__fixtures__/encrypted-pdf';
import { font, textPdf, xfaPdf } from '../flatten/__fixtures__/flatten-pdfs';

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-seal-check-test-'));

type Row = Record<string, unknown> & { id: string };

// A stateful stand-in for the document_file table (see canonical-source.test.ts).
// `beforeWrite` runs once, just before the next conditional write is
// decided: what another request committed after this one read the row.
const db = vi.hoisted(() => ({ rows: new Map<string, Row>(), beforeWrite: null as null | (() => void) }));
vi.mock('../prisma', async () => {
  const { isDeepStrictEqual } = await import('node:util');
  // A Json column is compared as `{ equals: value }`, by value, as jsonb is.
  const holds = (have: unknown, want: unknown) =>
    typeof want === 'object' && want !== null && 'equals' in want ? isDeepStrictEqual(have, (want as { equals: unknown }).equals) : have === want;
  return {
    prisma: {
      documentFile: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          const row = db.rows.get(where.id);
          return row ? structuredClone(row) : null;
        },
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const hook = db.beforeWrite;
          db.beforeWrite = null;
          hook?.();
          const row = db.rows.get(where.id as string);
          if (!row || !Object.entries(where).every(([k, v]) => holds(row[k], v))) return { count: 0 };
          Object.assign(row, structuredClone(data));
          return { count: 1 };
        },
      },
    },
  };
});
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
const { COPY_CHECKS_REVISION, COPY_CHECKS_VERSION } = await import('./canonical-result');
const { CanonicalCopyFaultError, UNFINISHED_CHECK_WAIT_MS, canonicalWriterVersion, ensureCanonicalChecked } = await import('./canonical-source');
const { CanonicalCheckDeferredError } = await import('./seal-errors');
const { serializeError } = await import('../pdf-worker/protocol');
const { PdfComplexityError } = await import('./seal-limits');
const { PdfDecodeLimitError } = await import('./decode-limits');
const { SealedContentStructureError } = await import('./page-tree');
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
  db.beforeWrite = null;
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
      const row = await olderRow('a', await olderCopy(await pagesPdf(1)), COPY_CHECKS_VERSION - 1);

      await assertEnvelopeItemsSealable([item('A', 'a')]);

      expect(jobKinds()).toEqual(['checkCopy']);
      expect(row.canonicalVersion).toBe(COPY_CHECKS_VERSION);
      // The copy itself is what it was: signers of envelopes already sent saw these bytes.
      expect(row.canonicalSha256).toBe(createHash('sha256').update(await olderCopy(await pagesPdf(1))).digest('hex'));
      // And the row still says which version wrote it, beside the seal cost it had.
      expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: COPY_CHECKS_VERSION - 1, checksRevision: COPY_CHECKS_REVISION });
      expect(canonicalWriterVersion(row as never)).toBe(COPY_CHECKS_VERSION - 1);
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

    // Rows kept recording version 6 while its checks were tightened: the
    // revision of the checks a copy passed is what says it is checked.
    describe('recorded as version 6 by a build of earlier checks (no current COPY_CHECKS_REVISION)', () => {
      const stamp = (row: Row, revision?: number) => {
        row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, ...(revision === undefined ? {} : { checksRevision: revision }) };
      };

      it.each([['no revision', undefined], ['an earlier revision', COPY_CHECKS_REVISION - 1]] as const)(
        'is run through the copy checks at send (%s), and refused when they refuse it',
        async (_name, revision) => {
          const row = await olderRow('tr', await olderCopy(await withTransfer()), COPY_CHECKS_VERSION);
          stamp(row, revision);

          const err = await assertEnvelopeItemsSealable([item('Terms.pdf', 'tr')]).catch((e: unknown) => e);

          expect(jobKinds()).toEqual(['checkCopy']);
          expect(err).toBeInstanceOf(EnvelopeNotSealableError);
          expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
          expect(row.canonicalVersion).toBe(COPY_CHECKS_VERSION);
        },
      );

      it('is recorded at the current revision when it passes, and not checked again', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), COPY_CHECKS_VERSION);
        stamp(row);

        await assertEnvelopeItemsSealable([item('A', 'a')]);

        expect(jobKinds()).toEqual(['checkCopy']);
        expect(row.canonicalSealCost).toEqual({
          pages: 1, objects: 10, bytes: 100, writtenBy: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION,
        });
        vi.mocked(runPdfJob).mockClear();
        await assertEnvelopeItemsSealable([item('A', 'a')]);
        expect(jobKinds()).toEqual([]);
      });

      it('needs no job when it records the current revision', async () => {
        const row = await olderRow('tr', await olderCopy(await withTransfer()), COPY_CHECKS_VERSION);
        stamp(row, COPY_CHECKS_REVISION);
        await assertEnvelopeItemsSealable([item('Terms.pdf', 'tr')]);
        expect(jobKinds()).toEqual([]);
      });

      it('is not recorded as checked by a worker built with another revision of the checks', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), COPY_CHECKS_VERSION);
        stamp(row);
        for (const checksRevision of [COPY_CHECKS_REVISION - 1, COPY_CHECKS_REVISION + 1, undefined]) {
          vi.mocked(runPdfJob).mockResolvedValue({ ok: true, version: COPY_CHECKS_VERSION, checksRevision } as never);
          const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
          expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(true);
          expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100 });
        }
      });

      it('answers from a verdict noted by an earlier revision of the checks only after checking again', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), COPY_CHECKS_VERSION);
        row.canonicalSealCost = {
          pages: 1, objects: 10, bytes: 100,
          copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION - 1, sha256: row.canonicalSha256, fault: 'draws_differently' },
        };
        await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
        expect(jobKinds()).toEqual(['checkCopy']);
      });
    });

    it('is checked when its row records no version at all', async () => {
      await olderRow('tr', await olderCopy(await withTransfer()), null);
      await expect(assertEnvelopeItemsSealable([item('Terms.pdf', 'tr')])).rejects.toThrow(/prepared by an earlier version/);
    });

    it('is not recorded as checked by a worker built with another version of the checks', async () => {
      const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
      vi.mocked(runPdfJob).mockResolvedValue({ ok: true, version: COPY_CHECKS_VERSION - 1 } as never);

      const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);

      expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(true);
      expect(row.canonicalVersion).toBe(5);
    });

    it.each([{ ok: 'yes' }, { ok: false, fault: 'made up' }, null, 'ok'])('takes no verdict but a well-formed one from the worker (%j)', async (output) => {
      const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
      vi.mocked(runPdfJob).mockResolvedValue((output && typeof output === 'object' ? { ...output, version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION } : output) as never);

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
            copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256, fault: 'draws_differently' },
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
          { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: '0'.repeat(64), fault: 'draws_differently' },
          { version: COPY_CHECKS_VERSION - 1, sha256: row.canonicalSha256, fault: 'draws_differently' },
          { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, fault: 'made up' },
          'draws_differently',
        ]) {
          Object.assign(row, { canonicalVersion: 5, canonicalSealCost: { pages: 1, objects: 10, bytes: 100, copyCheck } });
          vi.mocked(runPdfJob).mockClear();
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
          expect(jobKinds()).toEqual(['checkCopy']);
          // A pass leaves no verdict of a fault behind.
          expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: 5, checksRevision: COPY_CHECKS_REVISION });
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
        expect(row.canonicalVersion).toBe(COPY_CHECKS_VERSION);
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
            copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256, unfinished: reason, attempts: 1, at: t0 },
          });
          expect(row).toMatchObject({ canonicalVersion: 5, canonicalSha256: sha256, canonicalRefusal: null });

          // One job cut short may be the host's doing: the retry runs at once.
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
          expect(jobKinds()).toEqual(['checkCopy', 'checkCopy']);
          expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ unfinished: reason, attempts: 2, at: t0 });
          vi.mocked(runPdfJob).mockClear();

          // A second in a row starts the wait. Within it no job runs, and the
          // answer says so: the check is waiting, and roughly until when.
          now.mockReturnValue(t0 + 60_000);
          const waiting = await ensureCanonicalChecked('a').catch((e: unknown) => e);
          expect(waiting).toBeInstanceOf(CanonicalCheckDeferredError);
          // Still a worker failure of the same kind, for whatever treats one as retryable.
          expect(waiting).toBeInstanceOf(PdfWorkerError);
          expect(waiting).toMatchObject({ reason, retryAt: t0 + UNFINISHED_CHECK_WAIT_MS });
          for (let i = 0; i < 3; i++) {
            const err = await assertEnvelopeItemsSealable([item('A', 'a')]).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(EnvelopeNotSealableError);
            expect((err as Error).message).toBe(
              'This envelope can\'t be sent yet: "A" was prepared by an earlier version of DocuRidge, and the check of its stored copy could not be completed. It can be checked again in about 4 minutes. Try sending again then, or upload the document again and use the new upload.',
            );
            expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
          }
          expect(jobKinds()).toEqual([]);

          // After it: one more job, and twice the wait.
          now.mockReturnValue(t0 + UNFINISHED_CHECK_WAIT_MS);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);
          expect(jobKinds()).toEqual(['checkCopy']);
          expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ attempts: 3, at: t0 + UNFINISHED_CHECK_WAIT_MS });
          now.mockReturnValue(t0 + 3 * UNFINISHED_CHECK_WAIT_MS - 1);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/checked again in about 1 minute\./);
          expect(jobKinds()).toEqual(['checkCopy']);

          // A host that was only loaded: the check that finishes later is recorded as any pass is.
          now.mockReturnValue(t0 + 3 * UNFINISHED_CHECK_WAIT_MS);
          vi.mocked(runPdfJob).mockImplementation(realRun);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).resolves.toHaveLength(1);
          expect(row.canonicalVersion).toBe(COPY_CHECKS_VERSION);
          expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: 5, checksRevision: COPY_CHECKS_REVISION });
        } finally {
          now.mockRestore();
        }
      });

      it('the wait never passes a day, and an operator\'s recheck does not wait', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const day = 24 * 60 * 60 * 1000;
        const unfinished = { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, unfinished: 'timeout', attempts: 1000 };
        row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: { ...unfinished, at: Date.now() - day + 60_000 } };
        await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(PdfWorkerError);
        expect(jobKinds()).toEqual([]);
        await expect(ensureCanonicalChecked('a', { retry: true, record: false })).resolves.toMatchObject({ rechecked: true });
        expect(jobKinds()).toEqual(['checkCopy']);
        row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: { ...unfinished, at: Date.now() - day } };
        await expect(ensureCanonicalChecked('a')).resolves.toMatchObject({ rechecked: true });
      });
    });

    // A limit the copy is over, or a structure the checks cannot read, is
    // as much the copy's as a fault is: the job threw it, and would again.
    describe('once the check has thrown what the copy is over', () => {
      it.each<[string, () => Error, Record<string, unknown>]>([
        ['a complexity limit', () => new PdfComplexityError('pages', 'PDF has 3000 pages, over the limit of 2000'), { code: 'pdf_too_complex', limit: 'pages', message: 'PDF has 3000 pages, over the limit of 2000' }],
        ['a decode limit', () => new PdfDecodeLimitError('total', 1000), { code: 'pdf_decode_limit', limit: 'total', limitBytes: 1000 }],
        ['a structure the seal cannot read', () => new SealedContentStructureError('page tree'), { code: 'sealed_content_page_tree', message: 'page tree' }],
      ])('%s is thrown again as itself, with no job, until an operator asks', async (_name, thrown, fields) => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const sha256 = row.canonicalSha256;
        // As the job answers one: the error, with the version of the checks that threw it.
        vi.mocked(runPdfJob).mockImplementation(async () => ({ ok: false, error: serializeError(thrown()), version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION }) as never);
        const first = await ensureCanonicalChecked('a').catch((e: unknown) => e);
        expect(first).toBeInstanceOf(thrown().constructor);
        expect(jobKinds()).toEqual(['checkCopy']);
        expect(row).toMatchObject({ canonicalVersion: 5, canonicalSha256: sha256, canonicalRefusal: null });

        for (let i = 0; i < 3; i++) {
          const again = await ensureCanonicalChecked('a').catch((e: unknown) => e);
          expect(again).toBeInstanceOf(thrown().constructor);
          expect(again).toMatchObject(fields);
          expect((again as Error).message).toBe((first as Error).message);
        }
        // Not once more, however often it is asked: no wait to sit out, and none to run down.
        expect(jobKinds()).toEqual(['checkCopy']);

        // A limit can be raised: the backfill's --recheck runs the job, and a pass clears the note.
        vi.mocked(runPdfJob).mockImplementation(realRun);
        await expect(ensureCanonicalChecked('a', { retry: true })).resolves.toMatchObject({ rechecked: true });
        expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: 5, checksRevision: COPY_CHECKS_REVISION });
      });

      it('the real job answers a limit with its version, and a send names the limit as a seal does', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(2)), 5);
        vi.stubEnv('PDF_MAX_PAGES', '1');
        const logged = vi.spyOn(process.stdout, 'write');
        try {
          const first = await ensureCanonicalChecked('a').catch((e: unknown) => e);
          expect(first).toBeInstanceOf(PdfComplexityError);
          expect(first).toMatchObject({ limit: 'pages' });
          expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({
            version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, error: { name: 'PdfComplexityError', limit: 'pages' },
          });
          expect(jobKinds()).toEqual(['checkCopy']);

          // From the note, and when the job has just answered it (`retry` runs it again).
          for (const again of [
            assertEnvelopeItemsSealable([item('Terms.pdf', 'a')]),
            ensureCanonicalChecked('a', { retry: true }).then(() => assertEnvelopeItemsSealable([item('Terms.pdf', 'a')]), () => assertEnvelopeItemsSealable([item('Terms.pdf', 'a')])),
          ]) {
            const err = await again.catch((e: unknown) => e);
            expect(err).toBeInstanceOf(EnvelopeNotSealableError);
            // The text is this process's, with its own number: never the worker's.
            expect((err as Error).message).toBe(
              '"Terms.pdf" can\'t be sent: PDF has more than 1 pages. Ask your administrator about the PDF limits, or replace the document with a re-saved or printed-to-PDF copy.',
            );
            expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
          }
          // A limit is an answer about the document, not a failure of the check: nothing is logged as an error.
          expect(logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('send-time seal check failed'))).toEqual([]);
        } finally {
          logged.mockRestore();
        }
      });

      // A limit thrown by the job crosses with no version: it may be a
      // stale worker's (another build's rules), and is then no verdict of
      // this version's checks.
      describe('by a worker that does not say it runs this version of the checks', () => {
        it.each<[string, () => Error]>([
          ['a complexity limit', () => new PdfComplexityError('seal_objects', 'PDF tint transforms take more than 32768 stretches')],
          ['a decode limit', () => new PdfDecodeLimitError('total', 1000)],
          ['a structure error', () => new SealedContentStructureError('page tree')],
        ])('%s thrown with no version is no verdict: not recorded as one, and the next request runs the job', async (_name, thrown) => {
          const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
          vi.mocked(runPdfJob).mockImplementation(async () => { throw thrown(); });

          const first = await ensureCanonicalChecked('a').catch((e: unknown) => e);

          // Not the limit: nothing downstream may take it for the document's.
          expect(first).toBeInstanceOf(PdfWorkerError);
          expect((first as InstanceType<typeof PdfWorkerError>).reason).toBe('crashed');
          const note = (row.canonicalSealCost as { copyCheck: Record<string, unknown> }).copyCheck;
          expect(note).toMatchObject({ unfinished: 'crashed', attempts: 1 });
          expect(note).not.toHaveProperty('error');
          await expect(assertEnvelopeItemsSealable([item('A', 'a')])).rejects.toThrow(/could not be read/);

          // The worker is rebuilt: the current checks pass the copy.
          row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: { ...note, attempts: 1 } };
          vi.mocked(runPdfJob).mockReset();
          vi.mocked(runPdfJob).mockImplementation(realRun);
          await expect(ensureCanonicalChecked('a')).resolves.toMatchObject({ rechecked: true });
          expect(jobKinds()).toEqual(['checkCopy']);
          expect(row.canonicalVersion).toBe(COPY_CHECKS_VERSION);
        });

        it('a limit answered with another version is no answer, like a pass with one: retryable, and nothing noted', async () => {
          const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
          const error = serializeError(new PdfComplexityError('pages', 'x'));
          for (const version of [COPY_CHECKS_VERSION - 1, COPY_CHECKS_VERSION + 1, undefined]) {
            vi.mocked(runPdfJob).mockResolvedValue({ ok: false, error, version } as never);
            const err = await ensureCanonicalChecked('a').catch((e: unknown) => e);
            expect(err).toBeInstanceOf(PdfWorkerError);
            expect((err as InstanceType<typeof PdfWorkerError>).reason).toBe('unavailable');
            expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100 });
          }
        });

        it('an answered error that names no limit there is, is no verdict', async () => {
          const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
          vi.mocked(runPdfJob).mockResolvedValue({ ok: false, error: { name: 'Error', message: 'x' }, version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION } as never);
          await expect(ensureCanonicalChecked('a')).rejects.toThrow('The PDF worker gave no verdict on a canonical copy');
          expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ unfinished: 'crashed' });
        });
      });

      it('takes no such note on trust: one that names no limit there is, is no note', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        for (const error of [
          { name: 'PdfComplexityError', message: 'x', limit: 'made up' },
          { name: 'Error', message: 'x' },
          { name: 'PdfWorkerError', message: 'x' },
          'PdfComplexityError',
        ]) {
          Object.assign(row, {
            canonicalVersion: 5,
            canonicalSealCost: { pages: 1, objects: 10, bytes: 100, copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, error } },
          });
          vi.mocked(runPdfJob).mockClear();
          await expect(ensureCanonicalChecked('a')).resolves.toMatchObject({ rechecked: true });
          expect(jobKinds()).toEqual(['checkCopy']);
        }
      });
    });

    // The row is read, the job runs for up to a minute, and only then is
    // the answer written: another request, or the backfill in another
    // process, may have written a newer one meanwhile.
    describe('when the row changed while the check ran', () => {
      const fault = (sha256: unknown) => ({ version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256, fault: 'draws_differently' });

      it('a check that gave no verdict never replaces a verdict noted meanwhile, and answers with it', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));
        db.beforeWrite = () => { row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: fault(row.canonicalSha256) }; };

        await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(CanonicalCopyFaultError);

        expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, copyCheck: fault(row.canonicalSha256) });
        vi.mocked(runPdfJob).mockClear();
        await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(CanonicalCopyFaultError);
        expect(jobKinds()).toEqual([]);
      });

      it('nor a limit noted meanwhile', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const error = { name: 'PdfComplexityError', message: 'too many pages', limit: 'pages', code: 'pdf_too_complex' };
        vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('crashed'));
        db.beforeWrite = () => {
          row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, error } };
        };
        await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(PdfComplexityError);
        expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ error });
      });

      it('unless an operator asked for the check', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));
        db.beforeWrite = () => { row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: fault(row.canonicalSha256) }; };
        await expect(ensureCanonicalChecked('a', { retry: true })).rejects.toBeInstanceOf(PdfWorkerError);
        expect((row.canonicalSealCost as { copyCheck: unknown }).copyCheck).toMatchObject({ unfinished: 'timeout', attempts: 1 });
      });

      it('one attempt that several requests saw fail counts once', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));
        const at = Date.now();
        const other = { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, unfinished: 'timeout', attempts: 1, at };
        db.beforeWrite = () => { row.canonicalSealCost = { pages: 1, objects: 10, bytes: 100, copyCheck: other }; };
        await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(PdfWorkerError);
        expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, copyCheck: other });
      });

      it('a verdict replaces a note that there was none, and keeps what else was written beside the cost', async () => {
        const row = await olderRow('tr', await olderCopy(await withTransfer()), 5);
        db.beforeWrite = () => {
          row.canonicalSealCost = {
            pages: 1, objects: 10, bytes: 100, writtenBy: 4,
            copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, unfinished: 'timeout', attempts: 7, at: Date.now() },
          };
        };
        await expect(ensureCanonicalChecked('tr')).rejects.toBeInstanceOf(CanonicalCopyFaultError);
        expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: 4, copyCheck: fault(row.canonicalSha256) });
      });

      it('a copy recorded as passed meanwhile is taken as passed, and one replaced meanwhile gets no note', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));
        db.beforeWrite = () => Object.assign(row, { canonicalVersion: COPY_CHECKS_VERSION, canonicalSealCost: { pages: 1, objects: 10, bytes: 100, writtenBy: 5, checksRevision: COPY_CHECKS_REVISION } });
        await expect(ensureCanonicalChecked('a')).resolves.toMatchObject({ rechecked: true });
        expect(row.canonicalSealCost).toEqual({ pages: 1, objects: 10, bytes: 100, writtenBy: 5, checksRevision: COPY_CHECKS_REVISION });

        const other = await olderRow('b', await olderCopy(await pagesPdf(2)), 5);
        db.beforeWrite = () => Object.assign(other, { canonicalSha256: '0'.repeat(64), canonicalSealCost: { pages: 2, objects: 10, bytes: 100 } });
        await expect(ensureCanonicalChecked('b')).rejects.toBeInstanceOf(PdfWorkerError);
        expect(other.canonicalSealCost).toEqual({ pages: 2, objects: 10, bytes: 100 });
      });
    });

    // A public form's visitor acts as the template's owner, and the row is
    // shared with envelopes already signed: what a visitor's posts cost the
    // check must not be charged to the seals of those.
    describe('asked for by a public form\'s visitor', () => {
      const copyCheckOf = (row: Row) => (row.canonicalSealCost as { copyCheck: Record<string, unknown> }).copyCheck;

      it('a check that gives no verdict does not count toward the wait that sends and seals face', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const now = vi.spyOn(Date, 'now');
        try {
          const t0 = 1_800_000_000_000;
          now.mockReturnValue(t0);
          vi.mocked(runPdfJob).mockImplementation(async () => { throw new PdfWorkerError('timeout'); });
          await expect(assertEnvelopeItemsSealable([item('A', 'a')], [], { anonymous: true })).rejects.toBeInstanceOf(EnvelopeNotSealableError);
          expect(copyCheckOf(row)).toEqual({
            version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, unfinished: 'timeout', attempts: 0, at: t0,
            anonymous: { attempts: 1, at: t0 },
          });

          // The visitor waits from the first such job on, and longer each time.
          vi.mocked(runPdfJob).mockClear();
          now.mockReturnValue(t0 + UNFINISHED_CHECK_WAIT_MS - 1);
          for (let i = 0; i < 3; i++) {
            await expect(assertEnvelopeItemsSealable([item('A', 'a')], [], { anonymous: true })).rejects.toThrow(/could not be completed/);
          }
          expect(jobKinds()).toEqual([]);
          now.mockReturnValue(t0 + UNFINISHED_CHECK_WAIT_MS);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')], [], { anonymous: true })).rejects.toBeInstanceOf(EnvelopeNotSealableError);
          expect(jobKinds()).toEqual(['checkCopy']);
          expect(copyCheckOf(row)).toMatchObject({ attempts: 0, at: t0, anonymous: { attempts: 2, at: t0 + UNFINISHED_CHECK_WAIT_MS } });
          now.mockReturnValue(t0 + 3 * UNFINISHED_CHECK_WAIT_MS - 1);
          await expect(assertEnvelopeItemsSealable([item('A', 'a')], [], { anonymous: true })).rejects.toThrow(/could not be completed/);
          expect(jobKinds()).toEqual(['checkCopy']);

          // A send or a seal meanwhile is where it would be had no visitor come: two tries at once, then its own wait.
          vi.mocked(runPdfJob).mockClear();
          await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(PdfWorkerError);
          await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(PdfWorkerError);
          expect(jobKinds()).toEqual(['checkCopy', 'checkCopy']);
          expect(copyCheckOf(row)).toMatchObject({ attempts: 2, anonymous: { attempts: 2, at: t0 + UNFINISHED_CHECK_WAIT_MS } });
          await expect(ensureCanonicalChecked('a')).rejects.toBeInstanceOf(CanonicalCheckDeferredError);
          expect(jobKinds()).toEqual(['checkCopy', 'checkCopy']);
        } finally {
          now.mockRestore();
        }
      });

      it('runs no job while sends and seals are waiting either', async () => {
        const row = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        const at = Date.now();
        row.canonicalSealCost = {
          pages: 1, objects: 10, bytes: 100,
          copyCheck: { version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION, sha256: row.canonicalSha256, unfinished: 'timeout', attempts: 2, at },
        };
        const err = await ensureCanonicalChecked('a', { anonymous: true }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(CanonicalCheckDeferredError);
        expect((err as InstanceType<typeof CanonicalCheckDeferredError>).retryAt).toBe(at + UNFINISHED_CHECK_WAIT_MS);
        expect(jobKinds()).toEqual([]);
      });

      it('is told a verdict, and has one recorded, like anyone', async () => {
        const row = await olderRow('tr', await olderCopy(await withTransfer()), 5);
        await expect(assertEnvelopeItemsSealable([item('T', 'tr')], [], { anonymous: true })).rejects.toThrow(/prepared by an earlier version/);
        expect(copyCheckOf(row)).toMatchObject({ fault: 'draws_differently' });
        const sound = await olderRow('a', await olderCopy(await pagesPdf(1)), 5);
        await expect(assertEnvelopeItemsSealable([item('A', 'a')], [], { anonymous: true })).resolves.toHaveLength(1);
        expect(sound.canonicalVersion).toBe(COPY_CHECKS_VERSION);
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

        job.answer({ ok: false, fault: 'draws_differently', version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION });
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
        job.answer({ ok: true, version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION });
        await Promise.all(requests);
        expect(jobKinds()).toEqual(['checkCopy']);
        expect(db.rows.get('a')!.canonicalVersion).toBe(COPY_CHECKS_VERSION);
        expect(db.rows.get('a2')!.canonicalVersion).toBe(COPY_CHECKS_VERSION);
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
    legacyRow('a', await pagesPdf(1));
    legacyRow('marked', textPdf(font('Calibri')));

    const err = await assertEnvelopeItemsSealable([item('A', 'a'), item('Marked.pdf', 'marked')]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as InstanceType<typeof EnvelopeNotSealableError>).retryable).toBe(false);
    expect((err as Error).message).toBe(
      '"Marked.pdf" can\'t be sent: This PDF uses a font it does not include, so DocuRidge cannot show its text as written. Save or export it again with fonts embedded, or print it to a new PDF, and upload that instead.',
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

  it('refuses a form PDFium cannot draw as its author made it: an XFA form', async () => {
    legacyRow('form', xfaPdf(true));

    await expect(assertEnvelopeItemsSealable([item('Form', 'form')])).rejects.toThrow(/^"Form" can't be sent: This PDF is an XFA form/);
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
