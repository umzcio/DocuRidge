import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Storage bounds and reclaiming, against Postgres and a real directory tree:
 * an organisation's budget at upload, attachment and send, the volume's
 * reserve, the seal never refused for a budget, and the space of deleted
 * drafts, unnamed files and (under the retention rule) closed envelopes
 * given back, never a file a live row names.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/storage-quota.integration.test.ts
 *
 * Every run makes organisations of its own; the rows stay behind.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  return url;
});

const dirs = vi.hoisted(() => ({ root: '' }));
vi.mock('./env', () => ({
  getEnv: () => ({
    UPLOADS_DIR: join(dirs.root, 'uploads'),
    SEALED_DIR: join(dirs.root, 'sealed'),
    ATTACHMENTS_DIR: join(dirs.root, 'attachments'),
    MAX_ATTACHMENT_BYTES: 10 * 1024 * 1024,
  }),
}));
vi.mock('./logger', () => {
  const quiet = () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
  return { getLogger: quiet, childLogger: quiet };
});

import { prisma } from './prisma';
import {
  AttachmentValidationError,
  UploadValidationError,
  saveUploadedPdf,
  stageRecipientAttachment,
  stageSealedPdf,
  type PreparedUpload,
} from './storage';
import {
  SEALED_FILE_OVERHEAD_BYTES,
  SEALED_PAGE_OVERHEAD_BYTES,
  assertBulkSendFits,
  pendingSealBytesByOrg,
  StorageFullError,
  admitEnvelopeSend,
  orgStoredBytes,
  resetStorageQuotaState,
  storageReadiness,
  volumeFreeBytes,
} from './storage-quota';
import { clearStoredPathPins } from './storage-pins';
import { purgeOrgStorage, reclaimDeletedEnvelopes, storageUsage, sweepStorage } from './storage-reclaim';
import { main as adminMain } from './ops/storage-admin';

const KiB = 1024;
const run = randomUUID().slice(0, 8);
let userId = '';
let orgSeq = 0;

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** A prepared upload of `bytes` random bytes whose canonical copy is as large: what storePrepared stores. */
function prepared(bytes: number): PreparedUpload {
  const buffer = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(bytes)]);
  const canonical = new Uint8Array(Buffer.concat([Buffer.from('%PDF-1.7 canonical\n'), randomBytes(bytes)]));
  return {
    buffer,
    canonical: { bytes: canonical, sha256: sha(canonical), pageCount: 1, sealCost: { pages: 1, objects: 10, bytes: canonical.byteLength } },
    release() {},
  };
}

async function newOrg(): Promise<string> {
  const org = await prisma.organisation.create({ data: { name: `quota ${run} ${++orgSeq}`, slug: `quota-${run}-${orgSeq}` } });
  return org.id;
}

/** Store an upload for `orgId` and give it a row, as addEnvelopeFile does. */
async function storedDocument(orgId: string, bytes: number, opts: { costBytes?: number } = {}) {
  const prep = prepared(bytes);
  const stored = await saveUploadedPdf({ orgId, buffer: prep.buffer, declaredMime: 'application/pdf', prepared: prep });
  return prisma.documentFile.create({
    data: {
      orgId,
      storagePath: stored.relativePath,
      mimeType: 'application/pdf',
      sizeBytes: stored.sizeBytes,
      sha256: stored.sha256,
      canonicalStoragePath: stored.canonical.relativePath,
      canonicalSha256: stored.canonical.sha256,
      canonicalVersion: 7,
      canonicalPageCount: 1,
      canonicalSealCost: { pages: 1, objects: 10, bytes: opts.costBytes ?? prep.canonical.bytes.byteLength },
    },
  });
}

async function envelopeWith(orgId: string, documentFileIds: string[], data: Record<string, unknown> = {}) {
  const env = await prisma.envelope.create({
    data: { orgId, createdById: userId, type: 'DOCUMENT', title: `quota ${run}`, ...data },
  });
  for (const [i, documentFileId] of documentFileIds.entries()) {
    await prisma.envelopeItem.create({ data: { envelopeId: env.id, documentFileId, order: i + 1, title: `doc ${i}` } });
  }
  return env;
}

const filesOf = (orgId: string) => {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${rel}${e.name}/`);
      else out.push(`${rel}${e.name}`);
    }
  };
  for (const root of ['uploads', 'sealed', 'attachments']) walk(join(dirs.root, root, orgId), `${root}/`);
  return out.sort();
};

describe.skipIf(!TEST_DATABASE_URL)('storage bounds and reclaiming, against Postgres', () => {
  beforeAll(async () => {
    const user = await prisma.user.create({ data: { email: `quota-${run}@example.com`, name: 'Quota' } });
    userId = user.id;
  });
  beforeEach(() => {
    dirs.root = mkdtempSync(join(tmpdir(), 'docuridge-quota-'));
    resetStorageQuotaState();
    clearStoredPathPins();
    // A volume with room to spare: the reserve is under test on its own.
    vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', '0');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dirs.root, { recursive: true, force: true });
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe("an organisation's budget", () => {
    it('refuses distinct Saves at the budget, before writing, while another organisation still stores', async () => {
      vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(100 * KiB));
      const a = await newOrg();
      const b = await newOrg();
      // Each Save stores about 2 x 20 KiB (the upload and its canonical copy).
      let saved = 0;
      let refusal: unknown;
      for (let i = 0; i < 10 && !refusal; i++) {
        try {
          await storedDocument(a, 20 * KiB);
          saved++;
        } catch (err) {
          refusal = err;
        }
      }
      expect(saved).toBe(2);
      expect(refusal).toBeInstanceOf(UploadValidationError);
      expect((refusal as UploadValidationError).code).toBe('storage_full');
      expect((refusal as Error).message).toMatch(/used its storage allowance/);
      // Nothing of the refused Save was written.
      expect(filesOf(a)).toHaveLength(4);
      expect(await orgStoredBytes(a, { fresh: true })).toBeLessThanOrEqual(100 * KiB);
      // The other organisation is not held to the first one's use.
      await expect(storedDocument(b, 20 * KiB)).resolves.toBeTruthy();
    });

    it('stores the same bytes again for nothing: a file already there is not counted twice', async () => {
      vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(50 * KiB));
      const a = await newOrg();
      const prep = prepared(20 * KiB);
      for (let i = 0; i < 5; i++) {
        await expect(saveUploadedPdf({ orgId: a, buffer: prep.buffer, declaredMime: 'application/pdf', prepared: prep })).resolves.toBeTruthy();
      }
    });

    it('refuses an attachment past the budget, with a message for the signer', async () => {
      vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(64 * KiB));
      const a = await newOrg();
      const attach = (bytes: number) =>
        stageRecipientAttachment({ orgId: a, buffer: randomBytes(bytes), filename: 'scan.pdf', declaredMime: 'application/pdf' });
      const first = await attach(40 * KiB);
      await first.commit();
      const err = await attach(40 * KiB).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AttachmentValidationError);
      expect((err as AttachmentValidationError).code).toBe('storage_full');
      expect(filesOf(a)).toHaveLength(1);
    });

    it('counts a sent envelope by the sealed file it will have, refuses the send that would pass the budget, and never the seal', async () => {
      vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(2 * 1024 * KiB));
      const a = await newOrg();
      const b = await newOrg();
      // A template whose one document seals to about 600 KiB, stored once (a few KiB).
      const doc = await storedDocument(a, 4 * KiB, { costBytes: 600 * KiB - SEALED_FILE_OVERHEAD_BYTES });
      const sends: string[] = [];
      let refusal: unknown;
      // Instantiate and send, again and again: each is counted at its sealed size.
      for (let i = 0; i < 10 && !refusal; i++) {
        const env = await envelopeWith(a, [doc.id]);
        try {
          const done = await admitEnvelopeSend(a, env.id);
          await prisma.envelope.update({ where: { id: env.id }, data: { status: 'SENT', sentAt: new Date() } });
          done();
          sends.push(env.id);
        } catch (err) {
          refusal = err;
        }
      }
      expect(sends).toHaveLength(3);
      expect(refusal).toBeInstanceOf(StorageFullError);
      expect((refusal as StorageFullError).reason).toBe('org_quota');
      // Every envelope that was sent can still be sealed: its file is written
      // whatever the budget says.
      for (const envelopeId of sends) {
        const staged = await stageSealedPdf({ orgId: a, envelopeId, buffer: Buffer.concat([Buffer.from('%PDF-'), randomBytes(600 * KiB)]) });
        await staged.commit();
        const file = await prisma.documentFile.create({
          data: { orgId: a, storagePath: staged.relativePath, mimeType: 'application/pdf', sizeBytes: staged.sizeBytes, sha256: staged.sha256 },
        });
        await prisma.envelope.update({ where: { id: envelopeId }, data: { status: 'COMPLETED', completedAt: new Date() } });
        await prisma.sealedDocument.create({
          data: { envelopeId, documentFileId: file.id, manifestJson: {}, chainHeadHash: '0'.repeat(64) },
        });
      }
      // Sealed, they are held on disk instead of awaiting: still no room for another.
      const next = await envelopeWith(a, [doc.id]);
      resetStorageQuotaState();
      await expect(admitEnvelopeSend(a, next.id)).rejects.toBeInstanceOf(StorageFullError);
      // Another organisation sends as before.
      const theirs = await storedDocument(b, 4 * KiB);
      const env = await envelopeWith(b, [theirs.id]);
      await expect(admitEnvelopeSend(b, env.id)).resolves.toBeTypeOf('function');
    });

    it('stops counting an envelope that can no longer be sealed: voided, declined, expired or deleted', async () => {
      vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(1100 * KiB));
      const a = await newOrg();
      const doc = await storedDocument(a, 4 * KiB, { costBytes: 500 * KiB - SEALED_FILE_OVERHEAD_BYTES });
      const sent = await envelopeWith(a, [doc.id], { status: 'IN_PROGRESS', sentAt: new Date() });
      await envelopeWith(a, [doc.id], { status: 'SENT', sentAt: new Date() });
      const draft = await envelopeWith(a, [doc.id]);
      await expect(admitEnvelopeSend(a, draft.id)).rejects.toBeInstanceOf(StorageFullError);
      await prisma.envelope.update({ where: { id: sent.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
      await expect(admitEnvelopeSend(a, draft.id)).resolves.toBeTypeOf('function');
    });

    it('holds sends at once to the budget between them', async () => {
      vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(1100 * KiB));
      const a = await newOrg();
      const doc = await storedDocument(a, 4 * KiB, { costBytes: 500 * KiB - SEALED_FILE_OVERHEAD_BYTES });
      const drafts = await Promise.all([1, 2, 3, 4].map(() => envelopeWith(a, [doc.id])));
      const results = await Promise.allSettled(drafts.map((d) => admitEnvelopeSend(a, d.id)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    });

    it('counts an envelope awaiting its seal at its documents and a measured overhead, not a fixed megabyte', async () => {
      const a = await newOrg();
      const doc = await storedDocument(a, 4 * KiB, { costBytes: 4 * 1024 * KiB });
      await envelopeWith(a, [doc.id], { status: 'SENT', sentAt: new Date() });
      const pending = (await pendingSealBytesByOrg(a)).get(a)!;
      expect(pending).toBe(4 * 1024 * KiB + SEALED_FILE_OVERHEAD_BYTES + SEALED_PAGE_OVERHEAD_BYTES);
      expect(pending - 4 * 1024 * KiB).toBeLessThan(100 * KiB);
    });

    it('a bulk send is judged whole when it is made: 200 rows of a 4 MB template fit the default budget, and not a small one', async () => {
      const a = await newOrg();
      const doc = await storedDocument(a, 4 * KiB, { costBytes: 4 * 1024 * KiB });
      const template = await envelopeWith(a, [doc.id], { type: 'TEMPLATE' });
      await expect(assertBulkSendFits(a, template.id, 200)).resolves.toBeUndefined();
      vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(500 * 1024 * KiB));
      const err = await assertBulkSendFits(a, template.id, 200).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageFullError);
      expect((err as StorageFullError).sizes!.needBytes).toBe(200 * (4 * 1024 * KiB + SEALED_FILE_OVERHEAD_BYTES + SEALED_PAGE_OVERHEAD_BYTES));
      expect((err as StorageFullError).sizes!.leftBytes).toBeLessThan(500 * 1024 * KiB);
      await expect(assertBulkSendFits(a, template.id, 100)).resolves.toBeUndefined();
    });

    it('takes a budget set apart for an organisation by its slug, 0 refusing everything', async () => {
      const a = await newOrg();
      vi.stubEnv('STORAGE_ORG_QUOTAS', `quota-${run}-${orgSeq}=0`);
      await expect(storedDocument(a, 1 * KiB)).rejects.toMatchObject({ code: 'storage_full' });
    });
  });

  describe("the volume's reserve", () => {
    it('refuses an upload under the reserve before writing, lets a seal use half of it, and readiness says low', async () => {
      const a = await newOrg();
      const free = (await volumeFreeBytes())!;
      expect(free).toBeGreaterThan(0);
      // Under the reserve, above half of it.
      vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', String(Math.floor(free * 1.5)));
      const err = await storedDocument(a, 4 * KiB).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'storage_full', message: expect.stringMatching(/short of storage space/) });
      expect(filesOf(a)).toEqual([]);
      expect((await storageReadiness()).status).toBe('low');
      const env = await envelopeWith(a, []);
      const staged = await stageSealedPdf({ orgId: a, envelopeId: env.id, buffer: Buffer.from('%PDF-sealed') });
      await staged.discard();
      // Under half the reserve, nothing is written, a seal included.
      vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', String(Math.floor(free * 3)));
      await expect(stageSealedPdf({ orgId: a, envelopeId: env.id, buffer: Buffer.from('%PDF-sealed') })).rejects.toBeInstanceOf(StorageFullError);
      vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', '0');
      expect((await storageReadiness()).status).toBe('ok');
    });
  });

  describe('reclaiming', () => {
    it('deleting a draft removes its own documents and lowers the count, and keeps what another row names', async () => {
      const a = await newOrg();
      const unique = await storedDocument(a, 30 * KiB);
      const shared = await storedDocument(a, 30 * KiB);
      const draft = await envelopeWith(a, [unique.id, shared.id]);
      await envelopeWith(a, [shared.id]);
      // Deleted at once after the upload: its own upload's pin protects nothing.
      const before = await orgStoredBytes(a, { fresh: true });

      await prisma.envelope.update({ where: { id: draft.id }, data: { deletedAt: new Date() } });
      const report = await reclaimDeletedEnvelopes(a, [draft.id]);

      expect(report).toMatchObject({ rows: 1, files: 2 });
      expect(existsSync(join(dirs.root, 'uploads', unique.storagePath))).toBe(false);
      expect(existsSync(join(dirs.root, 'uploads', unique.canonicalStoragePath!))).toBe(false);
      expect(existsSync(join(dirs.root, 'uploads', shared.storagePath))).toBe(true);
      expect((await prisma.documentFile.findUnique({ where: { id: unique.id } }))!.deletedAt).not.toBeNull();
      expect((await prisma.documentFile.findUnique({ where: { id: shared.id } }))!.deletedAt).toBeNull();
      // Counted at once, and so measured.
      expect(await orgStoredBytes(a)).toBeLessThanOrEqual(before - 60 * KiB);
      expect(await orgStoredBytes(a, { fresh: true })).toBeLessThanOrEqual(before - 60 * KiB);
    });

    it('keeps the files of the same bytes uploaded again, by a new row or one a request is about to make', async () => {
      const a = await newOrg();
      const prep = prepared(10 * KiB);
      const save = () => saveUploadedPdf({ orgId: a, buffer: prep.buffer, declaredMime: 'application/pdf', prepared: prep });
      const stored = await save();
      const row = (paths: typeof stored) =>
        prisma.documentFile.create({
          data: {
            orgId: a, storagePath: paths.relativePath, mimeType: 'application/pdf', sizeBytes: paths.sizeBytes, sha256: paths.sha256,
            canonicalStoragePath: paths.canonical.relativePath, canonicalSha256: paths.canonical.sha256,
          },
        });
      const draft = await envelopeWith(a, [(await row(stored)).id]);
      await new Promise((r) => setTimeout(r, 20));
      // Another upload of the same bytes has stored them for a row it has not made yet.
      const again = await save();
      await prisma.envelope.update({ where: { id: draft.id }, data: { deletedAt: new Date() } });
      expect(await reclaimDeletedEnvelopes(a, [draft.id])).toMatchObject({ rows: 1, files: 0, kept: 2 });
      expect(existsSync(join(dirs.root, 'uploads', stored.relativePath))).toBe(true);
      // Its row made, the files are named by a row that is not dead.
      const second = await envelopeWith(a, [(await row(again)).id]);
      clearStoredPathPins();
      expect(await reclaimDeletedEnvelopes(a, [draft.id])).toMatchObject({ rows: 0, files: 0 });
      expect(existsSync(join(dirs.root, 'uploads', again.canonical.relativePath))).toBe(true);
      expect(second.deletedAt).toBeNull();
    });

    it('never reclaims what a sent envelope holds: a deleted template whose envelopes are out', async () => {
      const a = await newOrg();
      const doc = await storedDocument(a, 10 * KiB);
      const template = await envelopeWith(a, [doc.id], { type: 'TEMPLATE' });
      await envelopeWith(a, [doc.id], { status: 'SENT', sentAt: new Date(), templateOriginId: template.id });
      await prisma.envelope.update({ where: { id: template.id }, data: { deletedAt: new Date() } });
      expect(await reclaimDeletedEnvelopes(a, [template.id])).toMatchObject({ rows: 0, files: 0 });
      expect(existsSync(join(dirs.root, 'uploads', doc.storagePath))).toBe(true);
    });

    it('the sweep removes files no row names once a day old, leaves young ones, and changes nothing without --apply', async () => {
      const a = await newOrg();
      const kept = await storedDocument(a, 5 * KiB);
      await envelopeWith(a, [kept.id]);
      const dir = join(dirs.root, 'uploads', a);
      writeFileSync(join(dir, `${'a'.repeat(64)}.pdf`), randomBytes(3 * KiB));
      writeFileSync(join(dir, `${'b'.repeat(64)}.pdf`), randomBytes(3 * KiB));
      mkdirSync(join(dirs.root, 'sealed', a), { recursive: true });
      writeFileSync(join(dirs.root, 'sealed', a, '.env1.x.pdf.partial'), randomBytes(KiB));
      const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      utimesSync(join(dir, `${'a'.repeat(64)}.pdf`), old, old);
      utimesSync(join(dirs.root, 'sealed', a, '.env1.x.pdf.partial'), old, old);

      const dry = (await sweepStorage({ apply: false, orgId: a })).get(a)!;
      expect(dry).toMatchObject({ unnamedFiles: 2, unnamedBytes: 4 * KiB });
      expect(filesOf(a)).toHaveLength(5);

      const done = (await sweepStorage({ apply: true, orgId: a })).get(a)!;
      expect(done).toMatchObject({ unnamedFiles: 2 });
      expect(filesOf(a)).toEqual(
        [`uploads/${kept.storagePath.split('/')[1]}`, `uploads/canonical/${kept.canonicalStoragePath!.split('/')[2]}`, `uploads/${'b'.repeat(64)}.pdf`].sort(),
      );
    });

    it('under the retention rule, gives back what only envelopes closed that long ago hold, and keeps their rows and events', async () => {
      const a = await newOrg();
      const doc = await storedDocument(a, 8 * KiB);
      const longAgo = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
      const voided = await envelopeWith(a, [doc.id], { status: 'VOIDED', sentAt: longAgo, voidedAt: longAgo });
      const recent = await storedDocument(a, 8 * KiB);
      await envelopeWith(a, [recent.id], { status: 'DECLINED', sentAt: new Date(), declinedAt: new Date() });
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      for (const p of [doc.storagePath, doc.canonicalStoragePath!, recent.storagePath, recent.canonicalStoragePath!]) {
        utimesSync(join(dirs.root, 'uploads', p), old, old);
      }

      // No rule: closed envelopes keep their documents.
      expect((await sweepStorage({ apply: true, orgId: a })).get(a)).toMatchObject({ rows: 0, files: 0 });
      const swept = (await sweepStorage({ apply: true, orgId: a, closedOlderThanDays: 90 })).get(a)!;
      expect(swept).toMatchObject({ rows: 1, files: 2 });
      expect(existsSync(join(dirs.root, 'uploads', doc.storagePath))).toBe(false);
      expect(existsSync(join(dirs.root, 'uploads', recent.storagePath))).toBe(true);
      expect(await prisma.envelope.findUnique({ where: { id: voided.id } })).toMatchObject({ status: 'VOIDED' });
    });

    it('the operator tool: usage, a dry-run sweep and purge-org, and refuses arguments it cannot read', async () => {
      const a = await newOrg();
      const slug = `quota-${run}-${orgSeq}`;
      await storedDocument(a, 10 * KiB);
      const lines: string[] = [];
      const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
      expect(await adminMain(['usage'], io)).toBe(0);
      expect(lines.some((l) => l.startsWith(`${slug}  ${a}  `))).toBe(true);
      expect(lines.at(-1)).toMatch(/^volume: .* free; reserve .*; awaiting seals /);
      lines.length = 0;
      expect(await adminMain(['sweep', '--org', slug], io)).toBe(0);
      expect(lines.at(-1)).toMatch(/would remove .* \(dry run: add --apply\)/);
      expect(await adminMain(['purge-org', slug], io)).toBe(0);
      expect(lines.at(-1)).toMatch(/would remove .*dry run/);
      expect(filesOf(a)).toHaveLength(2);
      for (const bad of [[], ['sweep', '--closed-older-than-days'], ['sweep', '--closed-older-than-days', 'x'], ['purge-org'], ['sweep', '--org', 'nobody-here']]) {
        expect(await adminMain(bad, io), bad.join(' ')).toBe(2);
      }
    });

    it('shows what each organisation holds, and purges an abusive one', async () => {
      const a = await newOrg();
      const doc = await storedDocument(a, 20 * KiB);
      await envelopeWith(a, [doc.id], { type: 'TEMPLATE', publicFormEnabled: true, publicFormToken: randomUUID() });
      await envelopeWith(a, [doc.id], { status: 'SENT', sentAt: new Date() });
      const usage = await storageUsage();
      const mine = usage.orgs.find((o) => o.orgId === a)!;
      expect(mine.storedBytes).toBeGreaterThanOrEqual(40 * KiB);
      expect(mine.pendingSealBytes).toBeGreaterThan(SEALED_FILE_OVERHEAD_BYTES);

      expect(await purgeOrgStorage(`quota-${run}-${orgSeq}`, { apply: false })).toMatchObject({ orgId: a, rows: 1, publicForms: 1 });
      expect(filesOf(a).length).toBeGreaterThan(0);
      await purgeOrgStorage(a, { apply: true });
      expect(filesOf(a)).toEqual([]);
      expect(await prisma.envelope.count({ where: { orgId: a, publicFormEnabled: true } })).toBe(0);
      expect(await prisma.documentFile.count({ where: { orgId: a, deletedAt: null } })).toBe(0);
    });
  });
});
