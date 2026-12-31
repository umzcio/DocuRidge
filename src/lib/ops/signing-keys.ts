/**
 * The operator's signing key tool (DEPLOYMENT.md §14), bundled as
 * signing-keys.cjs (scripts/signing-keys.ts) and run in the app container:
 *
 *   signing-keys.cjs list
 *       Each organisation's signing keys and fingerprints, as the key volume
 *       holds them: what to publish for relying parties to pin.
 *   signing-keys.cjs create-pq [--org <slug or id>]
 *       Create the ML-DSA-65 key of every organisation that already signs
 *       (has an Ed25519 key), or of one named organisation. Without this, an
 *       organisation's is made at its first seal; making it first lets the
 *       key volume be backed up before anything is signed with it.
 *
 * Prints fingerprints, never a private key.
 */
import { getOrgKeyOnVolume } from '../crypto/org-key';
import { getOrCreateOrgPqKey, getOrgPqKeyOnVolume } from '../crypto/org-pq-key';
import { ORG_ID_IN_FILENAME } from '../crypto/key-volume';
import { ML_DSA_65, labelledFingerprint } from '../crypto/ml-dsa';
import { prisma } from '../prisma';

const USAGE = 'usage: signing-keys.cjs list\n       signing-keys.cjs create-pq [--org <slug or id>]';

interface Io {
  out: (line: string) => unknown;
  err: (line: string) => unknown;
}

export async function main(argv: string[], io: Io = { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) }): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'list' && rest.length === 0) return list(io);
  if (command === 'create-pq' && rest.length === 0) return createPq(io);
  if (command === 'create-pq' && rest.length === 2 && rest[0] === '--org' && rest[1]) return createPq(io, rest[1]);
  io.err(USAGE);
  return 2;
}

/**
 * The organisation as it is printed. Slugs are database text, and this output
 * is what operators publish: one holding spaces, a line break or a terminal
 * escape could write a line of its own naming someone else's key.
 */
function shownOrg(org: { id: string; slug: string }): string {
  if (/^[A-Za-z0-9_-]+$/.test(org.slug)) return org.slug;
  return ORG_ID_IN_FILENAME.test(org.id) ? `id:${org.id}` : '(unprintable organisation)';
}

async function list(io: Io): Promise<number> {
  const rows = await prisma.orgSigningKey.findMany({
    include: { org: { select: { id: true, slug: true } } },
    orderBy: [{ orgId: 'asc' }, { algorithm: 'asc' }, { createdAt: 'asc' }],
  });
  if (rows.length === 0) io.out('No organisation has a signing key yet.');
  let untrusted = 0;
  for (const row of rows) {
    const key = row.algorithm === ML_DSA_65 ? await getOrgPqKeyOnVolume(row.orgId, row.id) : await getOrgKeyOnVolume(row.orgId, row.id);
    if (!key) untrusted += 1;
    // `key` is null for a row of any other algorithm, so its name is never printed.
    const shown = !key ? 'NOT ON THE KEY VOLUME: do not publish' : row.algorithm === ML_DSA_65 ? labelledFingerprint(key.fingerprint) : `ed25519  ${key.fingerprint}`;
    io.out(`${shownOrg(row.org)}  ${shown}${row.revokedAt ? '  (revoked)' : ''}`);
  }
  return untrusted > 0 ? 1 : 0;
}

async function createPq(io: Io, named?: string): Promise<number> {
  const orgs = await prisma.organisation.findMany({
    where: named ? { OR: [{ id: named }, { slug: named }] } : { signingKeys: { some: { algorithm: 'ed25519' } } },
    select: { id: true, slug: true },
    orderBy: { slug: 'asc' },
  });
  if (orgs.length === 0) {
    io.err(named ? `No organisation "${named}".` : 'No organisation signs yet; each gets its keys when it first does.');
    return named ? 1 : 0;
  }
  for (const org of orgs) io.out(`${shownOrg(org)}  ${labelledFingerprint((await getOrCreateOrgPqKey(org.id)).fingerprint)}`);
  return 0;
}
