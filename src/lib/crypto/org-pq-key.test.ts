import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The real module against a temporary key volume and an in-memory table with its unique fingerprint. */
const h = vi.hoisted(() => ({
  keysDir: '',
  rows: [] as Array<Record<string, unknown>>,
  onLock: null as null | (() => void),
}));

vi.mock('../env', () => ({ getEnv: () => ({ KEYS_DIR: h.keysDir }) }));
vi.mock('../logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../prisma', () => {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const prisma = {
    $executeRaw: async () => {
      h.onLock?.();
      return 0;
    },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    orgSigningKey: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => [...h.rows].reverse().find((r) => matches(r, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (h.rows.some((r) => r.fingerprint === data.fingerprint)) throw Object.assign(new Error('unique'), { code: 'P2002' });
        const row = { id: `key-${h.rows.length + 1}`, revokedAt: null, ...data };
        h.rows.push(row);
        return row;
      },
    },
  };
  return { prisma };
});

import { forgetCachedOrgPqKeys, getOrCreateOrgPqKey, getOrgPqKeyOnVolume } from './org-pq-key';
import { mlDsaFingerprint, mlDsaKeyPair, mlDsaPublicKeyToPem } from './ml-dsa';

h.keysDir = mkdtempSync(join(tmpdir(), 'docuridge-pq-key-'));
afterAll(() => rmSync(h.keysDir, { recursive: true, force: true }));
beforeEach(() => {
  for (const name of readdirSync(h.keysDir)) unlinkSync(join(h.keysDir, name));
  h.rows.length = 0;
  h.onLock = null;
  forgetCachedOrgPqKeys();
});
const KEY_FILE = 'org_org1_mldsa65.key';
const attacker = () => {
  const { publicKey } = mlDsaKeyPair(new Uint8Array(32).fill(9));
  return { publicKeyPem: mlDsaPublicKeyToPem(publicKey), fingerprint: mlDsaFingerprint(publicKey) };
};

describe('getOrCreateOrgPqKey', () => {
  it('makes one key: a private seed file, a public record and a row', async () => {
    const key = await getOrCreateOrgPqKey('org1');
    expect(readdirSync(h.keysDir).sort()).toEqual([`org_org1_${key.fingerprint}.pub`, KEY_FILE].sort());
    expect(readFileSync(join(h.keysDir, KEY_FILE))).toHaveLength(32);
    expect(statSync(join(h.keysDir, KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(h.rows).toMatchObject([{ algorithm: 'ml-dsa-65', keyFilename: KEY_FILE, fingerprint: key.fingerprint }]);
  });

  it('gives the same key after a restart', async () => {
    const before = await getOrCreateOrgPqKey('org1');
    forgetCachedOrgPqKeys();
    expect(await getOrCreateOrgPqKey('org1')).toEqual(before);
    expect(h.rows).toHaveLength(1);
  });

  it('gives envelopes completing together one key', async () => {
    const keys = await Promise.all(Array.from({ length: 8 }, () => getOrCreateOrgPqKey('org1')));
    expect(new Set(keys.map((k) => k.fingerprint)).size).toBe(1);
    expect(h.rows).toHaveLength(1);
  });

  it('takes the key another process made while this one waited for its turn', async () => {
    h.onLock = () => {
      const seed = new Uint8Array(32).fill(5);
      writeFileSync(join(h.keysDir, KEY_FILE), seed);
      const { publicKey } = mlDsaKeyPair(seed);
      h.rows.push({
        id: 'theirs', orgId: 'org1', algorithm: 'ml-dsa-65', revokedAt: null, keyFilename: KEY_FILE,
        publicKeyPem: mlDsaPublicKeyToPem(publicKey), fingerprint: mlDsaFingerprint(publicKey),
      });
    };
    expect((await getOrCreateOrgPqKey('org1')).keyId).toBe('theirs');
    expect(h.rows).toHaveLength(1);
  });

  it('adopts a key file left without a row by a process that died in between', async () => {
    const seed = new Uint8Array(32).fill(3);
    writeFileSync(join(h.keysDir, KEY_FILE), seed);
    expect((await getOrCreateOrgPqKey('org1')).fingerprint).toBe(mlDsaFingerprint(mlDsaKeyPair(seed).publicKey));
  });

  it('after a rotation makes a new key beside the old one, which stays verifiable', async () => {
    const old = await getOrCreateOrgPqKey('org1');
    h.rows[0]!.revokedAt = new Date();
    forgetCachedOrgPqKeys();
    const next = await getOrCreateOrgPqKey('org1');
    expect(next.fingerprint).not.toBe(old.fingerprint);
    expect(readdirSync(h.keysDir)).toContain(`org_org1_mldsa65_${next.fingerprint.slice(0, 16)}.key`);
    expect((await getOrgPqKeyOnVolume('org1', old.keyId))?.fingerprint).toBe(old.fingerprint);
  });

  it('refuses, and makes no other key, when the file is missing or the row was changed', async () => {
    await getOrCreateOrgPqKey('org1');
    const row = { ...h.rows[0]! };
    forgetCachedOrgPqKeys();
    Object.assign(h.rows[0]!, attacker());
    await expect(getOrCreateOrgPqKey('org1')).rejects.toThrow(/does not match/);
    Object.assign(h.rows[0]!, row, { keyFilename: 'org_org2_mldsa65.key' });
    await expect(getOrCreateOrgPqKey('org1')).rejects.toThrow(/not this organisation/);
    Object.assign(h.rows[0]!, row);
    unlinkSync(join(h.keysDir, KEY_FILE));
    await expect(getOrCreateOrgPqKey('org1')).rejects.toThrow(/missing on disk/);
    expect(h.rows).toHaveLength(1);
  });

  it('refuses an organisation id that is not a plain file name', async () => {
    await expect(getOrCreateOrgPqKey('../org1')).rejects.toThrow(/cannot be used/);
    expect(readdirSync(h.keysDir)).toEqual([]);
  });
});

describe('getOrgPqKeyOnVolume', () => {
  it('shows a key the volume holds, from its record or its key file', async () => {
    const key = await getOrCreateOrgPqKey('org1');
    expect((await getOrgPqKeyOnVolume('org1', key.keyId))?.fingerprint).toBe(key.fingerprint);
    unlinkSync(join(h.keysDir, `org_org1_${key.fingerprint}.pub`));
    expect((await getOrgPqKeyOnVolume('org1', key.keyId))?.fingerprint).toBe(key.fingerprint);
  });

  it('never shows a row planted in the table, another org\'s key, or an Ed25519 row', async () => {
    const key = await getOrCreateOrgPqKey('org1');
    h.rows.push({ id: 'planted', orgId: 'org1', algorithm: 'ml-dsa-65', revokedAt: null, keyFilename: KEY_FILE, ...attacker() });
    expect(await getOrgPqKeyOnVolume('org1', 'planted')).toBeNull();
    expect(await getOrgPqKeyOnVolume('org2', key.keyId)).toBeNull();
    h.rows[0]!.algorithm = 'ed25519';
    expect(await getOrgPqKeyOnVolume('org1', key.keyId)).toBeNull();
    expect(await getOrgPqKeyOnVolume('org1', '')).toBeNull();
  });
});
