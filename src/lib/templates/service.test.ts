import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { font, textPdf } from '../flatten/__fixtures__/flatten-pdfs';

const mocks = vi.hoisted(() => ({
  uploadsDir: '',
  template: null as unknown as Record<string, unknown>,
  rows: new Map<string, Record<string, unknown>>(),
  transaction: vi.fn(),
  findTemplate: vi.fn(),
}));

vi.mock('../prisma', () => ({
  prisma: {
    envelope: { findFirst: async () => { mocks.findTemplate(); return mocks.template; } },
    documentFile: {
      findUnique: async ({ where }: { where: { id: string } }) => structuredClone(mocks.rows.get(where.id) ?? null),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = mocks.rows.get(where.id as string);
        if (!row || !Object.entries(where).every(([k, v]) => row[k] === v)) return { count: 0 };
        Object.assign(row, structuredClone(data));
        return { count: 1 };
      },
    },
    $transaction: mocks.transaction,
  },
}));
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: mocks.uploadsDir }) }));
vi.mock('../audit/envelope', () => ({ recordEnvelopeEvent: vi.fn() }));

import { instantiateTemplate, templateSnapshot } from './service';
import { DEFAULT_ENVELOPE_MAX_FIELDS } from '../envelopes/field-caps';
import { EnvelopeNotSealableError } from '../pdf/envelope-seal-check';

const ctx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.uploadsDir ||= mkdtempSync(join(tmpdir(), 'docuridge-template-test-'));
  mocks.rows.clear();
});

afterAll(() => {
  rmSync(mocks.uploadsDir, { recursive: true, force: true });
});

describe('instantiateTemplate', () => {
  it('instantiating a template whose document the flattener refuses is refused before any envelope is sent', async () => {
    // A template document stored before canonical copies existed, whose text is in a font it does not embed.
    const bytes = textPdf(font('Calibri'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    mkdirSync(join(mocks.uploadsDir, 'org1'), { recursive: true });
    writeFileSync(join(mocks.uploadsDir, 'org1', `${hash}.pdf`), bytes);
    mocks.rows.set('df1', {
      id: 'df1', orgId: 'org1', storagePath: `org1/${hash}.pdf`,
      canonicalStoragePath: null, canonicalSha256: null, canonicalVersion: null,
      canonicalPageCount: null, canonicalSealCost: null, canonicalRefusal: null,
    });
    mocks.template = {
      id: 'tpl1', orgId: 'org1', type: 'TEMPLATE', title: 'Contract template',
      items: [{ id: 'i1', order: 1, title: 'Contract.pdf', pageCount: 1, documentFileId: 'df1' }],
      recipients: [], fields: [],
    };

    const err = await instantiateTemplate({ ctx, templateId: 'tpl1', roleMappings: {} }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EnvelopeNotSealableError);
    expect((err as Error).message).toMatch(/^"Contract\.pdf" can't be sent: This PDF uses a font it does not include/);
    expect(mocks.rows.get('df1')!.canonicalRefusal).toBe('unembedded_font');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe('templateSnapshot', () => {
  /** A template at the caps: 25 documents, 100 roles, 2,000 fields each with a 2,000-character default. */
  function fullTemplate(defaultValue: string) {
    return {
      id: 'c'.repeat(25),
      items: Array.from({ length: 25 }, (_, i) => ({
        id: `item-${i}`, order: i, title: `${'T'.repeat(200)}.pdf`, pageCount: 2000, documentFileId: `file-${i}`,
      })),
      recipients: Array.from({ length: 100 }, (_, i) => ({
        id: `role-${i}`, roleLabel: 'R'.repeat(200), signingOrder: i + 1, recipientRole: 'SIGNER',
      })),
      fields: Array.from({ length: DEFAULT_ENVELOPE_MAX_FIELDS }, (_, i) => ({
        id: `field-${i}`, envelopeItemId: `item-${i % 25}`, recipientId: `role-${i % 100}`, type: 'TEXT', page: 1,
        x: 0.123456, y: 0.654321, w: 0.1, h: 0.05, required: true, defaultValue,
      })),
    };
  }

  it('stays under 400 bytes for a template at the field and default-value caps', () => {
    const snapshot = templateSnapshot(fullTemplate('d'.repeat(2000)), new Date('2026-12-06T00:00:00Z'));
    expect(JSON.stringify(snapshot).length).toBeLessThan(400);
    expect(snapshot).toMatchObject({
      version: 2, templateId: 'c'.repeat(25), capturedAt: '2026-12-06T00:00:00.000Z',
      itemCount: 25, recipientCount: 100, fieldCount: DEFAULT_ENVELOPE_MAX_FIELDS,
    });
    expect(snapshot.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('still tells templates apart: any change to a field gives another digest, the same template the same one', () => {
    const at = new Date('2026-12-06T00:00:00Z');
    const a = templateSnapshot(fullTemplate('one'), at).sha256;
    expect(templateSnapshot(fullTemplate('one'), at).sha256).toBe(a);
    expect(templateSnapshot(fullTemplate('two'), at).sha256).not.toBe(a);
  });
});

describe('instantiateTemplate holds the names and addresses it stores, whoever calls it', () => {
  const role = (name: string, email: string) => ({ ctx, templateId: 'tpl1', roleMappings: { r1: { name, email } } });

  it('refuses an over-long or multi-line name or address before reading the template', async () => {
    mocks.template = { id: 'tpl1', orgId: 'org1', type: 'TEMPLATE', title: 'T', items: [], recipients: [], fields: [] };
    const cases = [
      role('Bob', `${'b'.repeat(309)}@example.com`),
      role('Bob', `${'b'.repeat(4 * 1024 * 1024)}@example.com`),
      role('B'.repeat(121), 'bob@example.com'),
      role('Bob\nSmith', 'bob@example.com'),
      role('Bob', 'bob@example.com\nbcc@example.com'),
    ];
    for (const args of cases) {
      const err = await instantiateTemplate(args).catch((e: unknown) => e);
      expect((err as Error).message).toMatch(/at most 120 characters and an email address at most 320/);
      expect((err as Error).message).not.toContain('example.com');
    }
    expect(mocks.findTemplate).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('takes the longest name and address allowed', async () => {
    mocks.template = { id: 'tpl1', orgId: 'org1', type: 'TEMPLATE', title: 'T', items: [], recipients: [], fields: [] };
    mocks.transaction.mockResolvedValue({ id: 'env1' });
    const email = `${'b'.repeat(308)}@example.com`;
    expect(email).toHaveLength(320);
    await expect(instantiateTemplate(role('B'.repeat(120), email))).resolves.toEqual({ envelopeId: 'env1' });
    expect(mocks.findTemplate).toHaveBeenCalledOnce();
  });
});
