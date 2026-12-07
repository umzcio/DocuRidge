import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The storage bounds without a database (storage-quota.integration.test.ts
 * runs them against Postgres): the stand-in answers the two queries with the
 * bytes awaiting seals the test sets.
 */

const state = vi.hoisted(() => ({
  root: '',
  /** orgId -> bytes awaiting seals. */
  pending: new Map<string, number>(),
  /** Bytes one envelope's sealed file is counted at, overhead included. */
  estimate: 0,
  slugs: new Map<string, string>(),
}));
vi.mock('./env', () => ({
  getEnv: () => ({
    UPLOADS_DIR: join(state.root, 'uploads'),
    SEALED_DIR: join(state.root, 'sealed'),
    ATTACHMENTS_DIR: join(state.root, 'attachments'),
    MAX_ATTACHMENT_BYTES: 10 * 1024 * 1024,
  }),
}));
vi.mock('./logger', () => {
  const quiet = () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
  return { getLogger: quiet, childLogger: quiet };
});
vi.mock('./prisma', () => ({
  prisma: {
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      if (sql.includes('GROUP BY')) {
        const orgId = params[1] as string | undefined;
        return [...state.pending].filter(([id]) => !orgId || id === orgId).map(([id, bytes]) => ({ orgId: id, bytes: BigInt(bytes) }));
      }
      return [{ bytes: BigInt(state.estimate - 1024 * 1024) }];
    },
    organisation: { findUnique: async ({ where }: { where: { id: string } }) => ({ slug: state.slugs.get(where.id) ?? 'none' }) },
  },
}));

import { AttachmentValidationError, UploadValidationError, saveUploadedPdf, stageRecipientAttachment, stageSealedPdf, type PreparedUpload } from './storage';
import { StorageFullError, admitEnvelopeSend, orgStoredBytes, resetStorageQuotaState, storageReadiness, volumeFreeBytes } from './storage-quota';
import { orgQuotasProblem, parseOrgQuotas } from './storage-settings';

const KiB = 1024;

function prepared(bytes: number): PreparedUpload {
  const buffer = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(bytes)]);
  const canonical = new Uint8Array(Buffer.concat([Buffer.from('%PDF-1.7 c\n'), randomBytes(bytes)]));
  return {
    buffer,
    canonical: {
      bytes: canonical, sha256: createHash('sha256').update(canonical).digest('hex'), pageCount: 1,
      sealCost: { pages: 1, objects: 1, bytes: canonical.byteLength },
    },
    release() {},
  };
}
const save = (orgId: string, bytes: number) => {
  const prep = prepared(bytes);
  return saveUploadedPdf({ orgId, buffer: prep.buffer, declaredMime: 'application/pdf', prepared: prep });
};
const files = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [e.name])) : [];

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'docuridge-quota-unit-'));
  state.pending.clear();
  state.slugs.clear();
  resetStorageQuotaState();
  vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', '0');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(state.root, { recursive: true, force: true });
});

describe("an organisation's storage budget", () => {
  it('refuses a Save at the budget before writing anything, and not another organisation', async () => {
    vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(100 * KiB));
    await save('orga', 20 * KiB);
    await save('orga', 20 * KiB);
    const err = await save('orga', 20 * KiB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect(err).toMatchObject({ code: 'storage_full', message: expect.stringMatching(/used its storage allowance/) });
    expect(files(join(state.root, 'uploads', 'orga'))).toHaveLength(4);
    await expect(save('orgb', 20 * KiB)).resolves.toBeTruthy();
  });

  it('counts what awaits a seal against the budget of uploads too', async () => {
    vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(100 * KiB));
    state.pending.set('orga', 70 * KiB);
    // The figure awaiting seals is read once and kept a while; a send reads it afresh.
    await storageReadiness();
    await expect(save('orga', 20 * KiB)).rejects.toMatchObject({ code: 'storage_full' });
  });

  it('refuses an attachment past the budget with a message for the signer', async () => {
    vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(50 * KiB));
    const attach = () =>
      stageRecipientAttachment({ orgId: 'orga', buffer: randomBytes(30 * KiB), filename: 'a.pdf', declaredMime: 'application/pdf' });
    await (await attach()).commit();
    const err = await attach().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AttachmentValidationError);
    expect(err).toMatchObject({ code: 'storage_full' });
  });

  it('refuses a send whose sealed file would pass the budget, beside what awaits seals', async () => {
    vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', String(3 * 1024 * KiB - 1));
    state.estimate = 1024 * KiB;
    state.pending.set('orga', 2048 * KiB);
    const err = await admitEnvelopeSend('orga', 'env1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageFullError);
    expect(err).toMatchObject({ reason: 'org_quota' });
    state.pending.set('orga', 1024 * KiB);
    const release = await admitEnvelopeSend('orga', 'env1');
    // Until it is released, a second send at once sees the first one's room as taken.
    await expect(admitEnvelopeSend('orga', 'env2')).rejects.toBeInstanceOf(StorageFullError);
    release();
    await expect(admitEnvelopeSend('orga', 'env2')).resolves.toBeTypeOf('function');
  });

  it('never refuses a sealed file for the budget', async () => {
    vi.stubEnv('STORAGE_ORG_QUOTA_BYTES', '1');
    const staged = await stageSealedPdf({ orgId: 'orga', envelopeId: 'env1', buffer: Buffer.concat([Buffer.from('%PDF-'), randomBytes(64 * KiB)]) });
    await staged.commit();
    expect(await orgStoredBytes('orga', { fresh: true })).toBeGreaterThan(64 * KiB);
  });

  it('takes a budget STORAGE_ORG_QUOTAS sets apart by slug or id', async () => {
    state.slugs.set('orga', 'acme');
    vi.stubEnv('STORAGE_ORG_QUOTAS', 'acme=0');
    await expect(save('orga', KiB)).rejects.toMatchObject({ code: 'storage_full' });
    vi.stubEnv('STORAGE_ORG_QUOTAS', 'orgb=0, other=5');
    await expect(save('orgb', KiB)).rejects.toMatchObject({ code: 'storage_full' });
    await expect(save('orgc', KiB)).resolves.toBeTruthy();
  });
});

describe("the volume's reserve", () => {
  it('refuses an upload and a send under the reserve plus what awaits seals, and a seal only under half the reserve', async () => {
    const free = (await volumeFreeBytes())!;
    vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', String(Math.floor(free * 1.5)));
    await expect(save('orga', KiB)).rejects.toMatchObject({ code: 'storage_full', message: expect.stringMatching(/short of storage space/) });
    expect(files(join(state.root, 'uploads'))).toEqual([]);
    state.estimate = 2 * 1024 * KiB;
    await expect(admitEnvelopeSend('orga', 'env1')).rejects.toMatchObject({ reason: 'volume_low' });
    expect(await storageReadiness()).toMatchObject({ status: 'low' });
    await (await stageSealedPdf({ orgId: 'orga', envelopeId: 'env1', buffer: Buffer.from('%PDF-x') })).discard();
    vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', String(Math.floor(free * 3)));
    await expect(stageSealedPdf({ orgId: 'orga', envelopeId: 'env1', buffer: Buffer.from('%PDF-x') })).rejects.toMatchObject({ reason: 'volume_low' });
    expect(files(join(state.root, 'sealed'))).toEqual([]);
  });

  it('keeps room for what awaits seals: a send that fits the free space but not beside them is refused', async () => {
    const free = (await volumeFreeBytes())!;
    vi.stubEnv('STORAGE_FREE_RESERVE_BYTES', '0');
    state.estimate = 2 * 1024 * KiB;
    state.pending.set('other', free);
    await expect(admitEnvelopeSend('orga', 'env1')).rejects.toMatchObject({ reason: 'volume_low' });
  });
});

describe('STORAGE_ORG_QUOTAS', () => {
  it('reads <slug or id>=<bytes> entries, and names what it cannot read', () => {
    expect(parseOrgQuotas(' acme=0 , cl1x2=1073741824,')).toEqual(new Map([['acme', 0], ['cl1x2', 1073741824]]));
    expect(orgQuotasProblem('')).toBeNull();
    expect(orgQuotasProblem('acme=0,beta=5')).toBeNull();
    expect(orgQuotasProblem('acme')).toMatch(/"acme" is not <organisation slug or id>=<bytes>/);
    expect(orgQuotasProblem('acme=1GB')).toMatch(/is not/);
    expect(orgQuotasProblem('=5')).toMatch(/is not/);
    expect(orgQuotasProblem('acme=1,acme=2')).toBe('acme is listed twice');
  });

  it('stops the boot when malformed, as every setting does', async () => {
    vi.resetModules();
    vi.doUnmock('./env');
    const { inspectEnvironment } = await vi.importActual<typeof import('./env')>('./env');
    const report = inspectEnvironment({
      PUBLIC_URL: 'https://docuridge.example.com/DocuRidge',
      DATABASE_URL: 'postgresql://u:p@db/d',
      STORAGE_ORG_QUOTAS: 'acme',
      STORAGE_FREE_RESERVE_BYTES: '-1',
    });
    expect(report.settings.join('\n')).toMatch(/STORAGE_ORG_QUOTAS: "acme" is not/);
    expect(report.settings.join('\n')).toMatch(/STORAGE_FREE_RESERVE_BYTES: /);
  });
});
