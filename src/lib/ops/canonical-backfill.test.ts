import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { PDFDocument } from 'pdf-lib';
import { optionalContentPdf } from '../pdf/__fixtures__/policy-pdfs';
import { encryptedPdf } from '../pdf/__fixtures__/encrypted-pdf';
import { softMaskRestorePdf } from '../pdf/__fixtures__/divergence-pdf';
import { seedCanonicalDocument, seedFlattenedDocument, seedLegacyDocument, type Row } from '../documents/__fixtures__/stored-documents';
import { font, textPdf } from '../flatten/__fixtures__/flatten-pdfs';
import { olderCopy } from '../pdf/__fixtures__/stored-copy';
import { colourPdf, exponential, stateCase } from '../pdf/__fixtures__/colour-pdf';

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-backfill-test-'));

type Match = Record<string, unknown>;
const db = vi.hoisted(() => ({
  files: new Map<string, Record<string, unknown> & { id: string }>(),
  items: new Map<string, Record<string, unknown> & { id: string }>(),
  fields: new Map<string, Record<string, unknown> & { id: string }>(),
  envelopes: new Map<string, { id: string; status: string; type: string }>(),
  writes: 0,
  clears: [] as unknown[],
  /** Runs just before a guarded (redo) clear is evaluated: a concurrent send. */
  onGuardedClear: undefined as (() => void) | undefined,
}));

// Equality, `{ not: null }`, or a Json column's `{ equals: value }` (by value,
// as jsonb compares), per column: all the backfill's queries use.
const matches = (row: Match, where: Match) =>
  Object.entries(where).every(([k, v]) => {
    if (typeof v === 'object' && v !== null && 'not' in v) return row[k] !== (v as { not: unknown }).not;
    if (typeof v === 'object' && v !== null && 'equals' in v) return isDeepStrictEqual(row[k], (v as { equals: unknown }).equals);
    return row[k] === v;
  });
const pick = (row: Match, select?: Match) =>
  structuredClone(select ? Object.fromEntries(Object.keys(select).filter((k) => k in row).map((k) => [k, row[k]])) : row);

vi.mock('../prisma', () => ({
  prisma: {
    documentFile: {
      // Only files that some envelope item references.
      findMany: async () =>
        [...db.files.values()].filter((f) => [...db.items.values()].some((i) => i.documentFileId === f.id)).map((f) => ({ id: f.id })),
      findUnique: async ({ where, select }: { where: { id: string }; select?: Match }) => {
        const row = db.files.get(where.id);
        return row ? pick(row, select) : null;
      },
      updateMany: async ({ where: { envelopeItems, ...where }, data }: { where: Match; data: Match }) => {
        const row = db.files.get(where.id as string);
        if (!row || !matches(row, where)) return { count: 0 };
        // The redo's guard, `none` of the row's items in a non-draft or
        // non-document envelope: the one relation filter the backfill uses.
        if (envelopeItems !== undefined) {
          db.onGuardedClear?.();
          const blocked = [...db.items.values()].some((i) => {
            const envelope = db.envelopes.get(i.envelopeId as string)!;
            return i.documentFileId === row.id && (envelope.status !== 'DRAFT' || envelope.type !== 'DOCUMENT');
          });
          if (blocked) return { count: 0 };
        }
        // Prisma refuses a bare null for a Json column; it wants Prisma.DbNull.
        if (data.canonicalSealCost === null) throw new Error('null is not valid for a Json column');
        db.clears.push(data.canonicalSealCost);
        const { canonicalSealCost, ...rest } = data;
        Object.assign(row, structuredClone(rest));
        if (canonicalSealCost !== undefined) row.canonicalSealCost = canonicalSealCost === Prisma.DbNull ? null : canonicalSealCost;
        db.writes++;
        return { count: 1 };
      },
    },
    envelopeItem: {
      findMany: async ({ where }: { where: { documentFileId: string } }) =>
        [...db.items.values()]
          .filter((i) => i.documentFileId === where.documentFileId)
          .map((i) => {
            const envelope = db.envelopes.get(i.envelopeId as string)!;
            return { ...structuredClone(i), envelope: { status: envelope.status, type: envelope.type } };
          }),
      update: async ({ where, data }: { where: { id: string }; data: Match }) => {
        Object.assign(db.items.get(where.id)!, data);
        db.writes++;
      },
    },
    field: {
      findMany: async ({ where }: { where: { envelopeItemId: string; page: { gt: number } } }) =>
        [...db.fields.values()]
          .filter((f) => f.envelopeItemId === where.envelopeItemId && (f.page as number) > where.page.gt)
          .map((f) => structuredClone(f)),
    },
  },
}));
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir }) }));
const mocks = vi.hoisted(() => ({ decryptPdf: vi.fn() }));
vi.mock('../pdf/decrypt', async (orig) => ({
  ...(await orig<typeof import('../pdf/decrypt')>()),
  decryptPdf: mocks.decryptPdf,
}));
vi.mock('../pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('../pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

const { main } = await import('./canonical-backfill');
const { COPY_CHECKS_REVISION, COPY_CHECKS_VERSION, CURRENT_CANONICAL_VERSION } = await import('../pdf/canonical-source');
/** An upload the flattener refuses: text in a font it does not embed. */
const unembedded = () => textPdf(font('Calibri'));
const { PdfWorkerError, runPdfJob } = await import('../pdf-worker/runner');
const { QpdfMissingError } = await import('../pdf/decrypt');

const realRun = vi.mocked(runPdfJob).getMockImplementation()!;

async function pages(count: number, label = 'Page'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < count; i++) doc.addPage([612, 792]).drawText(`${label} ${i + 1}`, { x: 50, y: 700 });
  return doc.save();
}

function addItem(file: Row, id: string, envelopeId: string, status: string, pageCount: number, title = id, type = 'DOCUMENT'): void {
  db.envelopes.set(envelopeId, { id: envelopeId, status, type });
  db.items.set(id, { id, envelopeId, documentFileId: file.id, title, pageCount });
}

async function run(...argv: string[]): Promise<{ code: number; lines: Array<Record<string, any>>; text: string }> {
  const out: string[] = [];
  const code = await main(argv, { stdout: (l) => out.push(l) });
  return { code, lines: out.map((l) => JSON.parse(l)), text: out.join('\n') };
}

const filesOnDisk = () => readdirSync(uploadsDir, { recursive: true }).map(String).sort();

beforeEach(() => {
  db.files.clear(); db.items.clear(); db.fields.clear(); db.envelopes.clear(); db.writes = 0; db.clears = []; db.onGuardedClear = undefined;
  vi.mocked(runPdfJob).mockReset().mockImplementation(realRun);
  mocks.decryptPdf.mockReset();
});
afterAll(() => rmSync(uploadsDir, { recursive: true, force: true }));

describe('canonical backfill', () => {
  it('canonicalizes legacy rows, skips finished ones, reports refusals with their envelope, and is idempotent', async () => {
    const legacy = seedLegacyDocument(db.files, uploadsDir, 'f-legacy', await pages(2));
    const { row: done } = await seedCanonicalDocument(db.files, uploadsDir, 'f-done', await pages(1, 'Done'));
    // Used by a sent envelope: canonicalized the version 6 way, as its seal would be.
    const hidden = seedLegacyDocument(db.files, uploadsDir, 'f-hidden', (await (await optionalContentPdf('off')).doc.save()));
    const orphan = seedLegacyDocument(db.files, uploadsDir, 'f-sealed-output', await pages(1, 'Sealed'));
    addItem(legacy, 'i1', 'e1', 'DRAFT', 2);
    addItem(done, 'i2', 'e2', 'COMPLETED', 1);
    addItem(hidden, 'i3', 'e3', 'SENT', 1, 'Lease');
    expect(orphan.canonicalSha256).toBeNull();

    const first = await run();
    const byId = Object.fromEntries(first.lines.filter((l) => l.documentFileId).map((l) => [l.documentFileId, l]));
    expect(byId['f-legacy']).toMatchObject({ status: 'ok', items: [{ envelopeId: 'e1', status: 'DRAFT', title: 'i1' }] });
    expect(byId['f-done'].status).toBe('already');
    expect(byId['f-hidden']).toMatchObject({
      status: 'refused', key: 'hidden_layers', items: [{ envelopeId: 'e3', status: 'SENT', title: 'Lease' }],
    });
    expect(byId['f-sealed-output']).toBeUndefined();
    expect(db.files.get('f-sealed-output')!.canonicalSha256).toBeNull();
    expect(db.files.get('f-legacy')!.canonicalSha256).toEqual(expect.any(String));
    expect(db.files.get('f-hidden')!.canonicalRefusal).toBe('hidden_layers');
    expect(first.lines.at(-1)).toMatchObject({ summary: true, total: 3, ok: 1, already: 1, refused: 1, busy: 0, error: 0 });
    expect(first.code).toBe(0);

    const jobsBefore = vi.mocked(runPdfJob).mock.calls.length;
    const second = await run();
    expect(vi.mocked(runPdfJob).mock.calls.length).toBe(jobsBefore);
    expect(second.lines.at(-1)).toMatchObject({ already: 2, refused: 1, ok: 0 });
  });

  it('--dry-run reports the same statuses but writes no file and no row', async () => {
    const legacy = seedLegacyDocument(db.files, uploadsDir, 'f-legacy', await pages(2));
    const hidden = seedLegacyDocument(db.files, uploadsDir, 'f-hidden', await (await optionalContentPdf('off')).doc.save());
    addItem(legacy, 'i1', 'e1', 'DRAFT', 1);
    addItem(hidden, 'i2', 'e2', 'SENT', 1);
    const rowsBefore = structuredClone([...db.files.values()]);
    const itemsBefore = structuredClone([...db.items.values()]);
    const diskBefore = filesOnDisk();

    const { lines, code } = await run('--dry-run');
    expect(lines.find((l) => l.documentFileId === 'f-legacy')).toMatchObject({
      status: 'ok', pageCountFixed: [{ itemId: 'i1', from: 1, to: 2 }],
    });
    expect(lines.find((l) => l.documentFileId === 'f-hidden')).toMatchObject({ status: 'refused', key: 'hidden_layers' });
    expect(lines.at(-1)).toMatchObject({ summary: true, dryRun: true });
    expect(code).toBe(0);
    expect([...db.files.values()]).toEqual(rowsBefore);
    expect([...db.items.values()]).toEqual(itemsBefore);
    expect(filesOnDisk()).toEqual(diskBefore);
    expect(db.writes).toBe(0);
  });

  it('fixes an item page count from the canonical count and reports fields beyond it', async () => {
    const file = seedLegacyDocument(db.files, uploadsDir, 'f1', await pages(2));
    addItem(file, 'i1', 'e1', 'DRAFT', 5);
    db.fields.set('fld3', { id: 'fld3', envelopeItemId: 'i1', page: 3 });
    db.fields.set('fld2', { id: 'fld2', envelopeItemId: 'i1', page: 2 });

    const { lines } = await run();
    expect(lines[0]).toMatchObject({
      status: 'ok',
      pageCountFixed: [{ envelopeId: 'e1', itemId: 'i1', from: 5, to: 2 }],
      fieldsOutOfRange: [{ envelopeId: 'e1', itemId: 'i1', fieldId: 'fld3', page: 3 }],
    });
    expect(db.items.get('i1')!.pageCount).toBe(2);
    expect(lines.at(-1)).toMatchObject({ pageCountFixed: 1, fieldsOutOfRange: 1 });
  });

  it('--retry-refused clears a stored refusal and tries again; without it the refusal stands', async () => {
    const file = seedLegacyDocument(db.files, uploadsDir, 'f1', await pages(1));
    Object.assign(file, { canonicalRefusal: 'self_check', canonicalVersion: CURRENT_CANONICAL_VERSION });
    addItem(file, 'i1', 'e1', 'SENT', 1);

    const plain = await run();
    expect(plain.lines[0]).toMatchObject({ status: 'refused', key: 'self_check' });
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();

    const retried = await run('--retry-refused');
    expect(retried.lines[0]!.status).toBe('ok');
    // Used by a sent envelope: made the version 6 way, as its seal would make it.
    expect(db.files.get('f1')).toMatchObject({ canonicalRefusal: null, canonicalVersion: COPY_CHECKS_VERSION });
    expect(db.clears[0]).toBe(Prisma.DbNull);
  });

  it('--recanonicalize redoes only rows below the current version', async () => {
    const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'old', await pages(1, 'Old'));
    const { row: current } = await seedFlattenedDocument(db.files, uploadsDir, 'new', await pages(1, 'New'));
    row.canonicalVersion = CURRENT_CANONICAL_VERSION - 1;
    addItem(row, 'i1', 'e1', 'DRAFT', 1);
    addItem(current, 'i2', 'e2', 'COMPLETED', 1);

    const kept = await run();
    expect(kept.lines.filter((l) => l.status === 'already')).toHaveLength(2);
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();

    const redone = await run('--recanonicalize');
    const status = Object.fromEntries(redone.lines.filter((l) => l.documentFileId).map((l) => [l.documentFileId, l.status]));
    expect(status).toEqual({ old: 'ok', new: 'already' });
    expect(db.files.get('old')!.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
    expect(vi.mocked(runPdfJob)).toHaveBeenCalledTimes(1);
  });

  describe('--recheck', () => {
    /** Replace `row`'s copy with `copy`, recorded as written by `version`. */
    function storeCopy(row: Row, copy: Uint8Array, version: number | null): void {
      const sha256 = createHash('sha256').update(copy).digest('hex');
      mkdirSync(join(uploadsDir, row.orgId as string, 'canonical'), { recursive: true });
      writeFileSync(join(uploadsDir, row.orgId as string, 'canonical', `${sha256}.pdf`), copy);
      Object.assign(row, { canonicalStoragePath: `${row.orgId as string}/canonical/${sha256}.pdf`, canonicalSha256: sha256, canonicalVersion: version });
    }
    // What version 5 kept and the version 6 seal refuses: an ExtGState transfer function.
    const withTransfer = () => colourPdf(stateCase(() => ({ GS0: { TR: exponential([0.1], [0.9]) } }), '/GS0 gs 0 g 100 100 200 200 re f'));

    it('lists the stored copies a seal would refuse, with the envelopes that hold them, and records the ones that pass', async () => {
      const { row: template } = await seedCanonicalDocument(db.files, uploadsDir, 'template', await pages(1, 'Template'));
      storeCopy(template, await olderCopy(await withTransfer()), 5);
      addItem(template, 'i1', 'tpl', 'DRAFT', 1, 'Terms', 'TEMPLATE');
      addItem(template, 'i2', 'sent', 'SENT', 1, 'Terms');
      const { row: sound } = await seedCanonicalDocument(db.files, uploadsDir, 'sound', await pages(1, 'Sound'));
      storeCopy(sound, await olderCopy(await pages(1, 'Sound')), 5);
      addItem(sound, 'i3', 'sent2', 'SENT', 1);
      const { row: current } = await seedCanonicalDocument(db.files, uploadsDir, 'current', await pages(1, 'Current'));
      addItem(current, 'i4', 'sent3', 'SENT', 1);

      // Without the flag nothing says which copy will fail: all three are `already`.
      expect((await run()).lines.filter((l) => l.status === 'already')).toHaveLength(3);
      expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();

      const { code, lines } = await run('--recheck');

      const byId = Object.fromEntries(lines.filter((l) => l.documentFileId).map((l) => [l.documentFileId, l]));
      expect(byId.template).toMatchObject({ status: 'copy_refused', fault: 'draws_differently' });
      expect(byId.template!.items.map((i: { envelopeId: string }) => i.envelopeId).sort()).toEqual(['sent', 'tpl']);
      expect(byId.sound).toMatchObject({ status: 'rechecked' });
      expect(byId.current).toMatchObject({ status: 'already' });
      expect(lines.at(-1)).toMatchObject({ summary: true, copy_refused: 1, rechecked: 1, already: 1 });
      expect(code).toBe(1);
      // The copy that passed is recorded, the one that failed is left as it was.
      expect(sound.canonicalVersion).toBe(COPY_CHECKS_VERSION);
      expect(template.canonicalVersion).toBe(5);
      expect(vi.mocked(runPdfJob).mock.calls.map(([kind]) => kind)).toEqual(['checkCopy', 'checkCopy']);

      // A second run checks only what is still unchecked.
      vi.mocked(runPdfJob).mockClear();
      const again = await run('--recheck');
      expect(again.lines.at(-1)).toMatchObject({ copy_refused: 1, rechecked: 0, already: 2 });
      expect(vi.mocked(runPdfJob)).toHaveBeenCalledTimes(1);
    });

    // The version 6 checks were tightened while rows kept recording version
    // 6: a row counts as checked only at the revision of the checks it
    // passed (COPY_CHECKS_REVISION), whatever version it records.
    it('lists a version 6 copy that an earlier revision of the checks passed, and the current ones refuse', async () => {
      const { row: stale } = await seedCanonicalDocument(db.files, uploadsDir, 'stale', await pages(1, 'Stale'));
      storeCopy(stale, await olderCopy(await withTransfer()), COPY_CHECKS_VERSION);
      const { checksRevision: _dropped, ...unrevised } = stale.canonicalSealCost as Record<string, unknown>;
      stale.canonicalSealCost = unrevised;
      addItem(stale, 'i1', 'sent', 'SENT', 1, 'Terms');
      const { row: earlier } = await seedCanonicalDocument(db.files, uploadsDir, 'earlier', await pages(1, 'Earlier'));
      storeCopy(earlier, await olderCopy(await pages(1, 'Earlier')), COPY_CHECKS_VERSION);
      earlier.canonicalSealCost = { ...unrevised, checksRevision: COPY_CHECKS_REVISION - 1 };
      addItem(earlier, 'i2', 'tpl', 'DRAFT', 1, 'Form', 'TEMPLATE');
      const { row: current } = await seedCanonicalDocument(db.files, uploadsDir, 'current', await pages(1, 'Current'));
      addItem(current, 'i3', 'sent2', 'SENT', 1);

      const { code, lines } = await run('--recheck');

      const byId = Object.fromEntries(lines.filter((l) => l.documentFileId).map((l) => [l.documentFileId, l]));
      expect(byId.stale).toMatchObject({ status: 'copy_refused', fault: 'draws_differently' });
      expect(byId.earlier).toMatchObject({ status: 'rechecked' });
      expect(byId.current).toMatchObject({ status: 'already' });
      expect(code).toBe(1);
      expect(vi.mocked(runPdfJob).mock.calls.map(([kind]) => kind)).toEqual(['checkCopy', 'checkCopy']);
      // The one that passed now records this revision; the one that failed keeps its row.
      expect(earlier.canonicalSealCost).toMatchObject({ checksRevision: COPY_CHECKS_REVISION, writtenBy: COPY_CHECKS_VERSION });
      expect(stale.canonicalSealCost).not.toHaveProperty('checksRevision');
      expect(stale.canonicalVersion).toBe(COPY_CHECKS_VERSION);
    });

    it('--dry-run gives the same verdicts and records nothing', async () => {
      const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'sound', await pages(1, 'Sound'));
      storeCopy(row, await olderCopy(await pages(1, 'Sound')), null);
      addItem(row, 'i1', 'e1', 'SENT', 1);
      db.writes = 0;

      const { code, lines } = await run('--dry-run', '--recheck');

      expect(lines[0]).toMatchObject({ documentFileId: 'sound', status: 'rechecked' });
      expect(code).toBe(0);
      expect(db.writes).toBe(0);
      expect(row.canonicalVersion).toBeNull();
    });

    it('with --recanonicalize, redoes a draft\'s copy and rechecks the copies it may not redo', async () => {
      const { row: draft } = await seedCanonicalDocument(db.files, uploadsDir, 'draft', await pages(1, 'Draft'));
      draft.canonicalVersion = 5;
      addItem(draft, 'i1', 'e1', 'DRAFT', 1);
      const { row: template } = await seedCanonicalDocument(db.files, uploadsDir, 'template', await pages(1, 'Template'));
      storeCopy(template, await olderCopy(await withTransfer()), 5);
      addItem(template, 'i2', 'tpl', 'DRAFT', 1, 'Terms', 'TEMPLATE');

      const { lines } = await run('--recanonicalize', '--recheck');

      const byId = Object.fromEntries(lines.filter((l) => l.documentFileId).map((l) => [l.documentFileId, l]));
      expect(byId.draft).toMatchObject({ status: 'ok' });
      expect(byId.template).toMatchObject({ status: 'copy_refused', fault: 'draws_differently', inUse: [{ envelopeId: 'tpl', type: 'TEMPLATE', status: 'DRAFT' }] });
    });

    it('is not a flag of --verify', async () => {
      expect((await run('--verify', '--recheck')).code).toBe(2);
    });

    // A copy that passes has its row set to the current version, which says
    // the bytes passed this version's checks, not that it wrote them. The
    // row still remembers which version did.
    it('leaves a draft\'s copy that passed one --recanonicalize still redoes', async () => {
      const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'draft', await pages(1, 'Draft'));
      const earlier = await olderCopy(await pages(1, 'Draft'));
      storeCopy(row, earlier, 5);
      addItem(row, 'i1', 'e1', 'DRAFT', 1);

      expect((await run('--recheck')).lines[0]).toMatchObject({ documentFileId: 'draft', status: 'rechecked' });
      expect(row.canonicalVersion).toBe(COPY_CHECKS_VERSION);
      const earlierSha = row.canonicalSha256;
      // Rechecked again, it is neither checked nor redone.
      vi.mocked(runPdfJob).mockClear();
      expect((await run('--recheck')).lines[0]).toMatchObject({ status: 'already' });
      expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();

      const redone = await run('--recanonicalize');

      expect(redone.lines[0]).toMatchObject({ documentFileId: 'draft', status: 'ok' });
      expect(vi.mocked(runPdfJob).mock.calls.map(([kind]) => kind)).toEqual(['canonicalize']);
      expect(row.canonicalSha256).not.toBe(earlierSha);
      expect(row.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
      // The copy it holds now is this version's own: nothing left to redo.
      vi.mocked(runPdfJob).mockClear();
      expect((await run('--recanonicalize')).lines[0]).toMatchObject({ status: 'already' });
      expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
    });

    it('and one a sent envelope uses still skipped, not redone', async () => {
      const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'sent', await pages(1, 'Sent'));
      storeCopy(row, await olderCopy(await pages(1, 'Sent')), 5);
      addItem(row, 'i1', 'e1', 'SENT', 1);
      await run('--recheck');
      const sha = row.canonicalSha256;

      const { lines } = await run('--recanonicalize');

      expect(lines[0]).toMatchObject({ documentFileId: 'sent', status: 'skipped_in_use' });
      expect(row.canonicalSha256).toBe(sha);
    });

    it('and --verify --repair still reports its missing copy as not reproducible, without a job', async () => {
      const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'lost', await pages(1, 'Lost'));
      storeCopy(row, await olderCopy(await pages(1, 'Lost')), 5);
      addItem(row, 'i1', 'e1', 'SENT', 1);
      await run('--recheck');
      expect(row.canonicalVersion).toBe(COPY_CHECKS_VERSION);
      rmSync(join(uploadsDir, row.canonicalStoragePath as string));
      vi.mocked(runPdfJob).mockClear();

      const { lines, code } = await run('--verify', '--repair');

      expect(lines[0]).toMatchObject({ documentFileId: 'lost', status: 'not_reproducible', found: 'missing' });
      expect(code).toBe(1);
      expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
    });
  });

  it('--recanonicalize refuses a draft\'s earlier copy whose original the current canonicalizer refuses', async () => {
    // An earlier copy of a file whose original the flattener refuses (a font it does not embed).
    const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'old', await pages(1, 'Old'));
    writeFileSync(join(uploadsDir, row.storagePath as string), unembedded());
    row.canonicalVersion = CURRENT_CANONICAL_VERSION - 1;
    addItem(row, 'i1', 'e1', 'DRAFT', 1);

    const { lines } = await run('--recanonicalize');

    expect(lines[0]).toMatchObject({ documentFileId: 'old', status: 'refused', key: 'unembedded_font' });
    expect(db.files.get('old')).toMatchObject({
      canonicalSha256: null, canonicalRefusal: 'unembedded_font', canonicalVersion: CURRENT_CANONICAL_VERSION,
    });
  });

  it('--recanonicalize does not clear a row whose draft is sent after its items were read', async () => {
    const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'old', await pages(1, 'Old'));
    row.canonicalVersion = CURRENT_CANONICAL_VERSION - 1;
    addItem(row, 'i1', 'e1', 'DRAFT', 1);
    // The envelope is sent between the item read and the clear.
    db.onGuardedClear = () => { db.envelopes.get('e1')!.status = 'SENT'; };
    const before = structuredClone(db.files.get('old'));

    const { lines, code } = await run('--recanonicalize');

    expect(lines[0]).toMatchObject({ status: 'skipped_in_use', inUse: [{ envelopeId: 'e1', type: 'DOCUMENT', status: 'SENT' }] });
    expect(db.files.get('old')).toEqual(before);
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
    expect(code).toBe(0);
  });

  it.each([
    ['a sent document', 'SENT', 'DOCUMENT'],
    ['an in-progress document', 'IN_PROGRESS', 'DOCUMENT'],
    ['a completed document', 'COMPLETED', 'DOCUMENT'],
    ['a template', 'DRAFT', 'TEMPLATE'],
  ])('--recanonicalize never clears a row %s uses', async (_name, status, type) => {
    const { row } = await seedCanonicalDocument(db.files, uploadsDir, 'old', await pages(1, 'Old'));
    row.canonicalVersion = CURRENT_CANONICAL_VERSION - 1;
    addItem(row, 'i0', 'e0', 'DRAFT', 1);
    addItem(row, 'i1', 'e1', status, 1, 'Lease', type);
    const before = structuredClone(db.files.get('old'));

    const { lines, code } = await run('--recanonicalize');

    expect(lines[0]).toMatchObject({ status: 'skipped_in_use', inUse: [{ envelopeId: 'e1', type, status }] });
    expect(db.files.get('old')).toEqual(before);
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
    expect(lines.at(-1)).toMatchObject({ skipped_in_use: 1 });
    expect(code).toBe(0);
  });

  it.each([
    ['a completed document', 'COMPLETED', 'DOCUMENT'],
    ['a voided document', 'VOIDED', 'DOCUMENT'],
    ['a template', 'DRAFT', 'TEMPLATE'],
  ])('--retry-refused never clears a refusal %s uses', async (_name, status, type) => {
    const file = seedLegacyDocument(db.files, uploadsDir, 'f1', await pages(1));
    Object.assign(file, { canonicalRefusal: 'self_check', canonicalVersion: CURRENT_CANONICAL_VERSION });
    addItem(file, 'i1', 'e1', status, 1, 'Lease', type);

    const { lines } = await run('--retry-refused');

    expect(lines[0]).toMatchObject({ status: 'skipped_in_use', inUse: [{ envelopeId: 'e1', type, status }] });
    expect(db.files.get('f1')!.canonicalRefusal).toBe('self_check');
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
  });

  it('--retry-refused retries a refusal under an in-progress envelope: a refused row was never shown', async () => {
    const file = seedLegacyDocument(db.files, uploadsDir, 'f1', await pages(1));
    Object.assign(file, { canonicalRefusal: 'self_check', canonicalVersion: CURRENT_CANONICAL_VERSION });
    addItem(file, 'i1', 'e1', 'IN_PROGRESS', 1);
    addItem(file, 'i2', 'e2', 'DRAFT', 1);

    const { lines } = await run('--retry-refused');

    expect(lines[0]!.status).toBe('ok');
    expect(db.files.get('f1')!.canonicalRefusal).toBeNull();
  });

  it('fixes page counts only for open envelopes and templates, and reports the rest', async () => {
    const file = seedLegacyDocument(db.files, uploadsDir, 'f1', await pages(2));
    addItem(file, 'i-draft', 'e1', 'DRAFT', 5);
    addItem(file, 'i-sent', 'e2', 'SENT', 5);
    addItem(file, 'i-prog', 'e3', 'IN_PROGRESS', 5);
    addItem(file, 'i-tpl', 'e4', 'DRAFT', 5, 'tpl', 'TEMPLATE');
    addItem(file, 'i-done', 'e5', 'COMPLETED', 5);
    addItem(file, 'i-void', 'e6', 'VOIDED', 5);

    const { lines } = await run();

    expect((lines[0]!.pageCountFixed as Array<{ itemId: string }>).map((f) => f.itemId).sort())
      .toEqual(['i-draft', 'i-prog', 'i-sent', 'i-tpl']);
    expect(lines[0]!.pageCountDiffers).toEqual([
      { envelopeId: 'e5', itemId: 'i-done', status: 'COMPLETED', from: 5, to: 2 },
      { envelopeId: 'e6', itemId: 'i-void', status: 'VOIDED', from: 5, to: 2 },
    ]);
    for (const id of ['i-draft', 'i-sent', 'i-prog', 'i-tpl']) expect(db.items.get(id)!.pageCount).toBe(2);
    for (const id of ['i-done', 'i-void']) expect(db.items.get(id)!.pageCount).toBe(5);
    expect(lines.at(-1)).toMatchObject({ pageCountFixed: 4, pageCountDiffers: 2 });
  });

  it.each([
    ['timeout', 'worker_timeout'],
    ['out_of_memory', 'worker_out_of_memory'],
  ] as const)('reports a worker %s as error %s, stores nothing, dry or real', async (reason, category) => {
    const file = seedLegacyDocument(db.files, uploadsDir, 'f1', await pages(1));
    addItem(file, 'i1', 'e1', 'SENT', 1);
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError(reason));

    for (const flags of [['--dry-run'], []]) {
      const { lines, code } = await run(...flags);
      expect(lines[0]).toMatchObject({ status: 'error', error: category });
      expect(code).toBe(1);
    }
    expect(db.files.get('f1')).toMatchObject({ canonicalSha256: null, canonicalRefusal: null });
  });

  it('maps worker busy to busy, other failures to a fixed error category, and exits non-zero', async () => {
    const busy = seedLegacyDocument(db.files, uploadsDir, 'f-busy', await pages(1, 'A'));
    const crash = seedLegacyDocument(db.files, uploadsDir, 'f-crash', await pages(1, 'B'));
    const ok = seedLegacyDocument(db.files, uploadsDir, 'f-ok', await pages(1, 'C'));
    addItem(busy, 'i1', 'e1', 'SENT', 1);
    addItem(crash, 'i2', 'e2', 'SENT', 1);
    addItem(ok, 'i3', 'e3', 'SENT', 1);
    // Rows run in id order: f-busy, f-crash, f-ok.
    let call = 0;
    vi.mocked(runPdfJob).mockImplementation(async (kind, input, opts) => {
      call++;
      if (call === 1) throw new PdfWorkerError('busy');
      if (call === 2) throw new Error('secret path /srv/uploads/x.pdf');
      return realRun(kind, input, opts);
    });

    const { lines, code, text } = await run();
    const byId = Object.fromEntries(lines.filter((l) => l.documentFileId).map((l) => [l.documentFileId, l]));
    expect(byId['f-busy'].status).toBe('busy');
    expect(byId['f-crash']).toMatchObject({ status: 'error', error: 'worker_crashed' });
    expect(byId['f-ok'].status).toBe('ok');
    expect(db.files.get('f-busy')!.canonicalSha256).toBeNull();
    expect(lines.at(-1)).toMatchObject({ busy: 1, error: 1, ok: 1 });
    expect(code).toBe(1);
    expect(text).not.toContain('secret path');
  });

  it('reports a missing qpdf as an error, and a refusal key for a file qpdf cannot open', async () => {
    const enc = seedLegacyDocument(db.files, uploadsDir, 'f-enc', await encryptedPdf('rc4'));
    addItem(enc, 'i1', 'e1', 'SENT', 1);
    mocks.decryptPdf.mockRejectedValue(new QpdfMissingError());
    const missing = await run();
    expect(missing.lines[0]).toMatchObject({ status: 'error', error: 'qpdf_missing' });
    expect(missing.code).toBe(1);

    mocks.decryptPdf.mockRejectedValue(new Error('bad password'));
    const dry = await run('--dry-run');
    expect(dry.lines[0]).toMatchObject({ status: 'refused', key: 'unreadable_pdf' });
  });

  it('prints no original sha256 and no storage path', async () => {
    const file = seedLegacyDocument(db.files, uploadsDir, 'f1', await pages(1));
    addItem(file, 'i1', 'e1', 'DRAFT', 1, 'Contract');
    const { text } = await run();
    expect(text).not.toContain(file.sha256 as string);
    expect(text).not.toContain(file.storagePath as string);
  });

  it('rejects an unknown flag with exit code 2 and runs nothing', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['--nope'], { stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    expect(code).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('Usage');
  });
});

describe('canonical backfill --verify', () => {
  const canonicalPath = (row: Row) => join(uploadsDir, row.canonicalStoragePath as string);
  // Copies are content-addressed and kept as they are: start each test from
  // an empty store, so a file one test damaged is not another's fixture.
  beforeEach(() => {
    rmSync(uploadsDir, { recursive: true, force: true });
    mkdirSync(uploadsDir, { recursive: true });
  });

  async function settled(id: string, label: string) {
    // As upload stores one now: a copy this version can make again.
    const { row } = await seedFlattenedDocument(db.files, uploadsDir, id, await pages(1, label));
    addItem(row, `i-${id}`, `e-${id}`, 'IN_PROGRESS', 1);
    return row;
  }

  it('checks every stored copy against its row, reports missing and changed files, and changes nothing', async () => {
    const good = await settled('a-good', 'Good');
    const gone = await settled('b-gone', 'Gone');
    const changed = await settled('c-changed', 'Changed');
    const legacy = seedLegacyDocument(db.files, uploadsDir, 'd-legacy', await pages(1, 'Legacy'));
    addItem(legacy, 'i-legacy', 'e-legacy', 'DRAFT', 1);
    rmSync(canonicalPath(gone));
    writeFileSync(canonicalPath(changed), Buffer.from('%PDF-1.7\nother bytes'));
    const rowsBefore = structuredClone([...db.files.values()]);

    const { lines, code } = await run('--verify');

    const byId = Object.fromEntries(lines.filter((l) => l.documentFileId).map((l) => [l.documentFileId, l]));
    expect(byId['a-good']).toMatchObject({ status: 'verified', items: [{ envelopeId: 'e-a-good' }] });
    expect(byId['b-gone']!.status).toBe('missing');
    expect(byId['c-changed']!.status).toBe('mismatch');
    expect(byId['d-legacy']).toBeUndefined();
    expect(lines.at(-1)).toMatchObject({ summary: true, verify: true, verified: 1, missing: 1, mismatch: 1, unsettled: 1 });
    expect(code).toBe(1);
    expect([...db.files.values()]).toEqual(rowsBefore);
    expect(db.writes).toBe(0);
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
    expect(good.canonicalSha256).toEqual(expect.any(String));
  });

  it('--repair rewrites a missing or changed copy from the original when the result is the same bytes', async () => {
    const gone = await settled('b-gone', 'Gone');
    const changed = await settled('c-changed', 'Changed');
    const expected = { gone: readFileSync(canonicalPath(gone)), changed: readFileSync(canonicalPath(changed)) };
    rmSync(canonicalPath(gone));
    writeFileSync(canonicalPath(changed), Buffer.from('%PDF-1.7\nother bytes'));
    const rowsBefore = structuredClone([...db.files.values()]);

    const dry = await run('--dry-run', '--verify', '--repair');
    expect(dry.lines.filter((l) => l.documentFileId).map((l) => l.status)).toEqual(['would_repair', 'would_repair']);
    expect(() => readFileSync(canonicalPath(gone))).toThrow();

    const { lines, code } = await run('--verify', '--repair');

    expect(lines.filter((l) => l.documentFileId)).toEqual([
      expect.objectContaining({ documentFileId: 'b-gone', status: 'repaired', found: 'missing' }),
      expect.objectContaining({ documentFileId: 'c-changed', status: 'repaired', found: 'mismatch' }),
    ]);
    expect(code).toBe(0);
    expect(readFileSync(canonicalPath(gone)).equals(expected.gone)).toBe(true);
    expect(readFileSync(canonicalPath(changed)).equals(expected.changed)).toBe(true);
    expect([...db.files.values()]).toEqual(rowsBefore);
    expect(db.writes).toBe(0);
  });

  it('verifies a copy an earlier canonicalizer version wrote by its bytes alone', async () => {
    const old = await settled('a-old', 'Old');
    old.canonicalVersion = CURRENT_CANONICAL_VERSION - 1;

    const { lines, code } = await run('--verify');

    expect(lines[0]).toMatchObject({ documentFileId: 'a-old', status: 'verified' });
    expect(code).toBe(0);
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
  });

  it('--repair reports an earlier version\'s missing copy as not reproducible, without a job or a write', async () => {
    const old = await settled('b-old', 'Old');
    old.canonicalVersion = CURRENT_CANONICAL_VERSION - 1;
    rmSync(canonicalPath(old));
    const rowsBefore = structuredClone([...db.files.values()]);

    for (const argv of [['--dry-run', '--verify', '--repair'], ['--verify', '--repair']]) {
      const { lines, code } = await run(...argv);
      expect(lines[0]).toMatchObject({ documentFileId: 'b-old', status: 'not_reproducible', found: 'missing' });
      expect(lines.at(-1)).toMatchObject({ not_reproducible: 1 });
      expect(code).toBe(1);
    }
    expect(() => readFileSync(canonicalPath(old))).toThrow();
    expect([...db.files.values()]).toEqual(rowsBefore);
    expect(db.writes).toBe(0);
    expect(vi.mocked(runPdfJob)).not.toHaveBeenCalled();
  });

  it('--repair writes nothing when the original no longer gives the same copy', async () => {
    const changed = await settled('c-changed', 'Changed');
    writeFileSync(canonicalPath(changed), Buffer.from('%PDF-1.7\nother bytes'));
    // The original itself was replaced on disk.
    writeFileSync(join(uploadsDir, changed.storagePath as string), await pages(1, 'Something else'));

    const { lines, code } = await run('--verify', '--repair');

    expect(lines[0]).toMatchObject({ status: 'repair_mismatch', found: 'mismatch' });
    expect(readFileSync(canonicalPath(changed)).toString()).toBe('%PDF-1.7\nother bytes');
    expect(code).toBe(1);
  });

  it('refuses --repair without --verify, and --verify with the clearing flags', async () => {
    for (const argv of [['--repair'], ['--verify', '--retry-refused'], ['--verify', '--recanonicalize']]) {
      const err: string[] = [];
      expect(await main(argv, { stdout: () => undefined, stderr: (l) => err.push(l) })).toBe(2);
      expect(err.join('')).toContain('--verify');
    }
  });
});
