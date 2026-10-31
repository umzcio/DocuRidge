import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const attachmentsDir = mkdtempSync(join(tmpdir(), 'docuridge-attachments-test-'));

vi.mock('./env', () => ({
  getEnv: () => ({ ATTACHMENTS_DIR: attachmentsDir, MAX_ATTACHMENT_BYTES: 1024 }),
}));

const { MAX_ATTACHMENT_FILENAME_LENGTH, attachmentFilename, stageRecipientAttachment } = await import('./storage');

const orgDir = join(attachmentsDir, 'org1');
const stage = (content: string) => stageRecipientAttachment({
  orgId: 'org1', buffer: Buffer.from(content), filename: 'proof.pdf', declaredMime: 'application/pdf',
});

beforeEach(() => rmSync(orgDir, { recursive: true, force: true }));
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
