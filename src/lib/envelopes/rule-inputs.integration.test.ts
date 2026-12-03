import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * What decides which fields the seal draws for a recipient who has signed or
 * been skipped, against Postgres: the signing records which fields it showed
 * (`shown`), a replacement or removal of a recipient whose fields a settled
 * recipient's rules read is refused, the two are ordered by the chain lock
 * (read at READ COMMITTED after it), and a routing condition changed with no
 * event refuses the skip. audited-transitions.test.ts covers the same rules
 * over an in-memory database; this runs the real queries and the real locks.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/rule-inputs.integration.test.ts
 *
 * Use a throwaway database: audit events cannot be deleted, so every run
 * leaves its rows behind, under an organisation of its own.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));
vi.mock('../mail', () => ({ sendMail: vi.fn(async () => ({ delivered: true, refusedByAllowlist: false, messageId: 'm' })) }));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));

import { prisma } from '../prisma';
import { commitWithEnvelopeEvents, lockEnvelopeChain } from '../audit/envelope';
import { ENVELOPE_BINDING_VERSION, readSigningBinding, shownFieldsDigest, titleDigest } from '../audit/binding';
import { SealBindingError, assertRecipientsMatchChain } from '../audit/seal-binding';
import { RecipientChangedError, completeRecipientSigning, rebindRecipient, removePendingRecipient } from './lifecycle';
import { SettledRuleInputError, envelopeLayoutInTx } from './signing-binding';

const run = randomUUID().slice(0, 8);
let orgId = '';
let userId = '';
let fileId = '';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A sent envelope (`binding`, with its layout): Alice and Carl sign, in
 * parallel; Copy is a copy recipient with a NAME field. `fields` places the
 * rest; `bobCondition` adds Bob, a signer routed on Alice's `choice`.
 */
async function sentEnvelope(opts: { aliceGated?: boolean; bobCondition?: string } = {}) {
  const envelope = await prisma.envelope.create({
    data: { orgId, createdById: userId, type: 'DOCUMENT', title: `rule-inputs ${run}`, status: 'IN_PROGRESS', routingMode: 'PARALLEL' },
  });
  const item = await prisma.envelopeItem.create({ data: { envelopeId: envelope.id, documentFileId: fileId, order: 0, title: 'a.pdf', pageCount: 1 } });
  const person = (name: string, order: number, over: Record<string, unknown> = {}) => prisma.recipient.create({
    data: {
      envelopeId: envelope.id, name, email: `${name.toLowerCase()}-${run}-${randomUUID().slice(0, 6)}@example.com`, signingOrder: order,
      tokenJti: `${name}-${randomUUID()}`, ...over,
    },
  });
  const alice = await person('Alice', 1);
  const carl = await person('Carl', 2);
  const copy = await person('Copy', 9, { recipientRole: 'CC', tokenJti: null });
  const bob = opts.bobCondition !== undefined ? await person('Bob', 3) : null;
  const place = (recipientId: string, type: string, over: Record<string, unknown> = {}) => prisma.field.create({
    data: { envelopeId: envelope.id, envelopeItemId: item.id, recipientId, type: type as never, page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.05, required: false, ...over },
  });
  await place(alice.id, 'SIGNATURE', { required: true });
  const ccname = await place(copy.id, 'NAME');
  const choice = await place(alice.id, 'TEXT');
  const gated = opts.aliceGated
    ? await place(alice.id, 'SIGNATURE', { meta: { condition: { whenFieldId: ccname.id, equals: 'Copy' } } })
    : null;
  await place(carl.id, 'SIGNATURE', { required: true });
  if (bob) {
    await place(bob.id, 'SIGNATURE', { required: true });
    await prisma.recipient.update({ where: { id: bob.id }, data: { meta: { condition: { whenFieldId: choice.id, equals: opts.bobCondition } } } });
  }
  await commitWithEnvelopeEvents(envelope.id, async (tx, record) => {
    await record({
      envelopeId: envelope.id, type: 'envelope.sent', actorUserId: userId,
      data: {
        routingMode: 'PARALLEL', recipientCount: bob ? 4 : 3, documents: [], binding: ENVELOPE_BINDING_VERSION,
        layout: await envelopeLayoutInTx(tx, envelope.id), title: titleDigest(envelope.title),
      },
    });
  });
  return { envelopeId: envelope.id, alice, carl, copy, bob, choice, gated };
}

const sign = (envelopeId: string, r: { id: string; tokenJti: string | null }, fieldValues: Record<string, string> = {}) =>
  completeRecipientSigning({
    envelopeId, recipientId: r.id, jti: r.tokenJti!, ipAddress: '203.0.113.9', userAgent: 'vitest', fieldValues, typedSignature: 'Typed',
  });
const replace = (envelopeId: string, r: { id: string; email: string }) => rebindRecipient({
  recipientId: r.id, from: { email: r.email }, to: { email: `dana-${randomUUID().slice(0, 6)}@example.com`, name: 'Dana' },
  event: { envelopeId, type: 'envelope.corrected', actorUserId: userId, actorRecipientId: r.id, data: { operation: 'replaceRecipient', recipientId: r.id } },
  invite: null,
});
const remove = (envelopeId: string, r: { id: string }) => removePendingRecipient({
  envelopeId, recipientId: r.id,
  event: { envelopeId, type: 'envelope.corrected', actorUserId: userId, data: { operation: 'removeRecipient' } },
});
const events = (envelopeId: string, type?: string) =>
  prisma.auditEvent.findMany({ where: { envelopeId, ...(type ? { type } : {}) }, orderBy: { seq: 'asc' } });
/** The rows as the seal loads them (pdf/seal.ts `loadEnvelopeToSeal`), held to the chain. */
async function sealCheck(envelopeId: string): Promise<unknown> {
  const env = await prisma.envelope.findUniqueOrThrow({
    where: { id: envelopeId },
    include: {
      items: true,
      recipients: { orderBy: { signingOrder: 'asc' }, include: { signatures: true } },
      fields: { include: { attachment: true } },
      auditEvents: { orderBy: { seq: 'asc' } },
    },
  });
  try {
    assertRecipientsMatchChain(env);
    return null;
  } catch (err) {
    return err;
  }
}

describe.skipIf(!TEST_DATABASE_URL)('rule inputs of settled recipients, against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `rule-inputs ${run}`, slug: `rule-inputs-${run}` } });
    const user = await prisma.user.create({ data: { email: `rule-inputs-${run}@example.com`, name: 'Sender' } });
    const file = await prisma.documentFile.create({
      data: { orgId: org.id, storagePath: `uploads/${run}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
    });
    orgId = org.id;
    userId = user.id;
    fileId = file.id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('a signing records the fields it showed; a replacement or removal of the copy recipient its rules read is then refused, nothing written', async () => {
    const env = await sentEnvelope({ aliceGated: true });
    await sign(env.envelopeId, env.alice);
    const signedEvent = (await events(env.envelopeId, 'recipient.signed'))[0]!;
    const own = await prisma.field.findMany({ where: { recipientId: env.alice.id }, select: { id: true } });
    // Shown: everything of hers, the box shown while the copy recipient is named Copy among it.
    expect(readSigningBinding(signedEvent.data)).toMatchObject({ shown: shownFieldsDigest(own.map((f) => f.id)) });
    expect(await sealCheck(env.envelopeId)).toBeNull();

    const before = (await events(env.envelopeId)).length;
    await expect(replace(env.envelopeId, env.copy)).rejects.toBeInstanceOf(SettledRuleInputError);
    await expect(remove(env.envelopeId, env.copy)).rejects.toBeInstanceOf(SettledRuleInputError);
    expect(await events(env.envelopeId)).toHaveLength(before);
    expect(await prisma.recipient.findUniqueOrThrow({ where: { id: env.copy.id } })).toMatchObject({ name: 'Copy' });
    expect(await prisma.field.count({ where: { recipientId: env.copy.id } })).toBe(1);

    // Changed directly instead, the row is refused by the seal.
    await prisma.recipient.update({ where: { id: env.copy.id }, data: { name: 'Dana' } });
    const err = await sealCheck(env.envelopeId);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).detail).toMatchObject({ recipientId: env.alice.id, differs: ['fields shown'] });
  });

  it('control: with no rule reading the copy recipient, a replacement and a removal after a signing go through, and the rows seal', async () => {
    const env = await sentEnvelope();
    await sign(env.envelopeId, env.alice);
    await replace(env.envelopeId, env.copy);
    expect(await sealCheck(env.envelopeId)).toBeNull();
    await remove(env.envelopeId, env.copy);
    expect(await sealCheck(env.envelopeId)).toBeNull();
  });

  it('SECURITY: a change of the copy recipient that holds the chain lock while she signs: her signing waits for it, reads it, and is refused', async () => {
    const env = await sentEnvelope({ aliceGated: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const held = new Promise<void>((resolve) => { locked = resolve; });
    // Stands in for a correction mid-transaction: the chain lock, then its write, not yet committed.
    const change = prisma.$transaction(async (tx) => {
      await lockEnvelopeChain(tx, env.envelopeId);
      await tx.recipient.update({ where: { id: env.copy.id }, data: { name: 'Dana' } });
      locked();
      await gate;
    }, { timeout: 15_000 });
    await held;
    const signing = sign(env.envelopeId, env.alice).then(() => null, (e: unknown) => e);
    // Her transaction has claimed the row and waits on the chain lock.
    await sleep(500);
    release();
    await change;
    const err = await signing;
    expect(err).toBeInstanceOf(RecipientChangedError);
    expect(await prisma.recipient.findUniqueOrThrow({ where: { id: env.alice.id } })).toMatchObject({ signingStatus: 'NOT_SIGNED' });
    expect(await events(env.envelopeId, 'recipient.signed')).toHaveLength(0);
  });

  it('SECURITY: a replacement that waits on the chain lock while a signing holds it sees her as signed once it commits, and is refused', async () => {
    const env = await sentEnvelope({ aliceGated: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const held = new Promise<void>((resolve) => { locked = resolve; });
    // Stands in for her signing mid-transaction: the claim, then the chain
    // lock and her `recipient.signed` (under the current field rules), not yet committed.
    const signing = commitWithEnvelopeEvents(env.envelopeId, async (tx, record) => {
      await tx.recipient.update({ where: { id: env.alice.id }, data: { signingStatus: 'SIGNED', signedAt: new Date() } });
      await record({ envelopeId: env.envelopeId, type: 'recipient.signed', actorRecipientId: env.alice.id, data: { visibility: 1 } });
      locked();
      await gate;
    });
    await held;
    const replacement = replace(env.envelopeId, env.copy).then(() => null, (e: unknown) => e);
    await sleep(500);
    release();
    await signing;
    expect(await replacement).toBeInstanceOf(SettledRuleInputError);
    expect(await prisma.recipient.findUniqueOrThrow({ where: { id: env.copy.id } })).toMatchObject({ name: 'Copy' });
  });

  it('SECURITY: a routing condition changed with no event refuses the skip: nothing written, Bob still to sign', async () => {
    // Sent with Bob routed on Alice answering "no": she does, so he must sign.
    const env = await sentEnvelope({ bobCondition: 'no' });
    await prisma.recipient.update({ where: { id: env.bob!.id }, data: { meta: { condition: { whenFieldId: env.choice.id, equals: 'yes' } } } });
    expect(await sign(env.envelopeId, env.alice, { [env.choice.id]: 'no' })).toEqual({ envelopeStatus: 'IN_PROGRESS' });
    expect(await prisma.recipient.findUniqueOrThrow({ where: { id: env.bob!.id } })).toMatchObject({ signingStatus: 'NOT_SIGNED' });
    expect(await events(env.envelopeId, 'recipient.skipped_by_condition')).toHaveLength(0);
    const err = await sealCheck(env.envelopeId);
    expect(err).toBeInstanceOf(SealBindingError);
    expect((err as SealBindingError).detail).toEqual({ differs: ['routing conditions'] });
  });

  it('control: the condition it was sent with skips Bob, and the rows seal', async () => {
    const env = await sentEnvelope({ bobCondition: 'yes' });
    await sign(env.envelopeId, env.alice, { [env.choice.id]: 'no' });
    expect(await prisma.recipient.findUniqueOrThrow({ where: { id: env.bob!.id } })).toMatchObject({ signingStatus: 'SKIPPED' });
    expect(await events(env.envelopeId, 'recipient.skipped_by_condition')).toHaveLength(1);
    expect(await sealCheck(env.envelopeId)).toBeNull();
  });
});
