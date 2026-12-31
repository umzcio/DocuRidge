import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Two processes (the app and signing-keys.cjs) needing an org's ML-DSA key at
 * once must end with one, on first use and after a rotation. What decides it
 * is a Postgres lock, so this runs only with TEST_DATABASE_URL (see
 * audit/chain-roundtrip.integration.test.ts). Each module instance stands for
 * a process: its own cache, one key volume.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  return url;
});
const keysDir = mkdtempSync(join(tmpdir(), 'docuridge-pq-race-'));
vi.mock('../env', () => ({ getEnv: () => ({ KEYS_DIR: keysDir, LOG_LEVEL: 'silent' }) }));
vi.mock('../logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { prisma } from '../prisma';

describe.skipIf(!TEST_DATABASE_URL)('one ML-DSA key per org across processes', () => {
  const orgIds: string[] = [];
  const instance = async () => {
    vi.resetModules();
    return import('./org-pq-key');
  };
  beforeAll(async () => {
    for (let i = 0; i < 10; i++) {
      const slug = `pq-race-${randomUUID().slice(0, 8)}`;
      orgIds.push((await prisma.organisation.create({ data: { name: slug, slug } })).id);
    }
  });
  afterAll(async () => {
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    rmSync(keysDir, { recursive: true, force: true });
  });

  it('on first use, and again after the key is revoked', async () => {
    for (const orgId of orgIds) {
      const seen = new Set<string>();
      for (let round = 0; round < 2; round++) {
        const processes = [await instance(), await instance(), await instance()];
        const keys = await Promise.all(processes.map((p) => p.getOrCreateOrgPqKey(orgId)));
        expect(new Set(keys.map((k) => k.fingerprint)).size).toBe(1);
        expect(await prisma.orgSigningKey.count({ where: { orgId, algorithm: 'ml-dsa-65', revokedAt: null } })).toBe(1);
        seen.add(keys[0]!.fingerprint);
        await prisma.orgSigningKey.updateMany({ where: { orgId }, data: { revokedAt: new Date() } });
      }
      expect(seen.size).toBe(2);
    }
  }, 60_000);
});
