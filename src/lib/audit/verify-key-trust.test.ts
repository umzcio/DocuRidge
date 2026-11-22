import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ed from '@noble/ed25519';

/**
 * What in-app chain verification trusts. The `org_signing_key` table is
 * ordinary writable data, so a key counts only when the key volume vouches
 * for it. These tests run the real org-key module and the real verifier
 * against a temporary key volume and an in-memory table that the "attacker"
 * edits freely; the attacker never writes the volume.
 */
const h = vi.hoisted(() => ({
  keysDir: '',
  keyRows: [] as Array<Record<string, unknown> & { id: string; orgId: string; revokedAt: Date | null; createdAt: Date }>,
  events: [] as Array<Record<string, unknown> & { seq: number; eventHash: string }>,
  logged: [] as Array<{ level: string; msg: string }>,
}));

vi.mock('../env', () => ({ getEnv: () => ({ KEYS_DIR: h.keysDir }) }));
vi.mock('../logger', () => {
  const line = (level: string) => (_fields: unknown, msg?: string) => {
    h.logged.push({ level, msg: typeof _fields === 'string' ? _fields : (msg ?? '') });
  };
  const logger = { info: line('info'), warn: line('warn'), error: line('error') };
  return { childLogger: () => logger };
});
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: vi.fn() }));
vi.mock('../prisma', () => {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const prisma = {
    envelope: { findUnique: async () => ({ orgId: 'org1' }) },
    orgSigningKey: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        [...h.keyRows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).find((r) => matches(r, where)) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => h.keyRows.filter((r) => matches(r, where)),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `key-${h.keyRows.length + 1}`, algorithm: 'ed25519', revokedAt: null,
          createdAt: new Date(1_800_000_000_000 + h.keyRows.length * 1000), ...data,
        } as unknown as (typeof h.keyRows)[number];
        h.keyRows.push(row);
        return row;
      },
    },
    auditEvent: {
      findMany: async ({ where, take }: { where: { seq: { gt: number; lte: number } }; take: number }) =>
        h.events.filter((r) => r.seq > where.seq.gt && r.seq <= where.seq.lte).slice(0, take).map((r) => ({ ...r })),
      findFirst: async () => {
        const head = h.events.at(-1);
        return head ? { seq: head.seq, eventHash: head.eventHash } : null;
      },
      count: async () => h.events.length,
    },
  };
  return { prisma };
});

import { NO_TRUSTED_KEY_REASON, verifyEnvelopeChain } from './envelope';
import { GENESIS_PREV_HASH, hashAuditEventBody, hexToBytes } from './canonical';
import {
  forgetCachedOrgKeys,
  getOrCreateOrgKey,
  getOrgKeyOnVolume,
  getOrgVerifyKeys,
  publicKeyFromPem,
  signHexWithKey,
} from '../crypto/org-key';

h.keysDir = mkdtempSync(join(tmpdir(), 'docuridge-key-trust-'));
afterAll(() => rmSync(h.keysDir, { recursive: true, force: true }));

beforeEach(() => {
  for (const name of readdirSync(h.keysDir)) unlinkSync(join(h.keysDir, name));
  h.keyRows.length = 0;
  h.events.length = 0;
  h.logged.length = 0;
  forgetCachedOrgKeys();
});

type Signer = { keyId: string; sign: (hexHash: string) => Promise<string> };
const orgSigner = async (): Promise<Signer> => {
  const key = await getOrCreateOrgKey('org1');
  return { keyId: key.keyId, sign: (hash) => signHexWithKey(key, hash) };
};
const pemOf = (publicKey: Uint8Array) =>
  `-----BEGIN DOCURIDGE ED25519 PUBLIC KEY-----\n${Buffer.from(publicKey).toString('base64')}\n-----END DOCURIDGE ED25519 PUBLIC KEY-----\n`;
const fingerprintOf = (publicKey: Uint8Array) => createHash('sha256').update(publicKey).digest('hex');

/** Append `count` events to the stored chain, hashed as the app hashes them and signed by `signer` (null: unsigned). */
async function append(count: number, signer: Signer | null) {
  for (let i = 0; i < count; i++) {
    const seq = h.events.length + 1;
    const createdAt = new Date(1_800_000_000_000 + seq * 1000);
    const body = {
      envelopeId: 'env1', seq, type: 'recipient.opened', actorUserId: null, actorRecipientId: 'r1', actorEmail: null,
      actorName: null, ipAddress: '203.0.113.9', userAgent: 'vitest', data: { n: seq },
      prevHash: h.events.at(-1)?.eventHash ?? GENESIS_PREV_HASH,
    };
    const eventHash = await hashAuditEventBody({ ...body, createdAt: createdAt.toISOString() });
    h.events.push({
      ...body, id: `e${seq}`, eventHash, createdAt,
      signature: signer ? await signer.sign(eventHash) : '', signedByKeyId: signer?.keyId ?? '',
    });
  }
}

/** A key pair of the attacker's own, and the table row they can plant for it. They cannot write the key volume. */
async function attackerKey() {
  const privateKey = ed.utils.randomPrivateKey();
  const publicKey = await ed.getPublicKeyAsync(privateKey);
  const row = {
    id: 'key-attacker', orgId: 'org1', algorithm: 'ed25519', publicKeyPem: pemOf(publicKey),
    keyFilename: 'org_org1_ed25519.key', fingerprint: fingerprintOf(publicKey), revokedAt: null,
    createdAt: new Date(1_900_000_000_000),
  };
  const signer: Signer = {
    keyId: row.id,
    sign: async (hash) => Buffer.from(await ed.signAsync(hexToBytes(hash), privateKey)).toString('hex'),
  };
  return { row, signer, publicKey };
}

describe('SECURITY: in-app chain verification trusts the key volume, not the key table', () => {
  it('control: a chain the org key signed verifies, and the key is recorded on the volume', async () => {
    await append(5, await orgSigner());
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
    const fingerprint = h.keyRows[0]!.fingerprint as string;
    expect(readdirSync(h.keysDir).sort()).toEqual([`org_org1_${fingerprint}.pub`, 'org_org1_ed25519.key'].sort());
    expect(fingerprintOf(publicKeyFromPem(readFileSync(join(h.keysDir, `org_org1_${fingerprint}.pub`), 'utf8')))).toBe(fingerprint);
  });

  it('marking the key row revoked does not make forged, unsigned events verify', async () => {
    await append(3, await orgSigner());
    // The attack: revoke the org's row so that no "current" key is found,
    // then add events carrying nothing but self-computed hashes. Before the
    // fix this fell back to checking hashes alone and answered ok.
    h.keyRows[0]!.revokedAt = new Date();
    await append(2, null);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 4, reason: 'event signature missing' });
  });

  it('marking the key row revoked does not invalidate the events the key really signed', async () => {
    await append(5, await orgSigner());
    h.keyRows[0]!.revokedAt = new Date();
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
  });

  it('a planted key row whose key is not on the key volume verifies nothing, even as the newest active row', async () => {
    await orgSigner();
    const attacker = await attackerKey();
    // The attack: revoke the real row, plant a row with a key of one's own,
    // and write a whole chain signed with it. Before the fix the newest
    // active row was the verifying key, and this answered ok.
    h.keyRows[0]!.revokedAt = new Date();
    h.keyRows.push(attacker.row);
    await append(4, attacker.signer);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({
      ok: false, brokenAtSeq: 1, reason: 'event signed by a key that is not on the key volume',
    });
    expect(h.logged.some((l) => l.level === 'error' && /not trusted/.test(l.msg))).toBe(true);
  });

  it('events forged under the planted key fail inside an otherwise genuine chain', async () => {
    const org = await orgSigner();
    await append(3, org);
    const attacker = await attackerKey();
    h.keyRows.push(attacker.row);
    await append(1, attacker.signer);
    await append(1, org);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({
      ok: false, brokenAtSeq: 4, reason: 'event signed by a key that is not on the key volume',
    });
  });

  it('a forged event cannot borrow the real key\'s id: its signature is checked against the real key', async () => {
    const org = await orgSigner();
    await append(2, org);
    const attacker = await attackerKey();
    await append(1, { keyId: org.keyId, sign: attacker.signer.sign });
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 3, reason: 'event signature invalid' });
  });

  it('a planted row cannot claim the real key\'s fingerprint for another public key', async () => {
    const org = await orgSigner();
    const attacker = await attackerKey();
    // Same fingerprint as the key on the volume, the attacker's PEM.
    h.keyRows.push({ ...attacker.row, fingerprint: h.keyRows[0]!.fingerprint as string });
    await append(2, org);
    await append(1, attacker.signer);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({
      ok: false, brokenAtSeq: 3, reason: 'event signed by a key that is not on the key volume',
    });
  });

  it('with no usable key at all the answer is not success', async () => {
    await append(3, await orgSigner());
    // Every key row gone (or none ever on this volume): nothing to check signatures against.
    h.keyRows.length = 0;
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, reason: NO_TRUSTED_KEY_REASON });
    // The same when the only row is one the volume does not vouch for.
    h.keyRows.push((await attackerKey()).row);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, reason: NO_TRUSTED_KEY_REASON });
  });
});

describe('a legitimate key rotation', () => {
  /** Revoke the active row and restart, as the operator does; the next use makes a new key. */
  async function rotate(): Promise<Signer> {
    h.keyRows.find((r) => r.revokedAt === null)!.revokedAt = new Date();
    forgetCachedOrgKeys();
    return orgSigner();
  }

  it('makes the new key in a file of its own and keeps the old key\'s file', async () => {
    const before = await getOrCreateOrgKey('org1');
    const oldFile = readFileSync(join(h.keysDir, 'org_org1_ed25519.key'));
    const after = await rotate();
    expect(after.keyId).not.toBe(before.keyId);
    // Not overwritten: before the fix the new key replaced the old key's file.
    expect(readFileSync(join(h.keysDir, 'org_org1_ed25519.key')).equals(oldFile)).toBe(true);
    const newRow = h.keyRows.find((r) => r.id === after.keyId)!;
    expect(newRow.keyFilename).toBe(`org_org1_ed25519_${(newRow.fingerprint as string).slice(0, 16)}.key`);
    expect(existsSync(join(h.keysDir, newRow.keyFilename as string))).toBe(true);
  });

  it('a chain that spans the rotation verifies: each event against the key it names', async () => {
    await append(4, await orgSigner());
    await append(4, await rotate());
    await append(2, await rotate());
    expect(h.keyRows).toHaveLength(3);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
  });

  it('still verifies after a restart, and once the retired private key has been removed from the volume', async () => {
    await append(4, await orgSigner());
    await append(4, await rotate());
    forgetCachedOrgKeys();
    // The operator destroys the retired private key; its public key record stays.
    unlinkSync(join(h.keysDir, 'org_org1_ed25519.key'));
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
  });

  it('an event signed with the retired key but naming the new one fails', async () => {
    const old = await orgSigner();
    await append(2, old);
    const current = await rotate();
    await append(1, { keyId: current.keyId, sign: old.sign });
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 3, reason: 'event signature invalid' });
  });
});

describe('an installation from before public key records were written', () => {
  it('trusts the key through its private key file, and writes the record then', async () => {
    await append(3, await orgSigner());
    const fingerprint = h.keyRows[0]!.fingerprint as string;
    // As upgraded: the key file and the row, no record yet, a fresh process.
    unlinkSync(join(h.keysDir, `org_org1_${fingerprint}.pub`));
    forgetCachedOrgKeys();
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
    expect(existsSync(join(h.keysDir, `org_org1_${fingerprint}.pub`))).toBe(true);
  });

  it('a row that names a file outside the org\'s own key files is not followed', async () => {
    await orgSigner();
    const fingerprint = h.keyRows[0]!.fingerprint as string;
    unlinkSync(join(h.keysDir, `org_org1_${fingerprint}.pub`));
    forgetCachedOrgKeys();
    // Another org's row pointing at org1's key file, and a path that climbs out of the volume.
    writeFileSync(join(h.keysDir, 'stray.key'), readFileSync(join(h.keysDir, 'org_org1_ed25519.key')));
    for (const keyFilename of ['stray.key', '../stray.key', 'org_org2_ed25519.key']) {
      h.keyRows[0]!.keyFilename = keyFilename;
      forgetCachedOrgKeys();
      expect((await getOrgVerifyKeys('org1')).trusted.size).toBe(0);
      await expect(getOrCreateOrgKey('org1')).rejects.toThrow(/not this organisation's/);
    }
  });
});

describe('SECURITY: an organisation id never takes a key file outside the key volume', () => {
  it.each(['x/../../evil', '../evil', '..', 'a/b', 'a\\b', 'org 1', 'org\u0000', ''])('refuses to load, create or look up a key for the id %j', async (orgId) => {
    // An id only someone writing the database could give an organisation.
    await expect(getOrCreateOrgKey(orgId)).rejects.toThrow(/cannot be used for a signing key file/);
    // Nothing was generated, written or registered: not here, and not beside the volume.
    expect(readdirSync(h.keysDir)).toEqual([]);
    expect(readdirSync(join(h.keysDir, '..')).filter((name) => name.startsWith('org_'))).toEqual([]);
    expect(h.keyRows).toHaveLength(0);
    expect(h.logged.some((l) => l.level === 'error' && /not usable in a key file name/.test(l.msg))).toBe(true);
    // A row planted for such an id is followed nowhere.
    h.keyRows.push({ ...(await attackerKey()).row, orgId, keyFilename: `org_${orgId}_ed25519.key` });
    expect((await getOrgVerifyKeys(orgId)).trusted.size).toBe(0);
    await expect(getOrgKeyOnVolume(orgId, 'key-attacker')).resolves.toBeNull();
  });

  it('control: the ids the application makes are accepted', async () => {
    for (const orgId of ['org1', 'cmb1x2y3z0000abcd1234efgh', 'org-cold_2']) {
      const key = await getOrCreateOrgKey(orgId);
      expect(existsSync(join(h.keysDir, `org_${orgId}_ed25519.key`))).toBe(true);
      expect(existsSync(join(h.keysDir, `org_${orgId}_${key.fingerprint}.pub`))).toBe(true);
    }
  });
});

describe('SECURITY: the fingerprint and public key the app shows and embeds come from the key volume', () => {
  it('derives them from the key file each time the key is loaded', async () => {
    const key = await getOrCreateOrgKey('org1');
    forgetCachedOrgKeys();
    const loaded = await getOrCreateOrgKey('org1');
    expect(loaded.fingerprint).toBe(fingerprintOf(loaded.publicKey));
    expect(loaded.publicKeyPem).toBe(pemOf(loaded.publicKey));
    // Unchanged for a genuine row: what manifests embed is byte for byte what it was.
    expect(loaded.fingerprint).toBe(key.fingerprint);
    expect(loaded.publicKeyPem).toBe(h.keyRows[0]!.publicKeyPem);
  });

  it.each([
    ['fingerprint', async () => ({ fingerprint: (await attackerKey()).row.fingerprint })],
    ['public key', async () => ({ publicKeyPem: (await attackerKey()).row.publicKeyPem })],
    ['fingerprint and public key', async () => {
      const { row } = await attackerKey();
      return { fingerprint: row.fingerprint, publicKeyPem: row.publicKeyPem };
    }],
  ])('refuses, and logs, a row whose %s is not the key file\'s', async (_what, change) => {
    const genuine = await getOrCreateOrgKey('org1');
    Object.assign(h.keyRows[0]!, await change());
    forgetCachedOrgKeys();
    h.logged.length = 0;
    // Not used to sign, so never embedded in a manifest.
    await expect(getOrCreateOrgKey('org1')).rejects.toThrow(/does not match its key file on the key volume/);
    expect(h.logged).toContainEqual({ level: 'error', msg: 'org signing key row does not match the key file on the key volume; refusing to use it' });
    // Not shown on the envelope page or the certificate either.
    await expect(getOrgKeyOnVolume('org1', genuine.keyId)).resolves.toBeNull();
  });

  it('shows a key the volume vouches for, and nothing for a planted row', async () => {
    const genuine = await getOrCreateOrgKey('org1');
    const shown = await getOrgKeyOnVolume('org1', genuine.keyId);
    expect(shown).toMatchObject({ keyId: genuine.keyId, fingerprint: genuine.fingerprint, publicKeyPem: genuine.publicKeyPem });
    const attacker = await attackerKey();
    h.keyRows.push(attacker.row);
    await expect(getOrgKeyOnVolume('org1', attacker.row.id)).resolves.toBeNull();
    // Nor a real key under another org's name.
    await expect(getOrgKeyOnVolume('org2', genuine.keyId)).resolves.toBeNull();
    await expect(getOrgKeyOnVolume('org1', '')).resolves.toBeNull();
  });

  it('ignores a public key record that does not hold the key its name gives', async () => {
    await getOrCreateOrgKey('org1');
    const attacker = await attackerKey();
    h.keyRows.push(attacker.row);
    // Even a file on the volume is checked against the fingerprint in its name.
    writeFileSync(join(h.keysDir, `org_org1_${h.keyRows[0]!.fingerprint as string}.pub`), attacker.row.publicKeyPem);
    forgetCachedOrgKeys();
    unlinkSync(join(h.keysDir, 'org_org1_ed25519.key'));
    expect((await getOrgVerifyKeys('org1')).trusted.size).toBe(0);
  });
});
