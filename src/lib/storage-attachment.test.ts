import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const attachmentsDir = mkdtempSync(join(tmpdir(), 'docuridge-attachments-test-'));

vi.mock('./env', () => ({
  getEnv: () => ({ ATTACHMENTS_DIR: attachmentsDir, MAX_ATTACHMENT_BYTES: 1024 }),
}));

// The database behind attachRecipientFile, for the files-on-disk tests below:
// one FieldAttachment row per field, and the upload events. Locks are no-ops
// here (audited-transitions.test.ts covers their ordering).
const db = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  uploads: [] as Array<{ fieldId: string }>,
}));
vi.mock('./prisma', () => ({
  prisma: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      $executeRaw: async () => 0,
      fieldAttachment: {
        count: async ({ where }: { where: { storagePath: string } }) =>
          [...db.rows.values()].filter((r) => r.storagePath === where.storagePath).length,
      },
    }),
  },
}));
vi.mock('./audit/envelope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./audit/envelope')>()),
  commitWithEnvelopeEvents: async (
    _envelopeId: string,
    fn: (tx: unknown, record: (e: { data: { fieldId: string } }) => Promise<void>) => Promise<unknown>,
  ) => fn({
    $executeRaw: async () => 0,
    recipient: { updateMany: async () => ({ count: 1 }), findUnique: async () => ({ name: 'Alice', email: 'alice@example.com' }) },
    envelope: { updateMany: async () => ({ count: 1 }) },
    field: { findFirst: async ({ where }: { where: { id: string } }) => ({ id: where.id }) },
    auditEvent: {
      // The recipient was never reassigned or replaced.
      findFirst: async () => null,
      count: async ({ where }: { where: { data: { equals: string } } }) =>
        db.uploads.filter((e) => e.fieldId === where.data.equals).length,
    },
    fieldAttachment: {
      findUnique: async ({ where }: { where: { fieldId: string } }) => db.rows.get(where.fieldId) ?? null,
      upsert: async ({ where, update, create }: {
        where: { fieldId: string }; update: Record<string, unknown>; create: Record<string, unknown>;
      }) => {
        const prev = db.rows.get(where.fieldId);
        db.rows.set(where.fieldId, prev ? { ...prev, ...update } : create);
      },
    },
  }, async (e) => { db.uploads.push(e.data); }),
}));

const {
  MAX_ATTACHMENT_FILENAME_LENGTH,
  attachmentFilename,
  removeAttachmentFile,
  stageRecipientAttachment,
} = await import('./storage');
const { attachRecipientFile } = await import('./envelopes/lifecycle');

const orgDir = join(attachmentsDir, 'org1');
const stage = (content: string) => stageRecipientAttachment({
  orgId: 'org1', buffer: Buffer.from(content), filename: 'proof.pdf', declaredMime: 'application/pdf',
});

beforeEach(() => {
  rmSync(orgDir, { recursive: true, force: true });
  db.rows.clear();
  db.uploads.length = 0;
});
afterAll(() => rmSync(attachmentsDir, { recursive: true, force: true }));

describe('stageRecipientAttachment', () => {
  it('makes nothing visible at the content-addressed path until commit', async () => {
    const staged = await stage('%PDF-one');
    const finalPath = join(attachmentsDir, staged.relativePath);
    expect(staged.relativePath).toMatch(/^org1\/[0-9a-f]{64}\.pdf$/);
    expect(existsSync(finalPath)).toBe(false);

    await staged.commit();
    await staged.discard();

    expect(readFileSync(finalPath).toString()).toBe('%PDF-one');
    expect(readdirSync(orgDir)).toEqual([staged.relativePath.split('/')[1]]);
  });

  it('records a filename without control characters (the sealed audit page draws it)', async () => {
    const staged = await stageRecipientAttachment({
      orgId: 'org1', buffer: Buffer.from('%PDF-name'), filename: 'scan\t1\u0085\u0090\u007f\n.pdf', declaredMime: 'application/pdf',
    });
    expect(staged.filename).toBe('scan_1____.pdf');
    expect(staged.relativePath).toMatch(/\.pdf$/);
    await staged.discard();
  });

  it('holds a long filename to MAX_ATTACHMENT_FILENAME_LENGTH, keeping its start and extension, with runs of spaces collapsed', async () => {
    // The signer's name for the file is drawn on the sealed audit page ahead
    // of the size, hash and uploader DocuRidge recorded.
    const fake = `invoice.pdf  512 KB  sha256:000000000000...  by Mallory${' '.repeat(100)}`;
    const staged = await stageRecipientAttachment({
      orgId: 'org1', buffer: Buffer.from('%PDF-long'), filename: `${fake}${'x'.repeat(1000)}.pdf`, declaredMime: 'application/pdf',
    });
    expect(Array.from(staged.filename)).toHaveLength(MAX_ATTACHMENT_FILENAME_LENGTH);
    expect(staged.filename.startsWith('invoice.pdf 512 KB sha256:000000000000... by Mallory xxx')).toBe(true);
    expect(staged.filename.endsWith('xxx....pdf')).toBe(true);
    expect(staged.filename).not.toMatch(/ {2}/);
    expect(staged.relativePath).toMatch(/\.pdf$/);
    await staged.discard();
  });

  it('keeps an ordinary filename as it is', () => {
    expect(attachmentFilename('Signed lease (final).pdf')).toBe('Signed lease (final).pdf');
    const exact = `${'a'.repeat(MAX_ATTACHMENT_FILENAME_LENGTH - 4)}.pdf`;
    expect(attachmentFilename(exact)).toBe(exact);
    // Counted in characters, and an astral character is never split.
    const emoji = attachmentFilename(`${'\u{1F600}'.repeat(200)}.png`);
    expect(Array.from(emoji)).toHaveLength(MAX_ATTACHMENT_FILENAME_LENGTH);
    expect(emoji.endsWith('\u{1F600}....png')).toBe(true);
  });

  it('leaves no file behind when discarded', async () => {
    const staged = await stage('%PDF-two');
    await staged.discard();
    expect(readdirSync(orgDir)).toEqual([]);
  });

  it('keeps the file another attachment already committed at the same path', async () => {
    const first = await stage('%PDF-same');
    await first.commit();
    const second = await stage('%PDF-same');

    await second.discard();

    expect(existsSync(join(attachmentsDir, first.relativePath))).toBe(true);
    expect(readdirSync(orgDir)).toHaveLength(1);
  });
});

describe('removeAttachmentFile', () => {
  it('deletes a committed attachment, and ignores one already gone', async () => {
    const staged = await stage('%PDF-gone');
    await staged.commit();

    await removeAttachmentFile(staged.relativePath);
    await removeAttachmentFile(staged.relativePath);

    expect(readdirSync(orgDir)).toEqual([]);
  });

  it('refuses a path outside the attachments directory', async () => {
    await expect(removeAttachmentFile('../outside.pdf')).rejects.toThrow(/invalid attachment path/i);
  });

  it('lets an upload of the same bytes staged before the delete put the file back on commit', async () => {
    // The order the path lock allows: the cleanup deleted the file before
    // the upload, holding the lock, looked for it.
    const first = await stage('%PDF-again');
    await first.commit();
    const second = await stage('%PDF-again');

    await removeAttachmentFile(first.relativePath);
    await second.commit();

    expect(readFileSync(join(attachmentsDir, second.relativePath)).toString()).toBe('%PDF-again');
  });
});

describe('replacing a recipient attachment leaves no unreferenced file on disk', () => {
  async function upload(fieldId: string, content: string) {
    const file = await stage(content);
    try {
      return await attachRecipientFile({ envelopeId: 'env1', recipientId: 'r1', jti: 'j', fieldId, file });
    } finally {
      await file.discard();
    }
  }
  const pathOf = (fieldId: string) => String(db.rows.get(fieldId)!.storagePath).split('/')[1]!;

  it('keeps only the file the field references after many replacements', async () => {
    for (let i = 0; i < 5; i++) await expect(upload('fa', `%PDF-upload-${i}`)).resolves.toBe(true);

    expect(db.uploads).toHaveLength(5);
    expect(readdirSync(orgDir)).toEqual([pathOf('fa')]);
  });

  it('keeps a replaced file another field still references', async () => {
    await upload('fb', '%PDF-shared');
    await upload('fa', '%PDF-shared');

    await upload('fa', '%PDF-new');

    expect(readdirSync(orgDir).sort()).toEqual([pathOf('fa'), pathOf('fb')].sort());
  });

  it('keeps the file when the same bytes are uploaded again', async () => {
    await upload('fa', '%PDF-same');
    await upload('fa', '%PDF-same');

    expect(readdirSync(orgDir)).toEqual([pathOf('fa')]);
  });

  it('stops growing at the per-field cap', async () => {
    vi.stubEnv('ATTACHMENT_MAX_UPLOADS_PER_FIELD', '3');
    try {
      for (let i = 0; i < 3; i++) await upload('fa', `%PDF-capped-${i}`);
      await expect(upload('fa', '%PDF-capped-3')).rejects.toThrow(/at most 3 uploads/);

      expect(db.uploads).toHaveLength(3);
      expect(readdirSync(orgDir)).toEqual([pathOf('fa')]);
      expect(readFileSync(join(orgDir, pathOf('fa'))).toString()).toBe('%PDF-capped-2');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
