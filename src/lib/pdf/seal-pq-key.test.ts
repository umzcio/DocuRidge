import { describe, expect, it, vi } from 'vitest';

/** An envelope whose ML-DSA key cannot be used is not sealed with Ed25519 alone: the build stops before any document is read. */
const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../prisma', () => ({ prisma: { envelope: { findUnique: async () => ({ id: 'env', orgId: 'org', status: 'COMPLETED', title: 'T', items: [], recipients: [], fields: [], auditEvents: [], createdBy: null, org: { name: 'O' } }) } } }));
vi.mock('../crypto/org-key', () => ({ getOrCreateOrgKey: async () => ({ keyId: 'key', fingerprint: 'fp', publicKeyPem: 'pem', algorithm: 'ed25519' }), signHex: async () => 'sig' }));
vi.mock('../crypto/org-pq-key', () => ({ getOrCreateOrgPqKey: async () => { throw new Error('ML-DSA signing key file missing on disk'); } }));
vi.mock('../pdf-worker/runner', async (orig) => ({ ...(await orig<typeof import('../pdf-worker/runner')>()), runPdfJob: mocks.run }));

import { buildSealedEnvelope } from './seal';

describe('a seal without its ML-DSA key', () => {
  it('fails, and signs nothing', async () => {
    await expect(buildSealedEnvelope({ envelopeId: 'env' })).rejects.toThrow(/ML-DSA signing key file missing/);
    expect(mocks.run).not.toHaveBeenCalled();
  });
});
