/**
 * Outbound webhook dispatcher. Every committed audit event is POSTed to the
 * org's active subscriptions. Each delivery is signed with HMAC-SHA256 over
 * the JSON body using the subscription's `secret`, surfaced in the
 * `X-DocuRidge-Signature` header as `sha256=<hex>`. The receiver verifies by
 * re-computing the HMAC and constant-time comparing.
 *
 * Subscriptions, receivers and the rate of events are all chosen by an org
 * admin, and open registration makes anyone one. So nothing here grows with
 * what a tenant asks for (numbers in `limits.ts`):
 *
 *   - `dispatchWebhooks` only serializes the event and puts it on a bounded
 *     in-memory queue. No database or network work starts on the caller's
 *     stack, so a signing action never waits for, or fails with, a webhook.
 *   - An event goes to at most `webhookMaxSubscriptionsPerOrg()` subscriptions,
 *     the org's oldest enabled ones, however many rows it holds.
 *   - Work (loading subscriptions, one delivery) runs under a process-wide
 *     and a per-org concurrency limit. Orgs with work waiting are served in
 *     turn, so one org's backlog delays its own events, not another org's.
 *   - The queue is bounded per org and in total, by events and by bytes. An
 *     event over a bound is DROPPED, not deferred: it is counted, logged, and
 *     the count is written to each subscription's delivery history the next
 *     time that org's queue is worked. Delivery is at most once; there is no
 *     retry, and a restart loses what was queued. Receivers that need every
 *     event should reconcile against the API.
 *   - A delivery has one deadline for lookup, connect and response headers,
 *     reads no response body, and resolves names through `dns-gate.ts`.
 *   - A subscription that fails `WEBHOOK_SUSPEND_AFTER_FAILURES` deliveries
 *     in a row is suspended (events skipped, nothing queued for it) for a
 *     period that doubles while it keeps failing. This state is in memory:
 *     a restart forgets it and the subscription is tried again.
 *   - Delivery history is pruned to the newest `WEBHOOK_HISTORY_KEEP` rows
 *     per subscription.
 *   - Delivery goes through `webhookFetch`, which re-resolves the stored URL,
 *     refuses internal targets, pins the connection to the vetted address and
 *     never follows redirects — the save-time check alone can't stop DNS
 *     that changes later.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { prisma } from '../prisma';
import { childLogger } from '../logger';
import { webhookFetch } from './url-guard';
import { OutboundRefusedError } from '../net/outbound';
import { gatedResolver } from './dns-gate';
import {
  WEBHOOK_DELIVERY_ORDER,
  WEBHOOK_DELIVERY_TIMEOUT_MS,
  WEBHOOK_GLOBAL_CONCURRENCY,
  WEBHOOK_GLOBAL_QUEUE_BYTES,
  WEBHOOK_GLOBAL_QUEUE_EVENTS,
  WEBHOOK_HISTORY_KEEP,
  WEBHOOK_HISTORY_PRUNE_EVERY,
  WEBHOOK_ORG_CONCURRENCY,
  WEBHOOK_ORG_QUEUE_BYTES,
  WEBHOOK_ORG_QUEUE_EVENTS,
  WEBHOOK_SUSPEND_AFTER_FAILURES,
  WEBHOOK_SUSPEND_BASE_MS,
  WEBHOOK_SUSPEND_MAX_MS,
  WEBHOOK_TRACKED_SUBSCRIPTIONS,
  webhookMaxSubscriptionsPerOrg,
} from './limits';

const log = childLogger({ module: 'webhooks' });

export interface WebhookEvent {
  /** Audit-event type, e.g. 'envelope.completed', 'recipient.signed'. */
  type: string;
  envelopeId: string;
  orgId: string;
  occurredAt: Date;
  /** Free-form event-specific payload mirrored from the audit chain. */
  data?: Record<string, unknown>;
}

// ─── Queue state ────────────────────────────────────────────────────────

interface QueuedEvent {
  orgId: string;
  type: string;
  envelopeId: string;
  /** The JSON every subscription receives, serialized once. */
  body: string;
  bytes: number;
  /** Deliveries of this event not yet finished. */
  remaining: number;
  /** Called once the event has been delivered, skipped or dropped. */
  done?: () => void;
}

interface OrgQueue {
  events: QueuedEvent[];
  bytes: number;
  /** Deliveries of the event at the head, not yet started. Never more than the subscription limit. */
  jobs: Array<() => Promise<void>>;
  /** Slots this org holds (deliveries, plus the task loading its subscriptions). */
  active: number;
  loading: boolean;
  /** Events refused by a queue bound since the last report to the delivery history. */
  dropped: number;
}

interface SubscriptionHealth {
  failures: number;
  suspendedUntil: number;
  /** The one delivery let through after a suspension ends is in flight. */
  probing: boolean;
  /** History rows written since the last prune; starts at the interval so the first row prunes. */
  sincePrune: number;
}

interface DispatchState {
  /** Orgs with work, in the order they are next served (insertion order; a served org moves to the back). */
  orgs: Map<string, OrgQueue>;
  active: number;
  queuedEvents: number;
  queuedBytes: number;
  pumpScheduled: boolean;
  /** Least recently used first. */
  health: Map<string, SubscriptionHealth>;
  idleWaiters: Array<() => void>;
}

// Shared through globalThis for the reason given in `pdf-worker/runner.ts`:
// a production build can hold several instances of this module, and these
// are limits for the process.
const STATE = Symbol.for('docuridge.webhooks.dispatch');
const state: DispatchState = ((globalThis as Record<symbol, unknown>)[STATE] ??= {
  orgs: new Map(),
  active: 0,
  queuedEvents: 0,
  queuedBytes: 0,
  pumpScheduled: false,
  health: new Map(),
  idleWaiters: [],
}) as DispatchState;

function orgQueue(orgId: string): OrgQueue {
  let org = state.orgs.get(orgId);
  if (!org) {
    org = { events: [], bytes: 0, jobs: [], active: 0, loading: false, dropped: 0 };
    state.orgs.set(orgId, org);
  }
  return org;
}

// ─── Enqueue ────────────────────────────────────────────────────────────

/**
 * Queue an event for delivery to the org's subscriptions and return at once.
 * Never throws and never waits: the caller's request must not be slowed
 * down, or failed, by webhooks. An event that does not fit the queue is
 * dropped (see the module comment).
 */
export function dispatchWebhooks(event: WebhookEvent): void {
  try {
    enqueue(event);
  } catch (err) {
    log.error({ err: err instanceof Error ? err.message : String(err) }, 'webhook dispatch failed');
  }
}

/**
 * Queue one event and resolve when it has been delivered to every matching
 * subscription, or dropped. Exported for tests; callers use `dispatchWebhooks`.
 */
export function deliverWebhookEvent(event: WebhookEvent): Promise<void> {
  return new Promise((resolve) => enqueue(event, resolve));
}

function enqueue(event: WebhookEvent, done?: () => void): void {
  const body = JSON.stringify({
    event: event.type,
    envelopeId: event.envelopeId,
    occurredAt: event.occurredAt.toISOString(),
    data: event.data ?? {},
  });
  const bytes = Buffer.byteLength(body);
  const org = orgQueue(event.orgId);

  const full =
    org.events.length >= WEBHOOK_ORG_QUEUE_EVENTS ||
    org.bytes + bytes > WEBHOOK_ORG_QUEUE_BYTES ||
    state.queuedEvents >= WEBHOOK_GLOBAL_QUEUE_EVENTS ||
    state.queuedBytes + bytes > WEBHOOK_GLOBAL_QUEUE_BYTES;
  if (full) {
    // One log line per run of drops; the count reaches the delivery history when the org is next worked.
    if (org.dropped === 0) log.warn({ orgId: event.orgId }, 'webhook queue full, dropping events');
    org.dropped++;
    schedulePump();
    done?.();
    return;
  }

  org.events.push({ orgId: event.orgId, type: event.type, envelopeId: event.envelopeId, body, bytes, remaining: 0, done });
  org.bytes += bytes;
  state.queuedEvents++;
  state.queuedBytes += bytes;
  schedulePump();
}

// ─── Scheduling ─────────────────────────────────────────────────────────

function schedulePump(): void {
  if (state.pumpScheduled) return;
  state.pumpScheduled = true;
  // Off the caller's stack: the first query starts after the request that committed the event has moved on.
  setImmediate(() => {
    state.pumpScheduled = false;
    pump();
  });
}

/** The next unit of work `org` could start now, if any. */
function nextTask(orgId: string, org: OrgQueue): (() => Promise<void>) | null {
  if (org.active >= WEBHOOK_ORG_CONCURRENCY) return null;
  const job = org.jobs.shift();
  if (job) return job;
  if (!org.loading && (org.events.length > 0 || org.dropped > 0)) return () => loadNextEvent(orgId, org);
  return null;
}

function pump(): void {
  while (state.active < WEBHOOK_GLOBAL_CONCURRENCY) {
    let started = false;
    for (const [orgId, org] of state.orgs) {
      const task = nextTask(orgId, org);
      if (!task) {
        if (org.active === 0 && org.jobs.length === 0 && org.events.length === 0 && org.dropped === 0) {
          state.orgs.delete(orgId);
        }
        continue;
      }
      // Served: to the back, so every other org with work goes before this one's next turn.
      state.orgs.delete(orgId);
      state.orgs.set(orgId, org);
      org.active++;
      state.active++;
      void task()
        .catch((err) => {
          log.error({ orgId, err: err instanceof Error ? err.message : String(err) }, 'webhook task failed');
        })
        .finally(() => {
          org.active--;
          state.active--;
          pump();
        });
      started = true;
      break;
    }
    if (!started) break;
  }
  if (state.active === 0 && state.orgs.size === 0) {
    for (const wake of state.idleWaiters.splice(0)) wake();
  }
}

// ─── Work ───────────────────────────────────────────────────────────────

/**
 * Take the org's next event off the queue and turn it into deliveries, one
 * per subscription that wants it; first report any events dropped since the
 * last time. Holds one slot, like a delivery.
 */
async function loadNextEvent(orgId: string, org: OrgQueue): Promise<void> {
  org.loading = true;
  const dropped = org.dropped;
  org.dropped = 0;
  const event = org.events.shift();
  if (event) {
    org.bytes -= event.bytes;
    state.queuedEvents--;
    state.queuedBytes -= event.bytes;
  }
  try {
    // The limit applies here too, not only when a subscription is created:
    // an org that holds more rows than the limit still costs at most this
    // many deliveries per event.
    const subs = await prisma.webhookSubscription.findMany({
      where: { orgId, enabled: true },
      orderBy: WEBHOOK_DELIVERY_ORDER,
      take: webhookMaxSubscriptionsPerOrg(),
      select: { id: true, url: true, secret: true, events: true },
    });
    if (dropped > 0) {
      log.warn({ orgId, dropped }, 'webhook events dropped (queue full)');
      for (const sub of subs) {
        await recordCall(sub.id, {
          error: `not delivered: ${dropped} ${dropped === 1 ? 'event' : 'events'} dropped, delivery queue full`,
        }, null);
      }
    }
    if (!event) return;
    // Per-subscription event filter: empty array means "all events".
    const wanted = subs.filter((sub) => sub.events.length === 0 || sub.events.includes(event.type));
    event.remaining = wanted.length;
    for (const sub of wanted) {
      org.jobs.push(async () => {
        try {
          await deliver(sub, event);
        } finally {
          if (--event.remaining === 0) event.done?.();
        }
      });
    }
    if (wanted.length === 0) event.done?.();
  } catch (err) {
    event?.done?.();
    throw err;
  } finally {
    org.loading = false;
  }
}

function healthOf(subscriptionId: string): SubscriptionHealth {
  let health = state.health.get(subscriptionId);
  if (health) state.health.delete(subscriptionId);
  else health = { failures: 0, suspendedUntil: 0, probing: false, sincePrune: WEBHOOK_HISTORY_PRUNE_EVERY };
  state.health.set(subscriptionId, health);
  if (state.health.size > WEBHOOK_TRACKED_SUBSCRIPTIONS) {
    // Forgetting a subscription only means it is tried again; every other bound still holds.
    state.health.delete(state.health.keys().next().value!);
  }
  return health;
}

async function deliver(
  sub: { id: string; url: string; secret: string },
  event: QueuedEvent,
): Promise<void> {
  const health = healthOf(sub.id);
  const suspended = health.failures >= WEBHOOK_SUSPEND_AFTER_FAILURES;
  // Suspended: skipped without a history row, or a dead receiver would still cost a write per event.
  // Once the suspension has run out, exactly one delivery is let through to find out.
  if (suspended && (Date.now() < health.suspendedUntil || health.probing)) return;
  if (suspended) health.probing = true;

  const signature = createHmac('sha256', sub.secret).update(event.body).digest('hex');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WEBHOOK_DELIVERY_TIMEOUT_MS);
  const resolver = gatedResolver(event.orgId, ctrl.signal);
  let failure: string | null = null;
  let status: number | null = null;
  try {
    const res = await webhookFetch(
      sub.url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'DocuRidge-Webhook/1',
          'x-docuridge-signature': `sha256=${signature}`,
          'x-docuridge-event': event.type,
          'x-docuridge-delivery': randomBytes(8).toString('hex'),
        },
        body: event.body,
        signal: ctrl.signal,
      },
      // Only the status is used, so no body is read: a receiver cannot make the app buffer anything.
      { resolve: resolver.resolve, discardResponseBody: true, timeoutMs: WEBHOOK_DELIVERY_TIMEOUT_MS },
    );
    status = res.status;
    if (!res.ok) failure = `HTTP ${res.status}`;
  } catch (err) {
    if (resolver.starved()) {
      // Our congestion, not the receiver's fault: recorded, but not counted toward suspension.
      health.probing = false;
      log.warn({ subscriptionId: sub.id }, 'webhook delivery failed: resolver busy');
      await recordCall(sub.id, { error: 'not delivered: name resolution busy' }, health);
      return;
    }
    if (err instanceof OutboundRefusedError) failure = `refused target (${err.reason})`;
    else if (ctrl.signal.aborted) failure = `no response within ${WEBHOOK_DELIVERY_TIMEOUT_MS / 1000} s`;
    else failure = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
  }

  health.probing = false;
  if (failure === null) {
    health.failures = 0;
    health.suspendedUntil = 0;
    await recordCall(sub.id, { event: event.type, envelopeId: event.envelopeId }, health, status);
    return;
  }

  health.failures++;
  const payload: Record<string, unknown> = { error: failure };
  if (health.failures >= WEBHOOK_SUSPEND_AFTER_FAILURES) {
    const doublings = Math.min(health.failures - WEBHOOK_SUSPEND_AFTER_FAILURES, 30);
    const suspendMs = Math.min(WEBHOOK_SUSPEND_BASE_MS * 2 ** doublings, WEBHOOK_SUSPEND_MAX_MS);
    health.suspendedUntil = Date.now() + suspendMs;
    payload.suspendedForSeconds = suspendMs / 1000;
  }
  log.warn({ subscriptionId: sub.id, message: failure, suspended: payload.suspendedForSeconds }, 'webhook delivery failed');
  await recordCall(sub.id, payload, health);
}

/**
 * Write one delivery-history row and, every so often, delete the
 * subscription's rows beyond the newest `WEBHOOK_HISTORY_KEEP`. Best effort:
 * history must never fail or hold up a delivery slot's release.
 */
async function recordCall(
  subscriptionId: string,
  payload: Record<string, unknown>,
  health: SubscriptionHealth | null,
  responseStatus: number | null = null,
): Promise<void> {
  const tracked = health ?? healthOf(subscriptionId);
  try {
    await prisma.webhookCall.create({
      data: { subscriptionId, payload: payload as object, responseStatus, attempts: 1 },
    });
    if (++tracked.sincePrune < WEBHOOK_HISTORY_PRUNE_EVERY) return;
    tracked.sincePrune = 0;
    const [oldestKept] = await prisma.webhookCall.findMany({
      where: { subscriptionId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: WEBHOOK_HISTORY_KEEP - 1,
      take: 1,
      select: { createdAt: true },
    });
    if (oldestKept) {
      await prisma.webhookCall.deleteMany({ where: { subscriptionId, createdAt: { lt: oldestKept.createdAt } } });
    }
  } catch {
    // The subscription may have been deleted meanwhile (foreign key), or the database is busy.
  }
}

// ─── Test hooks ─────────────────────────────────────────────────────────

/** Test-only: what is queued and running right now. */
export function _webhookQueueStats(): { active: number; queuedEvents: number; queuedBytes: number; orgs: number } {
  return { active: state.active, queuedEvents: state.queuedEvents, queuedBytes: state.queuedBytes, orgs: state.orgs.size };
}

/** Test-only: resolves once nothing is queued or running. */
export function _webhookQueueIdle(): Promise<void> {
  if (state.active === 0 && state.orgs.size === 0 && !state.pumpScheduled) return Promise.resolve();
  return new Promise((resolve) => state.idleWaiters.push(resolve));
}

/** Test-only: forget every subscription's failure and pruning state. */
export function _resetWebhookHealth(): void {
  state.health.clear();
}
