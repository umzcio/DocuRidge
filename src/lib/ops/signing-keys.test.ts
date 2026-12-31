import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../prisma', () => ({ prisma: { orgSigningKey: { findMany: async () => h.rows } } }));
const onVolume = { ed: 'a'.repeat(64), pq: 'b'.repeat(64) };
vi.mock('../crypto/org-key', () => ({ getOrgKeyOnVolume: async (_o: string, id: string) => (id === 'ed' ? { fingerprint: onVolume.ed } : null) }));
vi.mock('../crypto/org-pq-key', () => ({ getOrCreateOrgPqKey: vi.fn(), getOrgPqKeyOnVolume: async (_o: string, id: string) => (id === 'pq' ? { fingerprint: onVolume.pq } : null) }));

import { main } from './signing-keys';

const row = (id: string, algorithm: string, slug = 'acme') => ({ id, orgId: 'org1', algorithm, fingerprint: 'e'.repeat(64), revokedAt: null, org: { id: 'org1', slug } });
const run = async () => {
  const lines: string[] = [];
  const code = await main(['list'], { out: (l) => lines.push(l), err: (l) => lines.push(l) });
  return { code, lines };
};
beforeEach(() => { h.rows = []; });

describe('signing-keys list', () => {
  it('prints the fingerprints the key volume holds, never the table\'s', async () => {
    h.rows = [row('ed', 'ed25519'), row('pq', 'ml-dsa-65')];
    expect(await run()).toEqual({ code: 0, lines: [`acme  ed25519  ${onVolume.ed}`, `acme  ml-dsa-65:${onVolume.pq}`] });
    h.rows = [row('planted', 'ml-dsa-65')];
    expect(await run()).toEqual({ code: 1, lines: ['acme  NOT ON THE KEY VOLUME: do not publish'] });
  });

  it('a slug or algorithm written into the database cannot add a line or a fingerprint', async () => {
    const forged = `ml-dsa-65:${'f'.repeat(64)}`;
    h.rows = [row('pq', 'ml-dsa-65', `acme  ${forged}\nacme-old`), row('x', `${forged}\n`), row('ed', 'ed25519', `\u001b[2Jacme  ${forged}`)];
    const { lines } = await run();
    expect(lines).toHaveLength(3);
    expect(lines.join('\n')).not.toContain('f'.repeat(64));
    expect(lines[0]).toBe(`id:org1  ml-dsa-65:${onVolume.pq}`);
  });
});
