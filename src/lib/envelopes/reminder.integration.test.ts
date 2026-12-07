import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Send reminder" against Postgres: it replaces a pending signer's link and
 * mails them in the sender's name, so it is owner-scoped like resending every
 * link (a SENDER may remind only on envelopes they created; an ADMIN on any
 * of the org's), and its once-a-minute limit per recipient is claimed with
 * one conditional update, so requests at the same moment cannot each pass it.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/reminder.integration.test.ts
 *
 * Use a throwaway database: audit events cannot be deleted, so every run
 * leaves its rows behind under an organisation of its own.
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

const mail = vi.hoisted(() => ({ sent: [] as string[] }));

vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));
/** When set, the next link minted carries this jti: another row's, so the pin's update throws (tokenJti is unique). */
const minting = vi.hoisted(() => ({ collideWith: null as string | null }));
vi.mock('../signing/token', async (importOriginal) => {
  const real = await importOriginal<typeof import('../signing/token')>();
  return {
    ...real,
    mintSigningToken: (async (args) => {
      const minted = await real.mintSigningToken(args);
      const jti = minting.collideWith;
      minting.collideWith = null;
      return jti ? { ...minted, jti } : minted;
    }) as typeof real.mintSigningToken,
  };
});
vi.mock('../mail', () => ({
  sendMail: async (m: { to: string }) => {
    mail.sent.push(m.to);
    return { delivered: true, refusedByAllowlist: false, messageId: `m-${mail.sent.length}` };
  },
}));

import { prisma } from '../prisma';
import { AuthorizationError } from '../authz/can';
import { sendReminderToNextSigner } from './lifecycle';

const run = randomUUID().slice(0, 8);

describe.skipIf(!TEST_DATABASE_URL)('Send reminder, against Postgres', () => {
  let orgId = '';
  let ownerId = '';
  let colleagueId = '';
  let adminId = '';
  let envelopeId = '';
  let recipientId = '';
  const jti = `jti-reminder-${run}`;

  const as = (userId: string, role: 'ADMIN' | 'SENDER') => ({ userId, orgId, role });
  const row = () => prisma.recipient.findUniqueOrThrow({ where: { id: recipientId } });
  const events = () => prisma.auditEvent.count({ where: { envelopeId } });

  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `reminder ${run}`, slug: `reminder-${run}` } });
    orgId = org.id;
    const user = (who: string) =>
      prisma.user.create({ data: { email: `${who}-${run}@example.com`, name: who, emailVerifiedAt: new Date() } });
    ownerId = (await user('owner')).id;
    colleagueId = (await user('colleague')).id;
    adminId = (await user('admin')).id;
    const envelope = await prisma.envelope.create({
      data: { orgId, createdById: ownerId, type: 'DOCUMENT', title: `reminder ${run}`, status: 'IN_PROGRESS' },
    });
    envelopeId = envelope.id;
    const signer = await prisma.recipient.create({
      data: { envelopeId, email: `signer-${run}@example.com`, name: 'Signer', signingOrder: 1, tokenJti: jti, sendStatus: 'SENT' },
    });
    recipientId = signer.id;
  });
  beforeEach(() => {
    mail.sent.length = 0;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('SECURITY: refuses a SENDER who did not create the envelope: no recipient row changed, no mail, no event', async () => {
    const before = await row();
    const eventsBefore = await events();
    await expect(sendReminderToNextSigner({ ctx: as(colleagueId, 'SENDER'), envelopeId })).rejects.toBeInstanceOf(AuthorizationError);
    const after = await row();
    expect(after.tokenJti).toBe(jti);
    expect(after.lastReminderSentAt).toEqual(before.lastReminderSentAt);
    expect(after.currentTokenExpiresAt).toEqual(before.currentTokenExpiresAt);
    expect(after.sendStatus).toBe(before.sendStatus);
    expect(mail.sent).toEqual([]);
    expect(await events()).toBe(eventsBefore);
  });

  it('SECURITY: of reminders sent at the same moment by the creator, exactly one replaces the link and mails', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => sendReminderToNextSigner({ ctx: as(ownerId, 'SENDER'), envelopeId })),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(refused).toHaveLength(3);
    for (const r of refused) expect(String(r.reason?.message)).toMatch(/A reminder was just sent/);
    expect(mail.sent).toEqual([`signer-${run}@example.com`]);
    const after = await row();
    expect(after.tokenJti).not.toBe(jti);
    expect(after.lastReminderSentAt).not.toBeNull();
    expect(await prisma.auditEvent.count({ where: { envelopeId, type: 'email.sent', actorUserId: ownerId } })).toBe(1);
  });

  it('lets an ADMIN of the org remind on a colleague\'s envelope once the minute has passed', async () => {
    // Within the minute even an ADMIN is held back, with nothing written.
    const held = await row();
    await expect(sendReminderToNextSigner({ ctx: as(adminId, 'ADMIN'), envelopeId })).rejects.toThrow(/A reminder was just sent/);
    expect((await row()).tokenJti).toBe(held.tokenJti);
    expect(mail.sent).toEqual([]);

    await prisma.recipient.update({ where: { id: recipientId }, data: { lastReminderSentAt: new Date(Date.now() - 2 * 60_000) } });
    await expect(sendReminderToNextSigner({ ctx: as(adminId, 'ADMIN'), envelopeId })).resolves.toEqual({ recipientId, recipientName: 'Signer' });
    expect(mail.sent).toEqual([`signer-${run}@example.com`]);
    expect((await row()).tokenJti).not.toBe(held.tokenJti);
  });

  it('SECURITY: an ADMIN of another organisation cannot remind on it', async () => {
    await prisma.recipient.update({ where: { id: recipientId }, data: { lastReminderSentAt: null } });
    const before = await row();
    await expect(sendReminderToNextSigner({ ctx: { userId: adminId, orgId: `other-${run}`, role: 'ADMIN' }, envelopeId }))
      .rejects.toThrow(/Envelope not found/);
    expect((await row()).tokenJti).toBe(before.tokenJti);
    expect(mail.sent).toEqual([]);
  });

  it('gives the throttle back when pinning the new link throws, so the sender can try again at once', async () => {
    const earlier = new Date(Date.now() - 5 * 60_000);
    await prisma.recipient.update({ where: { id: recipientId }, data: { lastReminderSentAt: earlier } });
    const before = await row();
    // A row elsewhere holding the jti the next mint will carry: the pin's update hits the unique index and throws.
    const other = await prisma.recipient.create({
      data: { envelopeId, email: `other-${run}@example.com`, name: 'Other', signingOrder: 9, tokenJti: `jti-taken-${run}` },
    });
    minting.collideWith = `jti-taken-${run}`;
    await expect(sendReminderToNextSigner({ ctx: as(ownerId, 'SENDER'), envelopeId })).rejects.toThrow();
    const after = await row();
    expect(after.lastReminderSentAt).toEqual(earlier);
    expect(after.tokenJti).toBe(before.tokenJti);
    expect(mail.sent).toEqual([]);
    await prisma.recipient.delete({ where: { id: other.id } });

    // Not held back by a reminder that never went out.
    await expect(sendReminderToNextSigner({ ctx: as(ownerId, 'SENDER'), envelopeId })).resolves.toEqual({ recipientId, recipientName: 'Signer' });
    expect(mail.sent).toEqual([`signer-${run}@example.com`]);
  });
});
