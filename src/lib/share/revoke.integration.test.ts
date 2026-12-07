import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Revoking a share link, against Postgres: who may (an ADMIN of the org, the
 * SENDER who forwarded it or who sent the envelope; nobody of another org),
 * that it is recorded once in the envelope's audit chain, and that the
 * link's page and its download (GET and HEAD) refuse the token from then on.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/share/revoke.integration.test.ts
 *
 * Use a throwaway database: audit events cannot be deleted, so every run
 * leaves its rows behind under organisations of its own.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    process.env.DATABASE_URL = url;
    process.env.PUBLIC_URL ??= 'https://docs.example.edu/DocuRidge';
    const secret = () => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    for (const name of ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET']) process.env[name] ??= secret();
  }
  return url;
});

vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'vitest' }) }));
vi.mock('next/link', () => ({ default: function Link() { return null; } }));
vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/session')>()),
  captureClientContext: () => ({ ipAddress: '203.0.113.9', userAgent: 'vitest' }),
}));

import * as React from 'react';
import { prisma } from '../prisma';
import { AuthorizationError, type AuthnContext } from '../authz/can';
import { revokeShare, ShareNotFoundError } from './revoke';
import SharePage from '@/app/share/[token]/page';
import { GET, HEAD } from '@/app/share/[token]/download/route';

// The page relies on Next's automatic JSX runtime; vitest compiles it with the classic one.
vi.stubGlobal('React', React);

const run = randomUUID().slice(0, 8);

describe.skipIf(!TEST_DATABASE_URL)('revoking a share link, against Postgres', () => {
  let orgId = '';
  let otherOrgId = '';
  const users = { owner: '', forwarder: '', bystander: '', viewer: '', admin: '', otherAdmin: '' };
  let envelopeId = '';
  let otherEnvelopeId = '';

  const ctx = (who: keyof typeof users, role: AuthnContext['role']): AuthnContext =>
    ({ userId: users[who], orgId: who === 'otherAdmin' ? otherOrgId : orgId, role });

  async function share(createdBy: keyof typeof users) {
    const token = `tok-${randomUUID()}`;
    const row = await prisma.envelopeShare.create({
      data: {
        envelopeId, token, recipientEmails: 'outsider@example.com', createdById: users[createdBy],
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
      },
    });
    return { id: row.id, token };
  }
  const shareRow = (id: string) => prisma.envelopeShare.findUniqueOrThrow({ where: { id } });
  const revocations = (shareId: string) =>
    prisma.auditEvent.findMany({ where: { envelopeId, type: 'envelope.share_revoked', data: { path: ['shareId'], equals: shareId } } });

  const view = async (token: string) => {
    const el = (await SharePage({ params: Promise.resolve({ token }) })) as React.ReactElement<{ reason?: string }>;
    // A refusal is the ShareError component, with its reason; the document page is a <div>.
    return typeof el.type === 'function' ? `refused:${el.props.reason}` : 'served';
  };
  const download = (method: 'GET' | 'HEAD', token: string) => {
    const req = new Request(`https://docs.example.edu/share/${token}/download`, { method });
    return (method === 'GET' ? GET : HEAD)(req, { params: Promise.resolve({ token }) });
  };

  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `revoke ${run}`, slug: `revoke-${run}` } });
    orgId = org.id;
    const other = await prisma.organisation.create({ data: { name: `revoke other ${run}`, slug: `revoke-other-${run}` } });
    otherOrgId = other.id;
    for (const who of Object.keys(users) as Array<keyof typeof users>) {
      users[who] = (await prisma.user.create({ data: { email: `${who}-${run}@example.com`, name: who, emailVerifiedAt: new Date() } })).id;
    }
    const file = await prisma.documentFile.create({
      data: { orgId, storagePath: `sealed/${run}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
    });
    const envelope = await prisma.envelope.create({
      data: { orgId, createdById: users.owner, type: 'DOCUMENT', title: `revoke ${run}`, status: 'COMPLETED', completedAt: new Date() },
    });
    envelopeId = envelope.id;
    await prisma.sealedDocument.create({
      data: { envelopeId, documentFileId: file.id, manifestJson: {}, chainHeadHash: '0'.repeat(64) },
    });
    otherEnvelopeId = (await prisma.envelope.create({
      data: { orgId, createdById: users.owner, type: 'DOCUMENT', title: `revoke other ${run}`, status: 'COMPLETED' },
    })).id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('SECURITY: refuses a member of another organisation, even its ADMIN, as "not found", and writes nothing', async () => {
    const s = await share('forwarder');
    await expect(revokeShare({ ctx: ctx('otherAdmin', 'ADMIN'), envelopeId, shareId: s.id })).rejects.toBeInstanceOf(ShareNotFoundError);
    expect((await shareRow(s.id)).revokedAt).toBeNull();
    expect(await revocations(s.id)).toHaveLength(0);
    expect(await view(s.token)).toBe('served');
  });

  it('SECURITY: refuses a SENDER who neither forwarded the link nor sent the envelope, and a VIEWER, writing nothing', async () => {
    const s = await share('forwarder');
    await expect(revokeShare({ ctx: ctx('bystander', 'SENDER'), envelopeId, shareId: s.id })).rejects.toBeInstanceOf(AuthorizationError);
    await expect(revokeShare({ ctx: ctx('viewer', 'VIEWER'), envelopeId, shareId: s.id })).rejects.toBeInstanceOf(AuthorizationError);
    expect((await shareRow(s.id)).revokedAt).toBeNull();
    expect(await revocations(s.id)).toHaveLength(0);
  });

  it('SECURITY: refuses a share named under another envelope of the same org', async () => {
    const s = await share('forwarder');
    await expect(revokeShare({ ctx: ctx('admin', 'ADMIN'), envelopeId: otherEnvelopeId, shareId: s.id }))
      .rejects.toBeInstanceOf(ShareNotFoundError);
    expect((await shareRow(s.id)).revokedAt).toBeNull();
  });

  it('SECURITY: once the forwarder revokes it, the page and the download (GET and HEAD) refuse the token, and the chain records it once', async () => {
    const s = await share('forwarder');
    // Served before: the page, and the download's headers.
    expect(await view(s.token)).toBe('served');
    expect((await download('HEAD', s.token)).status).toBe(200);

    await expect(revokeShare({ ctx: ctx('forwarder', 'SENDER'), envelopeId, shareId: s.id })).resolves.toBe('revoked');
    expect((await shareRow(s.id)).revokedAt).toBeInstanceOf(Date);
    const events = await revocations(s.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorUserId: users.forwarder, data: { shareId: s.id } });

    expect(await view(s.token)).toBe('refused:revoked');
    for (const method of ['GET', 'HEAD'] as const) {
      const res = await download(method, s.token);
      expect(res.status, method).toBe(410);
    }

    // Again, by an ADMIN: nothing more is written or recorded.
    const revokedAt = (await shareRow(s.id)).revokedAt;
    await expect(revokeShare({ ctx: ctx('admin', 'ADMIN'), envelopeId, shareId: s.id })).resolves.toBe('already_revoked');
    expect((await shareRow(s.id)).revokedAt).toEqual(revokedAt);
    expect(await revocations(s.id)).toHaveLength(1);
  });

  it('lets the envelope\'s sender revoke a colleague\'s forward, and an ADMIN any', async () => {
    const a = await share('forwarder');
    await expect(revokeShare({ ctx: ctx('owner', 'SENDER'), envelopeId, shareId: a.id })).resolves.toBe('revoked');
    const b = await share('bystander');
    await expect(revokeShare({ ctx: ctx('admin', 'ADMIN'), envelopeId, shareId: b.id })).resolves.toBe('revoked');
    expect(await view(a.token)).toBe('refused:revoked');
    expect(await view(b.token)).toBe('refused:revoked');
  });

  it('records one revocation when two land at the same moment', async () => {
    const s = await share('forwarder');
    const outcomes = await Promise.all([
      revokeShare({ ctx: ctx('forwarder', 'SENDER'), envelopeId, shareId: s.id }),
      revokeShare({ ctx: ctx('admin', 'ADMIN'), envelopeId, shareId: s.id }),
      revokeShare({ ctx: ctx('owner', 'SENDER'), envelopeId, shareId: s.id }),
    ]);
    expect(outcomes.filter((o) => o === 'revoked')).toHaveLength(1);
    expect(await revocations(s.id)).toHaveLength(1);
  });

  it('leaves every other link working', async () => {
    const s = await share('forwarder');
    expect(await view(s.token)).toBe('served');
    expect((await download('HEAD', s.token)).status).toBe(200);
  });
});
