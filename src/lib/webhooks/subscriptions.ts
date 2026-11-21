/**
 * The per-org subscription limit, enforced where rows are written.
 *
 * Both writes that can raise what an org holds (create, re-enable) count and
 * write under one per-org advisory lock inside one transaction, so two
 * requests racing at the limit cannot both get in. Pausing and deleting are
 * never refused: an org already over the limit (rows from before it existed,
 * or a limit the operator lowered) can always get back under it.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { webhookMaxSubscriptionsPerOrg } from './limits';

/**
 * Advisory-lock class of an org's webhook subscriptions (the two-key form,
 * whose key space is separate from the single-key audit-chain locks).
 */
const WEBHOOK_SUBSCRIPTIONS_LOCK_CLASS = 0x57_48_4f_4b; // "WHOK"

async function lockOrgSubscriptions(tx: Prisma.TransactionClient, orgId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WEBHOOK_SUBSCRIPTIONS_LOCK_CLASS}::int4, hashtext(${orgId}))`;
}

export interface NewSubscription {
  url: string;
  secret: string;
}

/**
 * Create an enabled subscription unless the org already holds the limit,
 * counting paused ones too (they can be re-enabled, and each is a row to
 * list). Returns null when refused.
 */
export async function createSubscriptionWithinLimit(
  orgId: string,
  data: NewSubscription,
): Promise<{ id: string; url: string } | null> {
  const limit = webhookMaxSubscriptionsPerOrg();
  return prisma.$transaction(async (tx) => {
    await lockOrgSubscriptions(tx, orgId);
    const held = await tx.webhookSubscription.count({ where: { orgId } });
    if (held >= limit) return null;
    return tx.webhookSubscription.create({
      data: {
        orgId,
        url: data.url,
        events: [], // empty = all events for v1
        secret: data.secret,
        enabled: true,
      },
      select: { id: true, url: true },
    });
  });
}

export type ToggleResult = 'toggled' | 'not_found' | 'limit';

/**
 * Flip a subscription's enabled flag. Enabling is refused while the org
 * already has the limit enabled, which only an org over the limit can meet.
 */
export async function toggleSubscriptionWithinLimit(orgId: string, id: string): Promise<ToggleResult> {
  const limit = webhookMaxSubscriptionsPerOrg();
  return prisma.$transaction(async (tx) => {
    await lockOrgSubscriptions(tx, orgId);
    const sub = await tx.webhookSubscription.findFirst({ where: { id, orgId }, select: { enabled: true } });
    if (!sub) return 'not_found';
    if (!sub.enabled) {
      const enabled = await tx.webhookSubscription.count({ where: { orgId, enabled: true } });
      if (enabled >= limit) return 'limit';
    }
    await tx.webhookSubscription.update({ where: { id }, data: { enabled: !sub.enabled } });
    return 'toggled';
  });
}
