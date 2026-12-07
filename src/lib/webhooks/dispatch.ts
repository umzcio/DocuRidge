/**
 * Outbound webhook dispatcher. Every committed audit event is POSTed to the
 * org's active subscriptions. Each delivery is signed with HMAC-SHA256 over
 * the JSON body using the subscription's `secret`, surfaced in the
 * `X-DocuRidge-Signature` header as `sha256=<hex>`. The receiver verifies by
 * re-computing the HMAC and constant-time comparing.
 *
 * Webhooks are BEST EFFORT: never retried after an answer or a failure,
 * dropped when a bound is reached, and what is queued is lost on a restart.
 * Every event not delivered for a reason other than a restart leaves a
 * counted note in the subscription's delivery history. A receiver can see
 * the same delivery twice in one case: a request cut off for holding a
 * quick-lane slot too long is sent again through the slow lane, with the
 * same `X-DocuRidge-Delivery` id. Integrators that need every event
 * reconcile against the API.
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
 *   - QUEUE. An event is charged to its org from arrival until its last
 *     delivery has ended, whatever form it is in meanwhile. An org's charge
 *     is bounded, and so is the total; when an arrival would pass the total,
 *     room is made out of the org charged the most (`makeRoom`). Apart from
 *     that, every org has a small floor of its own that no other org can
 *     use up or take. The number of orgs holding queue state is bounded
 *     (`admitOrg`), which bounds the floors; no org is put out of that
 *     table for another, so with it full an org without a place has its
 *     events refused (counted, and noted in its history) until one is free.
 *   - A delivery is sent to the subscription as it is when it is sent, not
 *     as it was when the event was queued: paused or deleted since, it is
 *     not sent; with a new URL or secret, those are used (`currentSubscription`).
 *   - LANES. Slots are split into a quick lane and a slow lane. Every
 *     subscription starts in the quick lane, where a delivery may hold a
 *     slot for a short, fixed time and no longer: one still running then
 *     moves to a slow-lane slot or is cut off and sent again from the slow
 *     lane's queue, and a subscription that keeps doing so is delivered
 *     through the slow lane until it answers quickly again. Receivers that
 *     hold connections open therefore share the slow lane with each other,
 *     whatever their number.
 *   - ORDER. In the quick lane an org with no recent overrun is served
 *     before any org with one, and orgs with several ("struck") are held to
 *     a few reserved slots. Among orgs with overruns, fewer go first, but
 *     every other start goes to the one that has waited longest, so none is
 *     starved by another with fewer. Within the same standing, and in the slow lane,
 *     a free slot goes to the org that has used the least lane time
 *     (start-time fair queuing: an org that was idle starts level with the
 *     others, it banks no credit).
 *   - An org's slow subscriptions never hold up its quick ones: past a small
 *     backlog, events are not queued for the slow ones (counted and noted).
 *   - A receiver has one deadline for lookup, connect and response headers,
 *     counted from when its delivery holds every shared thing it needs. No
 *     response body is read. The deadline and the quick-lane cut-off end the
 *     delivery and give back its slot themselves (`endsWith`), whether or
 *     not the request has ended. Names are resolved as described in `dns-gate.ts`.
 *   - A subscription that fails `WEBHOOK_SUSPEND_AFTER_FAILURES` deliveries
 *     in a row is suspended for a period that doubles while it keeps
 *     failing; skipped events are counted and noted when it is next tried.
 *     Only the receiver's own failures count: never a wait or a cut-off
 *     caused by congestion here.
 *   - Delivery history is pruned to the newest `WEBHOOK_HISTORY_KEEP` rows
 *     per subscription.
 *   - Delivery goes through `webhookFetch`, which re-resolves the stored URL,
 *     refuses internal targets, pins the connection to the vetted address and
 *     never follows redirects — the save-time check alone can't stop DNS
 *     that changes later.
 *
 * Standing, lanes and suspensions are in memory: a restart forgets them.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { prisma } from '../prisma';
import { childLogger } from '../logger';
import { webhookFetch } from './url-guard';
import { OutboundRefusedError, type Resolver } from '../net/outbound';
import { webhookResolver, type PublicLookup } from './dns-gate';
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
  WEBHOOK_NOTE_INTERVAL_MS,
  WEBHOOK_ORG_FLOOR_BYTES,
  WEBHOOK_ORG_FLOOR_EVENTS,
  WEBHOOK_ORG_OVERRUNS_MAX,
  WEBHOOK_ORG_OVERRUN_DECAY_MS,
  WEBHOOK_ORG_QUEUE_BYTES,
  WEBHOOK_ORG_QUEUE_EVENTS,
  WEBHOOK_ORG_QUICK_CONCURRENCY,
  WEBHOOK_ORG_SLOW_BACKLOG,
  WEBHOOK_ORG_SLOW_CONCURRENCY,
  WEBHOOK_OVERRUN_QUICK_SLOTS,
  WEBHOOK_QUEUE_ORGS,
  WEBHOOK_QUICK_CONCURRENCY,
  WEBHOOK_QUICK_DNS_MS,
  WEBHOOK_QUICK_MS,
  WEBHOOK_REQUICK_AFTER,
  WEBHOOK_REQUICK_AFTER_MAX,
  WEBHOOK_SLOW_AFTER_OVERRUNS,
  WEBHOOK_SLOW_CONCURRENCY,
  WEBHOOK_STRUCK_AT,
  WEBHOOK_STRUCK_QUICK_SLOTS,
  WEBHOOK_SUBSCRIPTION_READ_RETRY_MS,
  WEBHOOK_SUBSCRIPTION_READ_TIMEOUT_MS,
  WEBHOOK_SUB_OVERRUN_DECAY_MS,
  WEBHOOK_SUSPEND_AFTER_FAILURES,
  WEBHOOK_SUSPEND_BASE_MS,
  WEBHOOK_SUSPEND_MAX_MS,
  WEBHOOK_TAG_LEAD_MAX_S,
  WEBHOOK_TRACKED_ORGS,
  WEBHOOK_TRACKED_SUBSCRIPTIONS,
  WEBHOOK_TURNED_AWAY_ORGS,
  WEBHOOK_TURNED_AWAY_PER_PASS,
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
  /** Arrival order across all orgs: the larger, the newer. */
  seq: number;
  type: string;
  envelopeId: string;
  /** The JSON every subscription receives, serialized once. */
  body: string;
  bytes: number;
  /** Charged to its org's floor, not to the shared totals: never dropped to make room. */
  floor: boolean;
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
  /** The `X-DocuRidge-Delivery` id; the same if the delivery has to be sent again. */
  deliveryId: string;
  /** Cut off in the quick lane: this delivery goes through the slow lane whatever its subscription's lane. */
  slowOnce: boolean;
  /** Failed reads of its subscription's row so far, and until when it waits before the next (see `currentSubscription`). */
  readFailures: number;
  notBefore: number;
}

/** A count that drops by one per `decayMs` without an addition. */
interface DecayingCount {
  count: number;
  at: number;
}

function currentCount(c: DecayingCount, decayMs: number): number {
  return Math.max(0, c.count - (Date.now() - c.at) / decayMs);
}
/** The whole number it stands at: 1 from the moment of the first addition until it has fully decayed. */
function standsAt(c: DecayingCount, decayMs: number): number {
  return Math.ceil(currentCount(c, decayMs) - 1e-9) || 0;
}
function addOne(c: DecayingCount, decayMs: number, max: number): void {
  c.count = Math.min(currentCount(c, decayMs) + 1, max);
  c.at = Date.now();
}

/** What scheduling remembers about an org after its queue has emptied. */
interface OrgStanding {
  /** Lane time used, in seconds, on that lane's clock (the start tag of start-time fair queuing). */
  tag: Record<Lane, number>;
  /** Recent quick-lane overruns and load timeouts. See `WEBHOOK_STRUCK_AT`. */
  overruns: DecayingCount;
  /** Sequence number of its last start. Breaks ties: least recently served first. */
  lastServed: number;
}

interface OrgQueue {
  id: string;
  /** Events not yet turned into deliveries. */
  events: QueuedEvent[];
  /**
   * THE CHARGE: events and bytes this org holds against the shared totals,
   * in any form. An event is counted from arrival until its last delivery
   * has ended.
   */
  held: number;
  heldBytes: number;
  /** The same for the events it holds in its floor. */
  floorHeld: number;
  floorBytes: number;
  /** `units()` as last filed in `state.byUnits`. */
  units: number;
  /** Deliveries not yet started. Quick: at most the subscription limit. Slow: at most the backlog. */
  jobs: Record<Lane, Job[]>;
  active: Record<Lane, number>;
  loading: boolean;
  /** Whether the last load found a quick-lane subscription (see `canLoad`). */
  hasQuickSubs: boolean;
  /** Whole events dropped (refused on arrival or evicted while waiting) not yet noted in the history. */
  dropped: number;
  /** Per subscription: deliveries not made, by reason, not yet noted in its history. */
  notes: Map<string, Record<NoteKind, number>>;
  /** When the oldest unwritten note was made; 0 with none. */
  notesSince: number;
  /** Its current entry in each lane's heap of waiting orgs, if it has one (see `reconsider`). */
  waiting: Record<Lane, { filed: boolean; overruns: number; version: number }>;
  standing: OrgStanding;
}

/**
 * Why a delivery was not made: dropped for room, skipped behind a slow
 * receiver, the webhook paused or deleted since, its row unreadable.
 */
type NoteKind = 'full' | 'slow' | 'stopped' | 'unread';

interface SubscriptionHealth {
  failures: number;
  suspendedUntil: number;
  /** The one delivery let through after a suspension ends is in flight. */
  probing: boolean;
  /** Recent quick-lane overruns. */
  overruns: DecayingCount;
  /** Delivered through the slow lane. */
  slow: boolean;
  /** Quick answers in a row while in the slow lane. */
  quickStreak: number;
  /** Events skipped while suspended, not yet noted in the history. */
  skippedSuspended: number;
  /** History rows written since the last prune; starts at the interval so the first row prunes. */
  sincePrune: number;
}

/**
 * An org waiting for a slot in a lane. Ordered by standing (the quick lane's
 * count of recent overruns), then by the start tag of start-time fair
 * queuing, then least recently served first.
 */
interface Waiting {
  org: OrgQueue;
  lane: Lane;
  overruns: number;
  tag: number;
  served: number;
  /** Matches `org.waiting[lane].version` while this entry is the org's current one. */
  version: number;
}

function before(a: Waiting, b: Waiting): boolean {
  if (a.overruns !== b.overruns) return a.overruns < b.overruns;
  if (a.tag !== b.tag) return a.tag < b.tag;
  return a.served < b.served;
}

/** The other order for orgs that have overrun: least recently served first, whatever the count. */
function waitedLonger(a: Waiting, b: Waiting): boolean {
  if (a.served !== b.served) return a.served < b.served;
  return a.tag < b.tag;
}

/**
 * A binary heap of waiting orgs. With thousands of orgs holding work, the
 * next one to serve is found in logarithmic time, not by walking them all
 * each time a slot comes free: that walk would be the tenants' to make
 * arbitrarily long.
 */
class WaitingHeap {
  private items: Waiting[] = [];
  constructor(private readonly before: (a: Waiting, b: Waiting) => boolean) {}
  get size(): number {
    return this.items.length;
  }
  peek(): Waiting | undefined {
    return this.items[0];
  }
  push(entry: Waiting): void {
    const items = this.items;
    let i = items.length;
    items.push(entry);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(entry, items[parent]!)) break;
      items[i] = items[parent]!;
      i = parent;
    }
    items[i] = entry;
  }
  pop(): Waiting | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0 && last) {
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= items.length) break;
        if (child + 1 < items.length && this.before(items[child + 1]!, items[child]!)) child++;
        if (!this.before(items[child]!, last)) break;
        items[i] = items[child]!;
        i = child;
      }
      items[i] = last;
    }
    return top;
  }
  clear(): void {
    this.items.length = 0;
  }
}

interface DispatchState {
  /** Orgs holding events or notes to write. */
  orgs: Map<string, OrgQueue>;
  lanes: Record<Lane, { active: number; vtime: number }>;
  /** Quick-lane slots held by tasks of orgs that had overrun lately when they started. */
  overrunActive: number;
  /**
   * Orgs ready to start something: the quick lane's in good standing and the
   * rest, and the slow lane's. The rest are filed twice, by standing
   * (`overrun`) and by how long they have waited (`overrunAged`), and the
   * two take turns (`agedTurn`; see `pump`).
   */
  waiting: { good: WaitingHeap; overrun: WaitingHeap; overrunAged: WaitingHeap; slow: WaitingHeap };
  agedTurn: boolean;
  held: number;
  heldBytes: number;
  floorHeld: number;
  floorBytes: number;
  /**
   * Events refused because the table of orgs was full: per org, until the
   * count is written to that org's history or the org gets a place; and
   * those that could not even be counted per org, since last logged.
   */
  turnedAway: Map<string, number>;
  turnedAwayUncounted: number;
  /** The timer for the next pass of `reportTurnedAway`, and whether a pass is running. */
  turnedAwayTimer: NodeJS.Timeout | null;
  turnedAwayReporting: boolean;
  /** Orgs by `units()`, for finding the one charged the most without a scan. Index 0 is unused. */
  byUnits: Array<Set<OrgQueue> | undefined>;
  /** No org is filed above this index. */
  topUnits: number;
  seq: number;
  eventSeq: number;
  pumpScheduled: boolean;
  /** Least recently used first. */
  health: Map<string, SubscriptionHealth>;
  standing: Map<string, OrgStanding>;
  idleWaiters: Array<() => void>;
}

// Shared through globalThis for the reason given in `pdf-worker/runner.ts`:
// a production build can hold several instances of this module, and these
// are limits for the process.
const STATE = Symbol.for('docuridge.webhooks.dispatch.v6');
const state: DispatchState = ((globalThis as Record<symbol, unknown>)[STATE] ??= {
  orgs: new Map(),
  lanes: { quick: { active: 0, vtime: 0 }, slow: { active: 0, vtime: 0 } },
  overrunActive: 0,
  waiting: {
    good: new WaitingHeap(before),
    overrun: new WaitingHeap(before),
    overrunAged: new WaitingHeap(waitedLonger),
    slow: new WaitingHeap(before),
  },
  agedTurn: false,
  held: 0,
  heldBytes: 0,
  floorHeld: 0,
  floorBytes: 0,
  turnedAway: new Map(),
  turnedAwayUncounted: 0,
  turnedAwayTimer: null,
  turnedAwayReporting: false,
  byUnits: [],
  topUnits: 0,
  seq: 0,
  eventSeq: 0,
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
    overruns: { count: 0, at: 0 },
    slow: false,
    quickStreak: 0,
    skippedSuspended: 0,
    sincePrune: WEBHOOK_HISTORY_PRUNE_EVERY,
  }));
}

/**
 * The org's queue state, made if it has none. The number of orgs with queue
 * state is bounded, because each has a floor (`WEBHOOK_QUEUE_ORGS` in
 * `limits.ts` gives the resulting bound). An org keeps its place for as
 * long as it holds anything, and none is ever put out for another: an org
 * holding floor events must not lose them to make room, whoever is asking.
 * So with the table full the arriving org is refused (null). The refusal is
 * counted for it (`turnAway`), and when it does get a place the count goes
 * with it into its history.
 */
function admitOrg(orgId: string): OrgQueue | null {
  let org = state.orgs.get(orgId);
  if (!org) {
    if (state.orgs.size >= WEBHOOK_QUEUE_ORGS) {
      turnAway(orgId);
      return null;
    }
    org = {
      id: orgId,
      events: [],
      held: 0,
      heldBytes: 0,
      floorHeld: 0,
      floorBytes: 0,
      units: 0,
      jobs: { quick: [], slow: [] },
      active: { quick: 0, slow: 0 },
      loading: false,
      hasQuickSubs: true,
      dropped: 0,
      notes: new Map(),
      notesSince: 0,
      waiting: {
        quick: { filed: false, overruns: 0, version: 0 },
        slow: { filed: false, overruns: 0, version: 0 },
      },
      // An org not seen before counts as just served, so among orgs level on
      // lane time the ones with a record go first.
      standing: remembered(state.standing, orgId, WEBHOOK_TRACKED_ORGS, () => ({
        tag: { quick: 0, slow: 0 },
        overruns: { count: 0, at: 0 },
        lastServed: ++state.seq,
      })),
    };
    state.orgs.set(orgId, org);
    // What it was refused while it had no place is now its to have noted, like any other drop.
    const refused = state.turnedAway.get(orgId);
    if (refused) {
      state.turnedAway.delete(orgId);
      org.dropped = refused;
      org.notesSince = Date.now();
    }
  }
  return org;
}

/**
 * Count an event refused because the table of orgs is full. Per org while
 * there is room to (a bounded map: an id and a number), so that the count
 * can reach that org's history; otherwise in the log only.
 */
function turnAway(orgId: string): void {
  const counted = state.turnedAway.get(orgId);
  if (counted !== undefined) state.turnedAway.set(orgId, counted + 1);
  else if (state.turnedAway.size < WEBHOOK_TURNED_AWAY_ORGS) state.turnedAway.set(orgId, 1);
  else state.turnedAwayUncounted++;
  if (state.turnedAwayTimer) return;
  state.turnedAwayTimer = setTimeout(() => {
    state.turnedAwayTimer = null;
    void reportTurnedAway();
  }, WEBHOOK_NOTE_INTERVAL_MS);
  state.turnedAwayTimer.unref?.();
}

/**
 * Write turned-away counts to the history of the orgs concerned: the oldest
 * `WEBHOOK_TURNED_AWAY_PER_PASS` of them, one after another, one pass at a
 * time and at most one per `WEBHOOK_NOTE_INTERVAL_MS`. It needs none of the
 * org's queue state (the org has none): its subscription rows are in the
 * database. Outside the lanes, because it is the lanes' orgs that are in
 * the way; bounded by being one sequential pass.
 */
async function reportTurnedAway(): Promise<void> {
  if (state.turnedAwayReporting) return;
  state.turnedAwayReporting = true;
  try {
    if (state.turnedAwayUncounted > 0) {
      log.warn({ events: state.turnedAwayUncounted }, 'webhook events dropped and not noted: too many orgs turned away');
      state.turnedAwayUncounted = 0;
    }
    const batch = [...state.turnedAway.entries()].slice(0, WEBHOOK_TURNED_AWAY_PER_PASS);
    for (const [orgId, refused] of batch) {
      // Unless it has been given a place meanwhile, which took the count with it.
      if (state.turnedAway.get(orgId) === undefined) continue;
      state.turnedAway.delete(orgId);
      log.warn({ orgId, refused }, 'webhook events dropped: too many orgs hold queue state');
      let timer: NodeJS.Timeout | undefined;
      try {
        const subs = await Promise.race([
          prisma.webhookSubscription.findMany({
            where: { orgId, enabled: true },
            orderBy: WEBHOOK_DELIVERY_ORDER,
            take: webhookMaxSubscriptionsPerOrg(),
            select: { id: true },
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new LoadTimeoutError('loading subscriptions timed out')), WEBHOOK_LOAD_TIMEOUT_MS);
          }),
        ]);
        for (const sub of subs) {
          await recordCall(sub.id, {
            error: `not delivered: ${refused} ${refused === 1 ? 'event' : 'events'} dropped, too many organisations had deliveries queued`,
          }, null);
        }
      } catch {
        // The database is not answering: the log line above is all there is.
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    state.turnedAwayReporting = false;
    if (state.turnedAway.size > 0 && !state.turnedAwayTimer) {
      state.turnedAwayTimer = setTimeout(() => {
        state.turnedAwayTimer = null;
        void reportTurnedAway();
      }, WEBHOOK_NOTE_INTERVAL_MS);
      state.turnedAwayTimer.unref?.();
    }
  }
}

/** 0: good standing. 1 to `WEBHOOK_STRUCK_AT - 1`: has overrun lately. From `WEBHOOK_STRUCK_AT`: struck. */
function orgOverruns(org: OrgQueue): number {
  return standsAt(org.standing.overruns, WEBHOOK_ORG_OVERRUN_DECAY_MS);
}

// ─── The charge, and making room ────────────────────────────────────────

/** One unit is one event's share of either total: an event, or this many bytes. */
const BYTES_PER_UNIT = WEBHOOK_GLOBAL_QUEUE_BYTES / WEBHOOK_GLOBAL_QUEUE_EVENTS;

/** An org's charge as one number: the larger of its events and its bytes in units. */
function units(org: OrgQueue): number {
  return Math.max(org.held, Math.ceil(org.heldBytes / BYTES_PER_UNIT));
}

/** File the org under its current charge. Call after every change to `held` or `heldBytes`. */
function refile(org: OrgQueue): void {
  const now = units(org);
  if (now === org.units) return;
  state.byUnits[org.units]?.delete(org);
  if (now > 0) (state.byUnits[now] ??= new Set()).add(org);
  org.units = now;
  if (now > state.topUnits) state.topUnits = now;
}

function charge(event: QueuedEvent): void {
  const org = event.org;
  if (event.floor) {
    org.floorHeld++;
    org.floorBytes += event.bytes;
    state.floorHeld++;
    state.floorBytes += event.bytes;
    return;
  }
  org.held++;
  org.heldBytes += event.bytes;
  state.held++;
  state.heldBytes += event.bytes;
  refile(org);
}

/** Give back what an event was charged and tell whoever waits for it. Once per event. */
function finishEvent(event: QueuedEvent): void {
  if (event.finished) return;
  event.finished = true;
  const org = event.org;
  if (event.floor) {
    org.floorHeld--;
    org.floorBytes -= event.bytes;
    state.floorHeld--;
    state.floorBytes -= event.bytes;
  } else {
    org.held--;
    org.heldBytes -= event.bytes;
    state.held--;
    state.heldBytes -= event.bytes;
    refile(org);
  }
  event.done?.();
}

/** Whether the org holds work that is charged to the shared totals and has not started. */
function hasQueuedWork(org: OrgQueue): boolean {
  if (org.held === 0) return false;
  if (org.events.some((event) => !event.floor)) return true;
  return LANES.some((lane) => org.jobs[lane].some((job) => !job.event.floor));
}

/**
 * The org charged the most, among those charged more than `arriving` and
 * holding work that has not started. Orgs whose whole charge is in flight
 * are passed over; there are at most as many of those as there are slots.
 */
function fullestAbove(arriving: OrgQueue): OrgQueue | null {
  for (let u = state.topUnits; u > arriving.units; u--) {
    const filed = state.byUnits[u];
    if (!filed || filed.size === 0) {
      if (u === state.topUnits) state.topUnits--;
      continue;
    }
    for (const org of filed) {
      if (org !== arriving && hasQueuedWork(org)) return org;
    }
  }
  return null;
}

/**
 * Drop the org's newest work that has not started and is charged to the
 * shared totals (never its floor): its newest such waiting event, or with
 * none waiting, every queued delivery of the newest such event it has
 * deliveries queued for. Either way the loss is counted for its history.
 */
function evictNewest(org: OrgQueue): void {
  for (let i = org.events.length - 1; i >= 0; i--) {
    if (org.events[i]!.floor) continue;
    const [waiting] = org.events.splice(i, 1);
    countDropped(org);
    finishEvent(waiting!);
    reconsider(org);
    return;
  }
  let newest: QueuedEvent | null = null;
  for (const lane of LANES) {
    for (const job of org.jobs[lane]) {
      if (!job.event.floor && (!newest || job.event.seq > newest.seq)) newest = job.event;
    }
  }
  if (!newest) return;
  for (const lane of LANES) {
    org.jobs[lane] = org.jobs[lane].filter((job) => {
      if (job.event !== newest) return true;
      addNote(org, job.sub.id, 'full');
      newest.remaining--;
      return false;
    });
  }
  // A delivery of it still running keeps it charged until that ends.
  if (newest.remaining === 0) finishEvent(newest);
  reconsider(org);
}

/**
 * Make both totals hold for an arrival of `bytes` from `arriving`.
 *
 * THE RULE. Every event is charged to its org for as long as it exists here
 * in any form (`charge`, `finishEvent`): waiting, turned into queued
 * deliveries in either lane, or being delivered. An org's charge is one
 * number, `units()`. While the arrival does not fit, the newest not-yet-
 * started work of the org with the largest charge is dropped, provided that
 * charge is larger than the arriving org's own. If no such org exists the
 * arrival itself is refused: the arriving org is then the one holding the
 * most.
 *
 * WHY AN ORG HOLDING LITTLE ALWAYS GETS IN. Suppose the arrival does not
 * fit. Then the totals are (nearly) used up, and only work that has started
 * cannot be dropped: one event per slot, plus one per org being loaded,
 * i.e. at most 20 events and 1.3 MiB of 8000 and 16 MiB. Everything else is
 * held by orgs as work that can be dropped, so some org holds droppable
 * work, and the fullest such org holds at least the average. An arriving
 * org charged less than that org is therefore always made room for, one
 * drop at a time until it fits; an org holding nothing is always let in.
 * What an org cannot count on is holding as much as the fullest: its
 * guaranteed room is "less than the most anyone holds", which with n orgs
 * holding work is at least about total/n, and never less than one event.
 * Refused or evicted, no org loses work to an org charged more than itself.
 *
 * THE FLOOR. All of the above is about the shared totals. Before they are
 * consulted at all, an org may hold `WEBHOOK_ORG_FLOOR_EVENTS` events (in
 * `WEBHOOK_ORG_FLOOR_BYTES`) of its own, which are not charged to the
 * totals, are never dropped here, and do not count when charges are
 * compared (`enqueue`). So "less than the fullest" is what an org can count
 * on beyond its floor, and the floor is what it can count on always.
 *
 * COST. Finding the fullest org is a walk down `byUnits` from the top,
 * passing over only empty levels and orgs with everything in flight. Each
 * drop frees an event unless one of its deliveries is running (bounded by
 * the slots), so the number of drops is bounded by what the arrival needs:
 * its bytes over the smallest event's.
 */
function makeRoom(arriving: OrgQueue, bytes: number): boolean {
  while (state.held >= WEBHOOK_GLOBAL_QUEUE_EVENTS || state.heldBytes + bytes > WEBHOOK_GLOBAL_QUEUE_BYTES) {
    const fullest = fullestAbove(arriving);
    if (!fullest) return false;
    evictNewest(fullest);
  }
  return true;
}

function countDropped(org: OrgQueue): void {
  // One log line per run of drops; the count reaches the delivery history (see `flushNotes`).
  if (org.dropped === 0) log.warn({ orgId: org.id }, 'webhook queue full, dropping events');
  org.dropped++;
  if (org.notesSince === 0) org.notesSince = Date.now();
  schedulePump();
}

function addNote(org: OrgQueue, subscriptionId: string, kind: NoteKind): void {
  let note = org.notes.get(subscriptionId);
  if (!note) org.notes.set(subscriptionId, (note = { full: 0, slow: 0, stopped: 0, unread: 0 }));
  note[kind]++;
  if (org.notesSince === 0) org.notesSince = Date.now();
  schedulePump();
}

function hasNotes(org: OrgQueue): boolean {
  return org.dropped > 0 || org.notes.size > 0;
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
  const org = admitOrg(event.orgId);
  if (!org) {
    done?.();
    return;
  }

  // Its floor first: room no other org can have used up. Then the shared totals.
  const floor = org.floorHeld < WEBHOOK_ORG_FLOOR_EVENTS && org.floorBytes + bytes <= WEBHOOK_ORG_FLOOR_BYTES;
  if (!floor) {
    const fitsOrg =
      bytes <= WEBHOOK_EVENT_MAX_BYTES &&
      org.held + org.floorHeld < WEBHOOK_ORG_QUEUE_EVENTS &&
      org.heldBytes + org.floorBytes + bytes <= WEBHOOK_ORG_QUEUE_BYTES;
    if (!fitsOrg || !makeRoom(org, bytes)) {
      countDropped(org);
      reconsider(org);
      done?.();
      return;
    }
  }

  const queued: QueuedEvent = {
    org,
    seq: ++state.eventSeq,
    type: event.type,
    envelopeId: event.envelopeId,
    body,
    bytes,
    floor,
    remaining: 0,
    finished: false,
    done,
  };
  org.events.push(queued);
  charge(queued);
  reconsider(org);
  schedulePump();
}

// ─── Scheduling ─────────────────────────────────────────────────────────

/** A slot held by a task. Its lane changes when a quick-lane delivery overruns into the slow lane. */
interface Slot {
  org: OrgQueue;
  lane: Lane;
  startedAt: number;
  /** Seconds already charged to the org for this lane at the start. */
  charged: number;
  /** Counted in `overrunActive` (the org's standing when the task started). */
  overrun: boolean;
  /**
   * Given back: its task has ended and the counts above no longer include
   * it. Anything still holding the slot (a late timer of the delivery that
   * had it) finds it here and does nothing (see `releaseSlot`).
   */
  released: boolean;
}

type Task = (slot: Slot) => Promise<void>;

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
 * Whether the org's next event may be turned into deliveries (or, with none
 * waiting, its notes written): not while its quick-lane deliveries of
 * earlier events are still waiting, and not while its slow backlog is full
 * unless it has quick subscriptions to serve (the slow ones are then
 * skipped for that event, and counted).
 */
function canLoad(org: OrgQueue): boolean {
  if (org.loading || org.jobs.quick.length > 0) return false;
  if (org.events.length === 0) return hasNotes(org);
  return org.jobs.slow.length < WEBHOOK_ORG_SLOW_BACKLOG || org.hasQuickSubs;
}

/** Queue a delivery in its lane, or count it as skipped when the slow backlog is full. False if skipped. */
function queueJob(org: OrgQueue, job: Job, front = false): boolean {
  if (!job.slowOnce && !healthOf(job.sub.id).slow) {
    org.jobs.quick.push(job);
    return true;
  }
  if (org.jobs.slow.length >= WEBHOOK_ORG_SLOW_BACKLOG) {
    addNote(org, job.sub.id, 'slow');
    return false;
  }
  if (front) org.jobs.slow.unshift(job);
  else org.jobs.slow.push(job);
  return true;
}

function endJob(job: Job): void {
  if (--job.event.remaining === 0) finishEvent(job.event);
}

/** Whether `org` has something it may start in `lane` now. */
function isReady(org: OrgQueue, lane: Lane): boolean {
  if (org.active[lane] >= orgLaneCapacity(lane)) return false;
  const next = org.jobs[lane][0];
  // A delivery waiting to read its subscription's row again keeps its place, and the ones behind it wait with it.
  if (next) return next.notBefore <= Date.now();
  // Loading is a database query of ours, not a receiver: it runs in the quick lane.
  return lane === 'quick' && canLoad(org);
}

/** What `org` starts next in `lane`. Only for an org that `isReady` there. */
function taskFor(org: OrgQueue, lane: Lane): Task {
  const job = org.jobs[lane].shift();
  if (!job) return () => loadNextEvent(org);
  return async (slot) => {
    let again = false;
    try {
      again = await deliver(job, slot);
    } finally {
      if (!again) endJob(job);
    }
  };
}

function isIdle(org: OrgQueue): boolean {
  return (
    org.held === 0 && org.floorHeld === 0 && !hasNotes(org) && !org.loading &&
    org.active.quick === 0 && org.active.slow === 0
  );
}

function heapFor(lane: Lane, overruns: number): WaitingHeap {
  return lane === 'slow' ? state.waiting.slow : overruns === 0 ? state.waiting.good : state.waiting.overrun;
}

/**
 * Bring the scheduler's view of `org` up to date. Called after everything
 * that changes what the org could start: an arrival, a load, a task
 * starting or ending, an eviction. It files the org in the heap of each
 * lane it is ready in, with its tag taken then (start-time fair queuing:
 * an org behind the lane's clock, because it was idle, counts from the
 * clock, so idleness banks no credit; one far ahead of it counts as only a
 * little ahead, so time served on the reserved slots is not a debt). An
 * entry made stale by a later one, or by the org no longer being ready, is
 * discarded when it reaches the top.
 */
function reconsider(org: OrgQueue): void {
  // A delivery queued for the quick lane whose subscription has since been moved to the slow lane follows it.
  while (org.jobs.quick.length > 0 && healthOf(org.jobs.quick[0]!.sub.id).slow) {
    const job = org.jobs.quick.shift()!;
    if (!queueJob(org, job)) endJob(job);
  }
  for (const lane of LANES) {
    const waiting = org.waiting[lane];
    if (!isReady(org, lane)) {
      waiting.filed = false;
      waiting.version++;
      continue;
    }
    const overruns = lane === 'quick' ? orgOverruns(org) : 0;
    if (waiting.filed && waiting.overruns === overruns) continue;
    waiting.filed = true;
    waiting.overruns = overruns;
    waiting.version++;
    const clock = state.lanes[lane].vtime;
    const entry: Waiting = {
      org,
      lane,
      overruns,
      tag: Math.min(Math.max(org.standing.tag[lane], clock), clock + WEBHOOK_TAG_LEAD_MAX_S),
      served: org.standing.lastServed,
      version: waiting.version,
    };
    heapFor(lane, overruns).push(entry);
    // The same entry: whichever heap it is started from, the other's copy is stale from then on.
    if (lane === 'quick' && overruns > 0) state.waiting.overrunAged.push(entry);
  }
  if (isIdle(org)) state.orgs.delete(org.id);
}

/** The entry at the top of `heap` that still stands, discarding the ones that do not. */
function top(heap: WaitingHeap): Waiting | null {
  for (;;) {
    const entry = heap.peek();
    if (!entry) return null;
    const waiting = entry.org.waiting[entry.lane];
    if (!waiting.filed || waiting.version !== entry.version) {
      heap.pop();
      continue;
    }
    // Standing improves with time alone; an entry filed under an older count is filed again.
    if (!isReady(entry.org, entry.lane) || (entry.lane === 'quick' && orgOverruns(entry.org) !== entry.overruns)) {
      heap.pop();
      waiting.filed = false;
      reconsider(entry.org);
      continue;
    }
    return entry;
  }
}

function pump(): void {
  while (state.lanes.quick.active < WEBHOOK_QUICK_CONCURRENCY) {
    const good = top(state.waiting.good);
    // Among orgs that have overrun lately, every other start goes to the
    // one that has waited longest, whatever its count, and the others to
    // the one with the fewest overruns. By count alone an org with a lower
    // count and work always ready (it is filed again the moment one of its
    // tasks ends) would have every reserved slot for as long as it liked,
    // and orgs with a higher count none. This way, with n such orgs
    // waiting, each is started within about 2n of their starts. The heap
    // started from is the last one `top` looked at, since the two share
    // their entries.
    const aged = state.agedTurn ? top(state.waiting.overrunAged) : null;
    const heap = aged ? state.waiting.overrunAged : state.waiting.overrun;
    const other = aged ?? top(state.waiting.overrun);
    // Orgs that have overrun lately are sure of a few slots, so they are
    // slowed and never starved; a struck org gets no other. Every further
    // slot goes to an org in good standing if one is waiting. If none is,
    // an org that has overrun but is not struck may take one, up to a
    // fixed number for all such orgs together: the rest stay free, so an
    // org in good standing never finds the lane full of orgs that are not.
    // (On the longest-waiting turn with a struck org's due, that turn
    // waits for a reserved slot rather than go to anyone else.)
    const struck = other !== null && other.overruns >= WEBHOOK_STRUCK_AT;
    if (other && state.overrunActive < WEBHOOK_STRUCK_QUICK_SLOTS) startOverrun(heap);
    else if (good) start(state.waiting.good);
    else if (other && !struck && state.overrunActive < WEBHOOK_OVERRUN_QUICK_SLOTS) startOverrun(heap);
    else break;
  }
  while (state.lanes.slow.active < WEBHOOK_SLOW_CONCURRENCY && top(state.waiting.slow)) start(state.waiting.slow);
  if (state.lanes.quick.active === 0 && state.lanes.slow.active === 0 && state.orgs.size === 0) {
    for (const wake of state.idleWaiters.splice(0)) wake();
  }
}

/** `start` for an org that has overrun lately, and the turn passes to the other order. */
function startOverrun(heap: WaitingHeap): void {
  start(heap);
  state.agedTurn = !state.agedTurn;
}

/** Start the task of the org at the top of `heap` (which `top` has just vouched for). */
function start(heap: WaitingHeap): void {
  const { org, lane, tag, overruns } = heap.pop()!;
  org.waiting[lane].filed = false;
  const task = taskFor(org, lane);
  const charged = laneEstimateSeconds(lane);
  // The clock follows the orgs in good standing; one served for its overruns must not drag it forward.
  if (overruns === 0) state.lanes[lane].vtime = Math.max(state.lanes[lane].vtime, tag);
  org.standing.tag[lane] = tag + charged;
  org.standing.lastServed = ++state.seq;
  const slot: Slot = { org, lane, startedAt: Date.now(), charged, overrun: overruns > 0, released: false };
  org.active[lane]++;
  state.lanes[lane].active++;
  if (slot.overrun) state.overrunActive++;
  // It may have more to start, behind the charge just made.
  reconsider(org);
  void task(slot)
    .catch((err) => {
      log.error({ orgId: org.id, err: err instanceof Error ? err.message : String(err) }, 'webhook task failed');
    })
    .finally(() => {
      releaseSlot(slot);
      reconsider(org);
      pump();
    });
}

/**
 * Give the slot back: once, and from then on the slot is inert. Lane
 * accounting is process-wide, so one change made for a slot no longer held
 * (say by a timer of a delivery that has ended) would be wrong for good.
 */
function releaseSlot(slot: Slot): void {
  if (slot.released) return;
  slot.released = true;
  settleCharge(slot);
  slot.org.active[slot.lane]--;
  state.lanes[slot.lane].active--;
  leaveStandingSlots(slot);
}

function leaveStandingSlots(slot: Slot): void {
  if (slot.overrun) state.overrunActive--;
  slot.overrun = false;
}

/** Replace the charge made at the start with the time the slot was really held in its lane. */
function settleCharge(slot: Slot): void {
  const used = Math.max(0, Date.now() - slot.startedAt) / 1000;
  slot.org.standing.tag[slot.lane] += used - slot.charged;
}

/**
 * A quick-lane delivery has used its time. Move its slot to the slow lane
 * if one is free there and the org may have one (false if not), freeing the
 * quick-lane slot at once. The org's own limit applies: otherwise one org's
 * overruns could take the whole slow lane this way.
 */
function moveToSlowLane(slot: Slot): boolean {
  if (slot.released || slot.lane !== 'quick') return false;
  if (state.lanes.slow.active >= WEBHOOK_SLOW_CONCURRENCY) return false;
  if (slot.org.active.slow >= WEBHOOK_ORG_SLOW_CONCURRENCY) return false;
  settleCharge(slot);
  slot.org.active.quick--;
  state.lanes.quick.active--;
  leaveStandingSlots(slot);
  slot.lane = 'slow';
  slot.startedAt = Date.now();
  slot.charged = 0;
  // Level with the slow lane's clock, like any org arriving there.
  slot.org.standing.tag.slow = Math.max(slot.org.standing.tag.slow, state.lanes.slow.vtime);
  slot.org.active.slow++;
  state.lanes.slow.active++;
  reconsider(slot.org);
  schedulePump();
  return true;
}

// ─── Work ───────────────────────────────────────────────────────────────

class LoadTimeoutError extends Error {}

/**
 * Take the org's next event off the queue and turn it into deliveries, one
 * per subscription that wants it; write the org's pending notes if it is
 * time to (`flushNotes`). With no event waiting, only the notes.
 */
async function loadNextEvent(org: OrgQueue): Promise<void> {
  org.loading = true;
  const event = org.events.shift();
  // Counted notes are written when the queue has gone quiet and, while it
  // has not, once per interval: a row per event would defeat the counting.
  const writeNotes =
    hasNotes(org) && (org.events.length === 0 || Date.now() - org.notesSince >= WEBHOOK_NOTE_INTERVAL_MS);
  const dropped = writeNotes ? org.dropped : 0;
  const notes = writeNotes ? org.notes : new Map<string, Record<NoteKind, number>>();
  if (writeNotes) {
    org.dropped = 0;
    org.notes = new Map();
    org.notesSince = 0;
  }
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
    if (writeNotes) await flushNotes(org, subs, dropped, notes);
    if (!event) return;
    for (const sub of subs) {
      // Per-subscription event filter: empty array means "all events".
      if (sub.events.length > 0 && !sub.events.includes(event.type)) continue;
      const job: Job = {
        sub, event, deliveryId: randomBytes(8).toString('hex'), slowOnce: false, readFailures: 0, notBefore: 0,
      };
      if (queueJob(org, job)) event.remaining++;
    }
    if (event.remaining === 0) finishEvent(event);
  } catch (err) {
    clearTimeout(timer);
    // The event is lost, and with the database not answering there is nowhere to note it but the log.
    if (event) finishEvent(event);
    log.error(
      { orgId: org.id, lostEvents: (event ? 1 : 0) + dropped, lostNotes: notes.size },
      'webhook events lost: subscriptions could not be loaded',
    );
    if (err instanceof LoadTimeoutError) addOne(org.standing.overruns, WEBHOOK_ORG_OVERRUN_DECAY_MS, WEBHOOK_ORG_OVERRUNS_MAX);
    throw err;
  } finally {
    org.loading = false;
  }
}

/** One history row per subscription and kind for what was not delivered since the last time. */
async function flushNotes(
  org: OrgQueue,
  subs: Subscription[],
  dropped: number,
  notes: Map<string, Record<NoteKind, number>>,
): Promise<void> {
  const events = (n: number) => `${n} ${n === 1 ? 'event' : 'events'}`;
  const text: Record<NoteKind, (n: number) => string> = {
    full: (n) => `not delivered: ${events(n)} dropped, delivery queue full`,
    slow: (n) => `not delivered: ${events(n)} skipped, the receiver answers more slowly than events arrive`,
    stopped: (n) => `not delivered: ${events(n)} dropped, the webhook was paused or deleted`,
    unread: (n) => `not delivered: ${events(n)} dropped, the settings of the webhook could not be read`,
  };
  if (dropped > 0) log.warn({ orgId: org.id, dropped }, 'webhook events dropped (queue full)');
  // A whole event dropped is a loss for every subscription that would have had it.
  for (const sub of subs) {
    if (dropped === 0) break;
    const note = notes.get(sub.id) ?? { full: 0, slow: 0, stopped: 0, unread: 0 };
    note.full += dropped;
    notes.set(sub.id, note);
  }
  // Per subscription, including ones no longer enabled: a paused webhook's history says what it missed.
  // (For a deleted one there is no row to hang it on; `recordCall` lets that pass.)
  for (const [subscriptionId, note] of notes) {
    for (const kind of ['full', 'slow', 'stopped', 'unread'] as const) {
      if (note[kind] > 0) await recordCall(subscriptionId, { error: text[kind](note[kind]) }, null);
    }
  }
}

/**
 * The subscription as it is now. A delivery is made from a job queued when
 * its event was loaded, and can wait a long time after that (the slow
 * lane's queue, a re-send), so the row is read again, by primary key, just
 * before every send: an admin who pauses or deletes a webhook, or changes
 * where it points or its secret, must not see the old one used afterwards.
 * If the row cannot be read ('unread'), nothing is sent on that attempt;
 * `deliver` has the read tried again before giving the delivery up.
 */
async function currentSubscription(job: Job): Promise<Subscription | 'stopped' | 'unread'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const row = await Promise.race([
      prisma.webhookSubscription.findUnique({
        where: { id: job.sub.id },
        select: { id: true, orgId: true, url: true, secret: true, enabled: true, events: true },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new LoadTimeoutError('reading the subscription timed out')),
          WEBHOOK_SUBSCRIPTION_READ_TIMEOUT_MS,
        );
      }),
    ]);
    if (!row || !row.enabled || row.orgId !== job.event.org.id) return 'stopped';
    if (row.events.length > 0 && !row.events.includes(job.event.type)) return 'stopped';
    return { id: row.id, url: row.url, secret: row.secret };
  } catch {
    return 'unread';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drop the deliveries queued in this process for one subscription, at once.
 * For the actions that pause or delete it: `currentSubscription` would stop
 * each of them when its turn came, this gives back the room they hold now.
 * Returns how many were dropped. Never throws.
 */
export function purgeWebhookSubscription(orgId: string, subscriptionId: string): number {
  const org = state.orgs.get(orgId);
  if (!org) return 0;
  let purged = 0;
  for (const lane of LANES) {
    org.jobs[lane] = org.jobs[lane].filter((job) => {
      if (job.sub.id !== subscriptionId) return true;
      purged++;
      addNote(org, subscriptionId, 'stopped');
      endJob(job);
      return false;
    });
  }
  if (purged > 0) reconsider(org);
  return purged;
}

/** What `fetch` and the lookups are; replaced in tests so that time and the network are the test's. */
interface Transport {
  fetch: typeof webhookFetch;
  publicLookup?: PublicLookup;
  systemLookup?: Resolver;
}
const realTransport: Transport = { fetch: webhookFetch };
let transport: Transport = realTransport;

/**
 * The timers of one delivery: the receiver's deadline, and in the quick
 * lane the time it may hold its slot, first for resolving its name and then,
 * counted afresh, from the start of the connection attempt. All stopped
 * while the delivery waits for something shared (see `dns-gate.ts`) and
 * started afresh afterwards.
 *
 * `stop` is for good. A lookup or a wait can still report in after its
 * delivery has ended (it is cancelled, not awaited), and a timer armed then
 * would outlive the slot: so once stopped, nothing arms a timer or calls
 * either callback again.
 */
function receiverClock(slot: Slot, resolving: boolean, onOverrun: () => void, onDeadline: () => void) {
  let allowance: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let connectingSince = 0;
  let stopped = false;
  const allow = (ms: number) => {
    clearTimeout(allowance);
    if (!stopped && slot.lane === 'quick') allowance = setTimeout(() => stopped || onOverrun(), ms);
  };
  const clock = {
    resume() {
      if (stopped) return;
      clearTimeout(deadline);
      deadline = setTimeout(() => stopped || onDeadline(), WEBHOOK_DELIVERY_TIMEOUT_MS);
      if (resolving) allow(WEBHOOK_QUICK_DNS_MS);
      else clock.resolved();
    },
    pause() {
      clearTimeout(allowance);
      clearTimeout(deadline);
    },
    resolved() {
      if (stopped) return;
      resolving = false;
      connectingSince = Date.now();
      allow(WEBHOOK_QUICK_MS);
    },
    /** Stop for good; returns how long the connection attempt took, or null if it never started. */
    stop(): number | null {
      stopped = true;
      clock.pause();
      return connectingSince === 0 ? null : Date.now() - connectingSince;
    },
  };
  return clock;
}

function needsLookup(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return isIP(host.startsWith('[') ? host.slice(1, -1) : host) === 0;
  } catch {
    return false;
  }
}

/**
 * `request`, or a rejection the moment `signal` aborts, whichever is first.
 * The deadline and the quick-lane cut-off end a delivery by aborting its
 * controller; they must not depend on the transport honouring that abort,
 * or a transport that never settles (once: `guardedFetch` given a `101`)
 * holds its slot, and the event's charge, for the life of the process. So
 * the delivery ends here, at once, and what the transport does later is
 * ignored.
 */
function endsWith<T>(signal: AbortSignal, request: Promise<T>): Promise<T> {
  // A late rejection is nobody's to handle any more.
  request.catch(() => undefined);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    request.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Deliver one event to one subscription. True if it was cut off and queued to be sent again. */
async function deliver(job: Job, slot: Slot): Promise<boolean> {
  const { event } = job;
  const org = event.org;
  const health = healthOf(job.sub.id);
  const suspended = health.failures >= WEBHOOK_SUSPEND_AFTER_FAILURES;
  // Suspended: skipped and counted, without a history row each, or a dead receiver would still cost a write per event.
  // Once the suspension has run out, exactly one delivery is let through to find out.
  if (suspended && (Date.now() < health.suspendedUntil || health.probing)) {
    health.skippedSuspended++;
    return false;
  }
  const current = await currentSubscription(job);
  if (current === 'unread') {
    // A database that does not answer for a moment must not cost the
    // delivery. It goes back to the head of its org's queue in this lane,
    // so it keeps its place and holds no slot while it waits, and its
    // receiver's clock has not started. Only after the last wait is it
    // given up, with a counted note.
    const wait = WEBHOOK_SUBSCRIPTION_READ_RETRY_MS[job.readFailures];
    if (wait === undefined) {
      addNote(org, job.sub.id, 'unread');
      return false;
    }
    job.readFailures++;
    job.notBefore = Date.now() + wait;
    org.jobs[slot.lane].unshift(job);
    const wake = setTimeout(() => {
      reconsider(org);
      pump();
    }, wait);
    wake.unref?.();
    return true;
  }
  if (current === 'stopped') {
    addNote(org, job.sub.id, 'stopped');
    // What else is queued for a webhook that is no more goes with it, in one counted note.
    purgeWebhookSubscription(org.id, job.sub.id);
    return false;
  }
  job.readFailures = 0;
  job.sub = current;
  const sub = current;
  if (suspended) health.probing = true;
  await noteSuspendedSkips(sub.id, health);

  const signature = createHmac('sha256', sub.secret).update(event.body).digest('hex');
  const ctrl = new AbortController();
  let ended: 'deadline' | 'cut off' | null = null;
  let overran = false;
  const clock = receiverClock(
    slot,
    needsLookup(sub.url),
    () => {
      // A slot already given back is no longer this delivery's to move or count against.
      if (slot.released) return;
      // Its time in the quick lane is up, whatever happens to the request.
      overran = true;
      addOne(health.overruns, WEBHOOK_SUB_OVERRUN_DECAY_MS, WEBHOOK_SLOW_AFTER_OVERRUNS + 5);
      health.quickStreak = 0;
      if (standsAt(health.overruns, WEBHOOK_SUB_OVERRUN_DECAY_MS) >= WEBHOOK_SLOW_AFTER_OVERRUNS) health.slow = true;
      addOne(org.standing.overruns, WEBHOOK_ORG_OVERRUN_DECAY_MS, WEBHOOK_ORG_OVERRUNS_MAX);
      if (!moveToSlowLane(slot)) {
        ended = 'cut off';
        ctrl.abort();
      }
    },
    () => {
      ended = 'deadline';
      ctrl.abort();
    },
  );
  const resolver = webhookResolver(org.id, ctrl.signal, {
    clock,
    publicLookup: transport.publicLookup,
    systemLookup: transport.systemLookup,
  });
  let failure: string | null = null;
  let status: number | null = null;
  let cutOff = false;
  let starved = false;
  clock.resume();
  try {
    const res = await endsWith(ctrl.signal, transport.fetch(
      sub.url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'DocuRidge-Webhook/1',
          'x-docuridge-signature': `sha256=${signature}`,
          'x-docuridge-event': event.type,
          'x-docuridge-delivery': job.deliveryId,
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
    ));
    status = res.status;
    if (!res.ok) failure = `HTTP ${res.status}`;
  } catch (err) {
    if (resolver.starved()) starved = true;
    else if (ended === 'cut off') cutOff = true;
    else if (err instanceof OutboundRefusedError) failure = `refused target (${err.reason})`;
    else if (ended === 'deadline') failure = `no response within ${WEBHOOK_DELIVERY_TIMEOUT_MS / 1000} s`;
    else failure = err instanceof Error ? err.message : String(err);
  }
  const connectTook = clock.stop();
  health.probing = false;

  if (cutOff) {
    // No slow-lane slot to move to: sent again from the slow lane's queue,
    // with its full deadline there. Not an outcome, so nothing is recorded
    // or counted yet; if that queue is full too, it is a counted skip.
    job.slowOnce = true;
    return queueJob(org, job, true);
  }
  if (starved) {
    // Ours, not the receiver's: recorded, never counted toward suspension.
    log.warn({ subscriptionId: sub.id }, 'webhook delivery ended: name resolution busy');
    await recordCall(sub.id, { error: 'not delivered: name resolution busy' }, health);
    return false;
  }

  if (health.slow && !overran) {
    if (connectTook !== null && connectTook <= WEBHOOK_QUICK_MS) {
      const beyond = Math.max(0, standsAt(health.overruns, WEBHOOK_SUB_OVERRUN_DECAY_MS) - WEBHOOK_SLOW_AFTER_OVERRUNS);
      const needed = Math.min(WEBHOOK_REQUICK_AFTER * 2 ** Math.min(beyond, 30), WEBHOOK_REQUICK_AFTER_MAX);
      if (++health.quickStreak >= needed) {
        health.slow = false;
        health.quickStreak = 0;
      }
    } else {
      health.quickStreak = 0;
    }
  }

  if (failure === null) {
    health.failures = 0;
    health.suspendedUntil = 0;
    await recordCall(sub.id, { event: event.type, envelopeId: event.envelopeId }, health, status);
    return false;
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
  return false;
}

/** One history row for the events skipped while suspended, so the admin can see they were not delivered. */
async function noteSuspendedSkips(subscriptionId: string, health: SubscriptionHealth): Promise<void> {
  const skipped = health.skippedSuspended;
  if (skipped === 0) return;
  health.skippedSuspended = 0;
  await recordCall(subscriptionId, {
    error: `not delivered: ${skipped} ${skipped === 1 ? 'event' : 'events'} skipped while suspended`,
  }, health);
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
  /** Everything held: `sharedEvents + floorEvents`. */
  queuedEvents: number;
  queuedBytes: number;
  /** Charged to the shared totals, and to the orgs' floors. */
  sharedEvents: number;
  sharedBytes: number;
  floorEvents: number;
  floorBytes: number;
  waitingEvents: number;
  orgs: number;
} {
  let waitingEvents = 0;
  for (const org of state.orgs.values()) waitingEvents += org.events.length;
  return {
    active: state.lanes.quick.active + state.lanes.slow.active,
    activeQuick: state.lanes.quick.active,
    activeSlow: state.lanes.slow.active,
    queuedEvents: state.held + state.floorHeld,
    queuedBytes: state.heldBytes + state.floorBytes,
    sharedEvents: state.held,
    sharedBytes: state.heldBytes,
    floorEvents: state.floorHeld,
    floorBytes: state.floorBytes,
    waitingEvents,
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

/** Test-only: drop everything not yet started, and every unwritten note (running deliveries finish on their own). */
export function _dropWebhookQueues(): void {
  for (const org of state.orgs.values()) {
    for (const event of org.events.splice(0)) finishEvent(event);
    for (const lane of LANES) {
      for (const job of org.jobs[lane].splice(0)) endJob(job);
    }
    org.dropped = 0;
    org.notes.clear();
    org.notesSince = 0;
  }
  for (const org of [...state.orgs.values()]) reconsider(org);
  schedulePump();
}

/** Test-only: a subscription's lane and its count of consecutive failures. */
export function _webhookSubscriptionState(subscriptionId: string): { lane: 'quick' | 'slow'; failures: number; overruns: number } {
  const health = state.health.get(subscriptionId);
  return {
    lane: health?.slow ? 'slow' : 'quick',
    failures: health?.failures ?? 0,
    overruns: health ? standsAt(health.overruns, WEBHOOK_SUB_OVERRUN_DECAY_MS) : 0,
  };
}

/** Test-only: an org's count of recent overruns (0 good standing, `WEBHOOK_STRUCK_AT` or more struck) and its charge. */
export function _webhookOrgState(orgId: string): { overruns: number; held: number; heldBytes: number } {
  const standing = state.standing.get(orgId);
  const org = state.orgs.get(orgId);
  return {
    overruns: standing ? standsAt(standing.overruns, WEBHOOK_ORG_OVERRUN_DECAY_MS) : 0,
    held: org ? org.held + org.floorHeld : 0,
    heldBytes: org ? org.heldBytes + org.floorBytes : 0,
  };
}

/** Test-only: forget every subscription's and org's record. */
export function _resetWebhookHealth(): void {
  state.health.clear();
  state.standing.clear();
  state.lanes.quick.vtime = 0;
  state.lanes.slow.vtime = 0;
  state.agedTurn = false;
  state.turnedAway.clear();
  state.turnedAwayUncounted = 0;
  if (state.turnedAwayTimer) clearTimeout(state.turnedAwayTimer);
  state.turnedAwayTimer = null;
}

/** Test-only: how many orgs have events counted as turned away, and how many events could not be counted per org. */
export function _webhookTurnedAway(): { orgs: number; uncounted: number } {
  return { orgs: state.turnedAway.size, uncounted: state.turnedAwayUncounted };
}

/** Test-only: the timers of one delivery, and the move of a slot to the slow lane. */
export const _receiverClock = receiverClock;
export const _moveToSlowLane = moveToSlowLane;

/** Test-only: replace `fetch` and the lookups (null restores the real ones). */
export function _setWebhookTransport(replacement: Transport | null): void {
  transport = replacement ?? realTransport;
}
