'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { randomBytes } from 'node:crypto';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { childLogger } from '@/lib/logger';
import { can } from '@/lib/authz/can';
import { checkWebhookUrl, vetWebhookUrl, WEBHOOK_TARGET_REFUSED_MESSAGE } from '@/lib/webhooks/url-guard';
import { checkRateLimit } from '@/lib/ratelimit';
import { webhookMaxSubscriptionsPerOrg } from '@/lib/webhooks/limits';
import { createSubscriptionWithinLimit, toggleSubscriptionWithinLimit } from '@/lib/webhooks/subscriptions';

export interface WebhookActionState {
  ok: boolean;
  error?: string;
  success?: string;
  /** Newly created webhook secret — surfaced to the admin exactly once. */
  revealedSecret?: string;
}

const CreateSchema = z.object({
  url: z.string()
    .trim()
    .max(500)
    .url('Webhook URL must be absolute (https://example.com/webhook)')
    .refine((u) => /^https?:/.test(u), 'Webhook URL must use http(s)')
    .refine((u) => checkWebhookUrl(u).ok, WEBHOOK_TARGET_REFUSED_MESSAGE),
  description: z.string().trim().max(200).optional(),
});

/**
 * Create a webhook subscription. Generates a random 32-byte hex secret
 * server-side and surfaces it ONCE in the action state — the admin must
 * copy it now; the secret is hashed-by-receiver verification only and we
 * deliberately don't expose a "show again" path. Admin-only.
 *
 * An org holds at most `webhookMaxSubscriptionsPerOrg()` subscriptions, and
 * creation is rate limited per org: every subscription multiplies the work
 * one audit event causes, and each attempt here costs a name lookup.
 */
export async function createWebhookAction(
  _prev: WebhookActionState,
  formData: FormData,
): Promise<WebhookActionState> {
  const log = childLogger({ action: 'webhook_create' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  if (!can({ userId: session.user.id, orgId: session.orgId, role: session.role }, 'webhook:manage', { orgId: session.orgId })) return { ok: false, error: 'Only org admins can manage webhooks.' };

  const parsed = CreateSchema.safeParse({
    url: formData.get('url'),
    description: formData.get('description') || undefined,
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid input.' };
  }
  // Before the lookup below, which is the costly part of an attempt. Per org,
  // not per user: the limit it protects is the org's.
  const rl = await checkRateLimit(`org:${session.orgId}`, 'webhook_create');
  if (!rl.allowed) {
    return { ok: false, error: `Too many webhooks added. Try again in ${rl.retryAfterSeconds} seconds.` };
  }
  // The schema only checks the URL's text; resolve the host too so names that
  // point inside the network are refused now, not just at delivery time.
  // Every refusal gets the same client text (no DNS oracle); the specific
  // reason is logged server-side only.
  const target = await vetWebhookUrl(parsed.data.url);
  if (!target.ok) {
    log.warn({ orgId: session.orgId, reason: target.reason }, 'webhook target refused');
    return { ok: false, error: WEBHOOK_TARGET_REFUSED_MESSAGE };
  }

  const secret = randomBytes(32).toString('hex');
  const sub = await createSubscriptionWithinLimit(session.orgId, { url: parsed.data.url, secret });
  if (!sub) {
    const limit = webhookMaxSubscriptionsPerOrg();
    return { ok: false, error: `An organisation can have at most ${limit} webhooks. Delete one to add another.` };
  }
  log.info({ id: sub.id, url: sub.url }, 'webhook created');
  revalidatePath('/dashboard/admin');
  return { ok: true, success: 'Webhook created.', revealedSecret: secret };
}

/**
 * Toggle a webhook's enabled flag. Pause without losing config. Resuming
 * is refused while the org already has the limit of webhooks active.
 */
export async function toggleWebhookAction(formData: FormData): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error('Sign in required.');
  if (!can({ userId: session.user.id, orgId: session.orgId, role: session.role }, 'webhook:manage', { orgId: session.orgId })) throw new Error('Only org admins can manage webhooks.');
  const id = String(formData.get('id') ?? '');
  if (!id) throw new Error('Webhook ID required.');
  const result = await toggleSubscriptionWithinLimit(session.orgId, id);
  if (result === 'not_found') throw new Error('Webhook not found.');
  if (result === 'limit') {
    throw new Error(`At most ${webhookMaxSubscriptionsPerOrg()} webhooks can be active. Pause or delete one first.`);
  }
  revalidatePath('/dashboard/admin');
}

/**
 * Delete a webhook subscription and its delivery history.
 */
export async function deleteWebhookAction(formData: FormData): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error('Sign in required.');
  if (!can({ userId: session.user.id, orgId: session.orgId, role: session.role }, 'webhook:manage', { orgId: session.orgId })) throw new Error('Only org admins can manage webhooks.');
  const id = String(formData.get('id') ?? '');
  if (!id) throw new Error('Webhook ID required.');
  const sub = await prisma.webhookSubscription.findFirst({
    where: { id, orgId: session.orgId },
    select: { id: true },
  });
  if (!sub) throw new Error('Webhook not found.');
  await prisma.webhookSubscription.delete({ where: { id } });
  revalidatePath('/dashboard/admin');
}
