/**
 * Outbound webhook dispatcher. Every committed audit event is POSTed to the
 * org's active subscriptions. Each delivery is signed with HMAC-SHA256 over
 * the JSON body using the subscription's `secret`, surfaced in the
 * `X-DocuRidge-Signature` header as `sha256=<hex>`. The receiver verifies by
 * re-computing the HMAC and constant-time comparing.
 *
 * Webhooks are BEST EFFORT: at most once, never retried, dropped when a
 * bound is reached, and what is queued is lost on a restart. Every event
 * that was not delivered for a reason other than a restart leaves a counted
 * note in the subscription's delivery history. Integrators that need every
 * event reconcile against the API.
 *
 * Subscriptions, receivers and the rate of events are all chosen by an org
 * admin, and open registration makes anyone one, as many times as they
 * like. So nothing here grows with what tenants ask for, and nothing one
 * set of tenants does takes another tenant's share (numbers in `limits.ts`):
 *
 *   - `dispatchWebhooks` only serializes the event and puts it on a bounded
 *     in-memory queue. No database or network work starts on the caller's
 *     stack, so a signing action never waits for, or fails with, a webhook.
 *   - An event goes to at most `webhookMaxSubscriptionsPerOrg()` subscriptions,
 *     the org's oldest enabled ones, however many rows it holds.
 *   - QUEUE. An org holds a bounded number of events. The total is bounded
 *     too, and when an arrival would pass it, room is made by dropping the
 *     newest waiting event of the org with the most waiting. So orgs that
 *     fill the queue lose their own events; an org with little waiting is
 *     always let in. Its guaranteed room is the total divided by the number
 *     of orgs holding events.
 *   - LANES. Slots are split into a quick lane and a slow lane. Every
 *     subscription starts in the quick lane, where a delivery may hold a slot
 *     for `WEBHOOK_QUICK_MS` and no longer: one still running then moves to a
 *     free slow-lane slot, or is ended if there is none, and the subscription
 *     is delivered through the slow lane until it has answered quickly a
 *     (doubling) number of times in a row. Receivers that hold connections
 *     open therefore share the slow lane with each other, whatever their
 *     number, and a quick-lane slot comes free within `WEBHOOK_QUICK_MS`.
 *   - ORDER. Within a lane a free slot goes to the org that has used the
 *     least lane time (start-time fair queuing: an org that was idle starts
 *     level with the others, it does not bank credit). In the quick lane an
 *     org one of whose deliveries overran is "struck" for a while: struck
 *     orgs together have a fixed few of the lane's slots and never more. So
 *     an org whose receivers answer at once shares the other slots only
 *     with orgs like itself, however many struck orgs there are. The one
 *     exception is an org with no overrun on record yet: each such org can
 *     hold a slot for `WEBHOOK_QUICK_MS` once, ahead of another org, before
 *     it is struck.
 *   - An org's slow subscriptions never hold up its quick ones: past a small
 *     backlog, events are not queued for the slow ones (counted and noted).
 *   - A receiver has one deadline for lookup, connect and response headers,
 *     counted from when its delivery holds every shared thing it needs. No
 *     response body is read. Names are resolved as described in `dns-gate.ts`.
 *   - A subscription that fails `WEBHOOK_SUSPEND_AFTER_FAILURES` deliveries
 *     in a row is suspended for a period that doubles while it keeps
 *     failing; skipped events are counted and noted when it is next tried.
 *     Only the receiver's own failures count: never a wait or an end caused
 *     by congestion here. This state is in memory: a restart forgets it.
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
import { webhookResolver } from './dns-gate';
import {
  WEBHOOK_DELIVERY_ORDER,
  WEBHOOK_DELIVERY_TIMEOUT_MS,
  WEBHOOK_DNS_GATE_WAIT_MS,
  WEBHOOK_EVENT_MAX_BYTES,
  WEBHOOK_GLOBAL_QUEUE_BYTES,
  WEBHOOK_GLOBAL_QUEUE_EVENTS,
  WEBHOOK_HISTORY_KEEP,
  WEBHOOK_HISTORY_PRUNE_EVERY,
  WEBHOOK_LOAD_TIMEOUT_MS,
  WEBHOOK_ORG_QUEUE_BYTES,
  WEBHOOK_ORG_QUEUE_EVENTS,
  WEBHOOK_ORG_QUICK_CONCURRENCY,
  WEBHOOK_ORG_SLOW_BACKLOG,
  WEBHOOK_ORG_SLOW_CONCURRENCY,
  WEBHOOK_QUICK_CONCURRENCY,
  WEBHOOK_QUICK_MS,
  WEBHOOK_REQUICK_AFTER,
  WEBHOOK_REQUICK_AFTER_MAX,
  WEBHOOK_SLOW_CONCURRENCY,
  WEBHOOK_STRIKE_MEMORY_MAX_MS,
  WEBHOOK_STRIKE_MEMORY_MS,
  WEBHOOK_STRIKE_RESET_MS,
  WEBHOOK_STRUCK_QUICK_SLOTS,
  WEBHOOK_SUSPEND_AFTER_FAILURES,
  WEBHOOK_SUSPEND_BASE_MS,
  WEBHOOK_SUSPEND_MAX_MS,
  WEBHOOK_TRACKED_ORGS,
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

// ─── State ──────────────────────────────────────────────────────────────

type Lane = 'quick' | 'slow';
const LANES: readonly Lane[] = ['quick', 'slow'];

function laneCapacity(lane: Lane): number {
  return lane === 'quick' ? WEBHOOK_QUICK_CONCURRENCY : WEBHOOK_SLOW_CONCURRENCY;
}
function orgLaneCapacity(lane: Lane): number {
  return lane === 'quick' ? WEBHOOK_ORG_QUICK_CONCURRENCY : WEBHOOK_ORG_SLOW_CONCURRENCY;
}
/** Charged when a task starts and corrected when it ends, so an org's second slot is not free. */
function laneEstimateSeconds(lane: Lane): number {
  return (lane === 'quick' ? WEBHOOK_QUICK_MS : WEBHOOK_DELIVERY_TIMEOUT_MS) / 1000;
}

interface QueuedEvent {
  org: OrgQueue;
  type: string;
  envelopeId: string;
  /** The JSON every subscription receives, serialized once. */
  body: string;
  bytes: number;
  /** Deliveries of this event queued or running. */
  remaining: number;
  finished: boolean;
  /** Called once the event has been delivered, skipped or dropped. */
  done?: () => void;
}

interface Subscription {
  id: string;
  url: string;
  secret: string;
}

interface Job {
  sub: Subscription;
  event: QueuedEvent;
}

/** What scheduling remembers about an org after its queue has emptied. */
interface OrgStanding {
  /** Lane time used, in seconds, on that lane's clock (the start tag of start-time fair queuing). */
  tag: Record<Lane, number>;
  /** Quick-lane overruns and load timeouts, and until when they count against the org. */
  strikes: number;
  struckUntil: number;
  lastStrikeAt: number;
  /** Sequence number of its last start. Breaks remaining ties: least recently served first. */
  lastServed: number;
}

interface OrgQueue {
  id: string;
  /** Events not yet turned into deliveries. */
  events: QueuedEvent[];
  /** Events and bytes held: waiting, or with deliveries queued or running. */
  held: number;
  heldBytes: number;
  /** Deliveries not yet started. Quick: at most the subscription limit. Slow: at most the backlog. */
  jobs: Record<Lane, Job[]>;
  active: Record<Lane, number>;
  loading: boolean;
  /** Whether the last load found a quick-lane subscription (see `canLoad`). */
  hasQuickSubs: boolean;
  /** Events refused or evicted since the last report to the delivery history. */
  dropped: number;
  standing: OrgStanding;
}

interface SubscriptionHealth {
  failures: number;
  suspendedUntil: number;
  /** The one delivery let through after a suspension ends is in flight. */
  probing: boolean;
  /** Delivered through the slow lane. */
  slow: boolean;
  /** Quick answers in a row, and how many take it back to the quick lane. */
  quickStreak: number;
  requickAfter: number;
  overruns: number;
  /** Events not delivered since the last note in the history. */
  skippedSuspended: number;
  skippedSlow: number;
  /** History rows written since the last prune; starts at the interval so the first row prunes. */
  sincePrune: number;
}

interface DispatchState {
  /** Orgs holding events or a report to make. */
  orgs: Map<string, OrgQueue>;
  lanes: Record<Lane, { active: number; vtime: number }>;
  /** Quick-lane slots held by tasks of orgs that were struck when they started. */
  struckActive: number;
  held: number;
  heldBytes: number;
  seq: number;
  pumpScheduled: boolean;
  /** Least recently used first. */
  health: Map<string, SubscriptionHealth>;
  standing: Map<string, OrgStanding>;
  idleWaiters: Array<() => void>;
}

// Shared through globalThis for the reason given in `pdf-worker/runner.ts`:
// a production build can hold several instances of this module, and these
// are limits for the process.
const STATE = Symbol.for('docuridge.webhooks.dispatch.v2');

const state: DispatchState = ((globalThis as Record<symbol, unknown>)[STATE] ??= {
  orgs: new Map(),
  lanes: { quick: { active: 0, vtime: 0 }, slow: { active: 0, vtime: 0 } },
  struckActive: 0,
  held: 0,
  heldBytes: 0,
  seq: 0,
  pumpScheduled: false,
  health: new Map(),
  standing: new Map(),
  idleWaiters: [],
}) as DispatchState;

/** Get-and-touch in a map kept in least-recently-used order, forgetting the oldest past `limit`. */
function remembered<T>(map: Map<string, T>, key: string, limit: number, create: () => T): T {
  let value = map.get(key);
  if (value) map.delete(key);
  else value = create();
  map.set(key, value);
  // Forgetting only makes a subscription or org start afresh; every bound still holds.
  if (map.size > limit) map.delete(map.keys().next().value!);
  return value;
}

function healthOf(subscriptionId: string): SubscriptionHealth {
  return remembered(state.health, subscriptionId, WEBHOOK_TRACKED_SUBSCRIPTIONS, () => ({
    failures: 0,
    suspendedUntil: 0,
    probing: false,
    slow: false,
    quickStreak: 0,
    requickAfter: WEBHOOK_REQUICK_AFTER,
    overruns: 0,
    skippedSuspended: 0,
    skippedSlow: 0,
    sincePrune: WEBHOOK_HISTORY_PRUNE_EVERY,
  }));
}

function orgQueue(orgId: string): OrgQueue {
  let org = state.orgs.get(orgId);
  if (!org) {
    org = {
      id: orgId,
      events: [],
      held: 0,
      heldBytes: 0,
      jobs: { quick: [], slow: [] },
      active: { quick: 0, slow: 0 },
      loading: false,
      hasQuickSubs: true,
      dropped: 0,
      // An org not seen before counts as just served, so among orgs level on
      // lane time the ones with a record go first.
      standing: remembered(state.standing, orgId, WEBHOOK_TRACKED_ORGS, () => ({
        tag: { quick: 0, slow: 0 },
        strikes: 0,
        struckUntil: 0,
        lastStrikeAt: 0,
        lastServed: ++state.seq,
      })),
    };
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

  const fitsOrg =
    bytes <= WEBHOOK_EVENT_MAX_BYTES &&
    org.held < WEBHOOK_ORG_QUEUE_EVENTS &&
    org.heldBytes + bytes <= WEBHOOK_ORG_QUEUE_BYTES;
  if (!fitsOrg || !makeRoom(org, bytes)) {
    countDropped(org);
    done?.();
    return;
  }

  org.events.push({ org, type: event.type, envelopeId: event.envelopeId, body, bytes, remaining: 0, finished: false, done });
  org.held++;
  org.heldBytes += bytes;
  state.held++;
  state.heldBytes += bytes;
  schedulePump();
}

/**
 * Make the total bounds hold for an arrival of `bytes` from `arriving`, by
 * dropping the newest waiting event of whichever org has the most waiting.
 * False when the arriving org is itself (one of) the fullest: then it is
 * its own arrival that goes.
 */
function makeRoom(arriving: OrgQueue, bytes: number): boolean {
  // A few evictions always suffice for the event bound; the byte bound could
  // take many small ones, and an arrival is not worth an unbounded scan.
  for (let evictions = 0; evictions <= 8; evictions++) {
    const overEvents = state.held >= WEBHOOK_GLOBAL_QUEUE_EVENTS;
    const overBytes = state.heldBytes + bytes > WEBHOOK_GLOBAL_QUEUE_BYTES;
    if (!overEvents && !overBytes) return true;
    let fullest: OrgQueue | null = null;
    for (const org of state.orgs.values()) {
      if (org.events.length === 0) continue;
      if (
        !fullest ||
        org.events.length > fullest.events.length ||
        (org.events.length === fullest.events.length && activeStrikes(org) > activeStrikes(fullest))
      ) {
        fullest = org;
      }
    }
    if (!fullest || fullest === arriving || fullest.events.length <= arriving.events.length) return false;
    const evicted = fullest.events.pop()!;
    countDropped(fullest);
    finishEvent(evicted);
  }
  return false;
}

function countDropped(org: OrgQueue): void {
  // One log line per run of drops; the count reaches the delivery history when the org is next worked.
  if (org.dropped === 0) log.warn({ orgId: org.id }, 'webhook queue full, dropping events');
  org.dropped++;
  schedulePump();
}

/** Give back the queue room an event held and tell whoever waits for it. Once per event. */
function finishEvent(event: QueuedEvent): void {
  if (event.finished) return;
  event.finished = true;
  event.org.held--;
  event.org.heldBytes -= event.bytes;
  state.held--;
  state.heldBytes -= event.bytes;
  event.done?.();
}

// ─── Scheduling ─────────────────────────────────────────────────────────

/** A slot held by a task. Its lane changes when a quick-lane delivery overruns into the slow lane. */
interface Slot {
  org: OrgQueue;
  lane: Lane;
  startedAt: number;
  /** Seconds already charged to the org for this lane at the start. */
  charged: number;
  /** Holds one of the quick lane's slots as a struck org. */
  struck: boolean;
}

/** Strikes that still count against the org; 0 for an org in good standing. */
function activeStrikes(org: OrgQueue): number {
  return Date.now() < org.standing.struckUntil ? org.standing.strikes : 0;
}

function schedulePump(): void {
  if (state.pumpScheduled) return;
  state.pumpScheduled = true;
  // Off the caller's stack: the first query starts after the request that committed the event has moved on.
  setImmediate(() => {
    state.pumpScheduled = false;
    pump();
  });
}

/**
 * Whether the org's next event may be turned into deliveries: not while its
 * quick-lane deliveries of earlier events are still waiting, and not while
 * its slow backlog is full unless it has quick subscriptions to serve (the
 * slow ones are then skipped for that event, and counted).
 */
function canLoad(org: OrgQueue): boolean {
  if (org.loading || org.jobs.quick.length > 0) return false;
  if (org.events.length === 0 && org.dropped === 0) return false;
  return org.jobs.slow.length < WEBHOOK_ORG_SLOW_BACKLOG || org.hasQuickSubs;
}

/** Queue a delivery in its subscription's lane, or count it as skipped when the slow backlog is full. */
function queueJob(org: OrgQueue, job: Job, counted: boolean): void {
  const health = healthOf(job.sub.id);
  if (!health.slow) {
    org.jobs.quick.push(job);
  } else if (org.jobs.slow.length < WEBHOOK_ORG_SLOW_BACKLOG) {
    org.jobs.slow.push(job);
  } else {
    health.skippedSlow++;
    if (counted && --job.event.remaining === 0) finishEvent(job.event);
    return;
  }
  if (!counted) job.event.remaining++;
}

/** The task `org` would run next in `lane`, if it may start one now. */
function nextTask(org: OrgQueue, lane: Lane): ((slot: Slot) => Promise<void>) | null {
  if (org.active[lane] >= orgLaneCapacity(lane)) return null;
  if (lane === 'quick') {
    // A delivery queued here whose subscription has since overrun goes to the slow lane instead.
    while (org.jobs.quick.length > 0 && healthOf(org.jobs.quick[0]!.sub.id).slow) {
      queueJob(org, org.jobs.quick.shift()!, true);
    }
  }
  const job = org.jobs[lane][0];
  if (job) {
    return (slot) => {
      org.jobs[lane].shift();
      return deliver(job, slot).finally(() => {
        if (--job.event.remaining === 0) finishEvent(job.event);
      });
    };
  }
  // Loading is a database query of ours, not a receiver: it runs in the quick lane.
  if (lane === 'quick' && canLoad(org)) return () => loadNextEvent(org);
  return null;
}

function isIdle(org: OrgQueue): boolean {
  return (
    org.held === 0 && org.dropped === 0 && !org.loading &&
    org.active.quick === 0 && org.active.slow === 0
  );
}

function pump(): void {
  for (const lane of LANES) {
    const laneState = state.lanes[lane];
    while (laneState.active < laneCapacity(lane)) {
      // Per class (in good standing, struck): the org with the least lane
      // time used. An org behind the lane's clock (it was idle) counts from
      // the clock, so idleness banks no credit. Only the quick lane has classes.
      type Pick = { org: OrgQueue; task: (slot: Slot) => Promise<void>; tag: number; strikes: number };
      let good: Pick | null = null;
      let struck: Pick | null = null;
      for (const org of state.orgs.values()) {
        if (isIdle(org)) {
          state.orgs.delete(org.id);
          continue;
        }
        const task = nextTask(org, lane);
        if (!task) continue;
        const tag = Math.max(org.standing.tag[lane], laneState.vtime);
        const strikes = lane === 'quick' ? activeStrikes(org) : 0;
        const best: Pick | null = strikes > 0 ? struck : good;
        if (
          !best ||
          strikes < best.strikes ||
          (strikes === best.strikes &&
            (tag < best.tag || (tag === best.tag && org.standing.lastServed < best.org.standing.lastServed)))
        ) {
          const pick: Pick = { org, task, tag, strikes };
          if (strikes > 0) struck = pick;
          else good = pick;
        }
      }
      // Struck orgs have a few slots of their own: sure of them, so they are
      // slowed and not starved, and held to them even when the rest are
      // free, so an org in good standing never finds the lane full of them.
      const next: Pick | null = struck && state.struckActive < WEBHOOK_STRUCK_QUICK_SLOTS ? struck : good;
      if (!next) break;
      start(next.org, lane, next.task, next.tag, next.strikes > 0);
    }
  }
  if (state.lanes.quick.active === 0 && state.lanes.slow.active === 0 && state.orgs.size === 0) {
    for (const wake of state.idleWaiters.splice(0)) wake();
  }
}

function start(org: OrgQueue, lane: Lane, task: (slot: Slot) => Promise<void>, tag: number, struck: boolean): void {
  const charged = laneEstimateSeconds(lane);
  // The clock follows the orgs in good standing; a struck org served from
  // its own few slots must not drag it forward.
  if (!struck) state.lanes[lane].vtime = tag;
  org.standing.tag[lane] = tag + charged;
  org.standing.lastServed = ++state.seq;
  const slot: Slot = { org, lane, startedAt: Date.now(), charged, struck };
  org.active[lane]++;
  state.lanes[lane].active++;
  if (struck) state.struckActive++;
  void task(slot)
    .catch((err) => {
      log.error({ orgId: org.id, err: err instanceof Error ? err.message : String(err) }, 'webhook task failed');
    })
    .finally(() => {
      settleCharge(slot);
      org.active[slot.lane]--;
      state.lanes[slot.lane].active--;
      if (slot.struck) state.struckActive--;
      pump();
    });
}

/** Replace the charge made at the start with the time the slot was really held in its lane. */
function settleCharge(slot: Slot): void {
  const used = Math.max(0, Date.now() - slot.startedAt) / 1000;
  slot.org.standing.tag[slot.lane] += used - slot.charged;
}

function strike(org: OrgQueue): void {
  const standing = org.standing;
  const now = Date.now();
  if (now - standing.lastStrikeAt > WEBHOOK_STRIKE_RESET_MS) standing.strikes = 0;
  standing.strikes++;
  standing.lastStrikeAt = now;
  standing.struckUntil =
    now + Math.min(WEBHOOK_STRIKE_MEMORY_MS * 2 ** Math.min(standing.strikes - 1, 30), WEBHOOK_STRIKE_MEMORY_MAX_MS);
}

/**
 * A quick-lane delivery has used its time. Move its slot to the slow lane
 * if one is free there (false if not), freeing the quick-lane slot at once.
 */
function moveToSlowLane(slot: Slot): boolean {
  if (slot.lane !== 'quick' || state.lanes.slow.active >= WEBHOOK_SLOW_CONCURRENCY) return false;
  settleCharge(slot);
  slot.org.active.quick--;
  state.lanes.quick.active--;
  if (slot.struck) state.struckActive--;
  slot.struck = false;
  slot.lane = 'slow';
  slot.startedAt = Date.now();
  slot.charged = 0;
  // Level with the slow lane's clock, like any org arriving there.
  slot.org.standing.tag.slow = Math.max(slot.org.standing.tag.slow, state.lanes.slow.vtime);
  slot.org.active.slow++;
  state.lanes.slow.active++;
  schedulePump();
  return true;
}

// ─── Work ───────────────────────────────────────────────────────────────

class LoadTimeoutError extends Error {}

/**
 * Take the org's next event off the queue and turn it into deliveries, one
 * per subscription that wants it; first report any events dropped since the
 * last time.
 */
async function loadNextEvent(org: OrgQueue): Promise<void> {
  org.loading = true;
  const dropped = org.dropped;
  org.dropped = 0;
  const event = org.events.shift();
  let timer: NodeJS.Timeout | undefined;
  try {
    // The limit applies here too, not only when a subscription is created:
    // an org that holds more rows than the limit still costs at most this
    // many deliveries per event.
    const subs = await Promise.race([
      prisma.webhookSubscription.findMany({
        where: { orgId: org.id, enabled: true },
        orderBy: WEBHOOK_DELIVERY_ORDER,
        take: webhookMaxSubscriptionsPerOrg(),
        select: { id: true, url: true, secret: true, events: true },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LoadTimeoutError('loading subscriptions timed out')), WEBHOOK_LOAD_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    org.hasQuickSubs = subs.some((sub) => !healthOf(sub.id).slow);
    if (dropped > 0) {
      log.warn({ orgId: org.id, dropped }, 'webhook events dropped (queue full)');
      for (const sub of subs) {
        await recordCall(sub.id, {
          error: `not delivered: ${dropped} ${dropped === 1 ? 'event' : 'events'} dropped, delivery queue full`,
        }, null);
      }
    }
    if (!event) return;
    for (const sub of subs) {
      // Per-subscription event filter: empty array means "all events".
      if (sub.events.length > 0 && !sub.events.includes(event.type)) continue;
      queueJob(org, { sub, event }, false);
    }
    if (event.remaining === 0) finishEvent(event);
  } catch (err) {
    clearTimeout(timer);
    // The event is lost, and with the database not answering there is nowhere to note it but the log.
    if (event) finishEvent(event);
    log.error({ orgId: org.id, lostEvents: (event ? 1 : 0) + dropped }, 'webhook events lost: subscriptions could not be loaded');
    if (err instanceof LoadTimeoutError) strike(org);
    throw err;
  } finally {
    org.loading = false;
  }
}

/**
 * The two timers of a delivery, both stopped while it waits for something
 * shared (see `dns-gate.ts`) and started afresh afterwards.
 */
function receiverClock(slot: Slot, onQuickOverrun: () => void, onDeadline: () => void) {
  let quickTimer: NodeJS.Timeout | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let startedAt = 0;
  const clock = {
    resume() {
      startedAt = Date.now();
      deadlineTimer = setTimeout(onDeadline, WEBHOOK_DELIVERY_TIMEOUT_MS);
      if (slot.lane === 'quick') quickTimer = setTimeout(onQuickOverrun, WEBHOOK_QUICK_MS);
    },
    pause() {
      clearTimeout(quickTimer);
      clearTimeout(deadlineTimer);
    },
    /** Stop for good; returns the receiver's time since the clock last started. */
    stop(): number {
      clock.pause();
      return Date.now() - startedAt;
    },
  };
  return clock;
}

async function deliver(job: Job, slot: Slot): Promise<void> {
  const { sub, event } = job;
  const health = healthOf(sub.id);
  const suspended = health.failures >= WEBHOOK_SUSPEND_AFTER_FAILURES;
  // Suspended: skipped and counted, without a history row each, or a dead receiver would still cost a write per event.
  // Once the suspension has run out, exactly one delivery is let through to find out.
  if (suspended && (Date.now() < health.suspendedUntil || health.probing)) {
    health.skippedSuspended++;
    return;
  }
  if (suspended) health.probing = true;
  await noteSkipped(sub.id, health);

  const signature = createHmac('sha256', sub.secret).update(event.body).digest('hex');
  const ctrl = new AbortController();
  let ended: 'deadline' | 'congestion' | null = null;
  let overran = false;
  const clock = receiverClock(
    slot,
    () => {
      // Its time in the quick lane is up, whatever happens to the request.
      overran = true;
      health.slow = true;
      health.quickStreak = 0;
      strike(slot.org);
      if (!moveToSlowLane(slot)) {
        ended = 'congestion';
        ctrl.abort();
      }
    },
    () => {
      ended = 'deadline';
      ctrl.abort();
    },
  );
  const resolver = webhookResolver(event.org.id, ctrl.signal, { clock });
  let failure: string | null = null;
  let congestion: string | null = null;
  let status: number | null = null;
  clock.resume();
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
      // The deadline is the clock's; this one only backstops it, past the longest wait for a lookup slot.
      {
        resolve: resolver.resolve,
        discardResponseBody: true,
        timeoutMs: 2 * WEBHOOK_DELIVERY_TIMEOUT_MS + WEBHOOK_DNS_GATE_WAIT_MS,
      },
    );
    status = res.status;
    if (!res.ok) failure = `HTTP ${res.status}`;
  } catch (err) {
    if (resolver.starved()) congestion = 'not delivered: name resolution busy';
    else if (ended === 'congestion') {
      congestion = `not delivered: no answer within ${WEBHOOK_QUICK_MS / 1000} s and every slot for slower receivers was in use`;
    } else if (err instanceof OutboundRefusedError) failure = `refused target (${err.reason})`;
    else if (ended === 'deadline') failure = `no response within ${WEBHOOK_DELIVERY_TIMEOUT_MS / 1000} s`;
    else failure = err instanceof Error ? err.message : String(err);
  }
  const took = clock.stop();

  health.probing = false;
  if (congestion !== null) {
    // Ours, not the receiver's: recorded, never counted toward suspension.
    log.warn({ subscriptionId: sub.id, message: congestion }, 'webhook delivery ended by congestion');
    await recordCall(sub.id, { error: congestion }, health);
    return;
  }

  if (overran) {
    // Twice as many quick answers to get back each time, so overrunning cannot be made a habit.
    health.requickAfter = Math.min(WEBHOOK_REQUICK_AFTER * 2 ** Math.min(health.overruns++, 30), WEBHOOK_REQUICK_AFTER_MAX);
  } else if (took <= WEBHOOK_QUICK_MS) {
    if (health.slow && ++health.quickStreak >= health.requickAfter) {
      health.slow = false;
      health.quickStreak = 0;
    }
  } else {
    health.quickStreak = 0;
  }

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

/** One history row for the events skipped since the last one, so the admin can see they were not delivered. */
async function noteSkipped(subscriptionId: string, health: SubscriptionHealth): Promise<void> {
  const { skippedSuspended, skippedSlow } = health;
  health.skippedSuspended = 0;
  health.skippedSlow = 0;
  const events = (n: number) => `${n} ${n === 1 ? 'event' : 'events'}`;
  if (skippedSuspended > 0) {
    await recordCall(subscriptionId, { error: `not delivered: ${events(skippedSuspended)} skipped while suspended` }, health);
  }
  if (skippedSlow > 0) {
    await recordCall(subscriptionId, {
      error: `not delivered: ${events(skippedSlow)} skipped, the receiver answers more slowly than events arrive`,
    }, health);
  }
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

/** Test-only: what is held and running right now. */
export function _webhookQueueStats(): {
  active: number;
  activeQuick: number;
  activeSlow: number;
  queuedEvents: number;
  queuedBytes: number;
  orgs: number;
} {
  return {
    active: state.lanes.quick.active + state.lanes.slow.active,
    activeQuick: state.lanes.quick.active,
    activeSlow: state.lanes.slow.active,
    queuedEvents: state.held,
    queuedBytes: state.heldBytes,
    orgs: state.orgs.size,
  };
}

/** Test-only: resolves once nothing is queued or running. */
export function _webhookQueueIdle(): Promise<void> {
  if (state.lanes.quick.active === 0 && state.lanes.slow.active === 0 && state.orgs.size === 0 && !state.pumpScheduled) {
    return Promise.resolve();
  }
  return new Promise((resolve) => state.idleWaiters.push(resolve));
}

/** Test-only: drop everything not yet started (running deliveries finish on their own). */
export function _dropWebhookQueues(): void {
  for (const org of state.orgs.values()) {
    for (const event of org.events.splice(0)) finishEvent(event);
    for (const lane of LANES) {
      for (const job of org.jobs[lane].splice(0)) {
        if (--job.event.remaining === 0) finishEvent(job.event);
      }
    }
    org.dropped = 0;
  }
  schedulePump();
}

/** Test-only: a subscription's lane and its count of consecutive failures. */
export function _webhookSubscriptionState(subscriptionId: string): { lane: 'quick' | 'slow'; failures: number } {
  const health = state.health.get(subscriptionId);
  return { lane: health?.slow ? 'slow' : 'quick', failures: health?.failures ?? 0 };
}

/** Test-only: an org's scheduling record, and the lanes' clocks. */
export function _webhookOrgStanding(orgId: string): { strikes: number; quick: number; slow: number; quickClock: number; slowClock: number } {
  const standing = state.standing.get(orgId);
  return {
    strikes: standing && Date.now() < standing.struckUntil ? standing.strikes : 0,
    quick: standing?.tag.quick ?? 0,
    slow: standing?.tag.slow ?? 0,
    quickClock: state.lanes.quick.vtime,
    slowClock: state.lanes.slow.vtime,
  };
}

/** Test-only: forget every subscription's and org's record. */
export function _resetWebhookHealth(): void {
  state.health.clear();
  state.standing.clear();
  state.lanes.quick.vtime = 0;
  state.lanes.slow.vtime = 0;
}
