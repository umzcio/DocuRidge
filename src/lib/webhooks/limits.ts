/**
 * Bounds on outbound webhook work.
 *
 * Open registration makes every new user an admin of their own org, so the
 * number of subscriptions, the receivers behind them and the rate of audit
 * events are all attacker-chosen. Everything the dispatcher does on their
 * behalf (sockets, name lookups, buffered bodies, queued events, history
 * rows) is therefore held to a fixed number here, per org and process-wide.
 *
 * Leaf module: reads its one setting from `process.env` directly (matching
 * `url-guard.ts`) so it stays usable in tests without a validated app env.
 */

/** Default for `WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG`. */
export const DEFAULT_WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG = 10;
/** The setting cannot raise the per-event fan-out past this. */
export const WEBHOOK_MAX_SUBSCRIPTIONS_CEILING = 100;

/**
 * Subscriptions one org may hold, and the most one event is delivered to.
 * An org that already holds more (created before the limit existed) keeps
 * them, but only its oldest enabled ones up to this number receive events;
 * see `WEBHOOK_DELIVERY_ORDER`.
 */
export function webhookMaxSubscriptionsPerOrg(): number {
  const raw = process.env.WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  const value = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG;
  return Math.min(value, WEBHOOK_MAX_SUBSCRIPTIONS_CEILING);
}

/**
 * Which enabled subscriptions count toward the limit: oldest first. The
 * dispatcher and the admin page must agree, so both use this ordering.
 */
export const WEBHOOK_DELIVERY_ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

/**
 * Slots (one socket each) come in two lanes, so that receivers which hold a
 * slot for seconds cannot take slots from receivers which answer at once,
 * however many orgs they are spread over:
 *
 *   - the quick lane, where no delivery holds a slot longer than
 *     `WEBHOOK_QUICK_MS`. Every subscription starts here.
 *   - the slow lane, for subscriptions that have overrun `WEBHOOK_QUICK_MS`,
 *     with the full `WEBHOOK_DELIVERY_TIMEOUT_MS`.
 */
export const WEBHOOK_QUICK_CONCURRENCY = 8;
export const WEBHOOK_SLOW_CONCURRENCY = 4;
/** Most sockets the dispatcher has open at once. */
export const WEBHOOK_GLOBAL_CONCURRENCY = WEBHOOK_QUICK_CONCURRENCY + WEBHOOK_SLOW_CONCURRENCY;
/** Slots one org may hold in each lane, so a single tenant cannot hold a whole lane. */
export const WEBHOOK_ORG_QUICK_CONCURRENCY = 2;
export const WEBHOOK_ORG_SLOW_CONCURRENCY = 1;

/**
 * How long a delivery may hold a quick-lane slot. A delivery still running
 * then moves to a free slow-lane slot, or is ended if there is none, and
 * its subscription is delivered through the slow lane from then on.
 */
export const WEBHOOK_QUICK_MS = 1000;
/**
 * A subscription in the slow lane returns to the quick lane after this many
 * deliveries in a row within `WEBHOOK_QUICK_MS`; the number doubles each
 * time it overruns again, up to the maximum.
 */
export const WEBHOOK_REQUICK_AFTER = 2;
export const WEBHOOK_REQUICK_AFTER_MAX = 64;
/**
 * An org is "struck" when one of its deliveries overruns the quick lane (or
 * loading its subscriptions times out). For this long afterwards, doubling
 * with each further strike up to the maximum, all struck orgs together
 * have `WEBHOOK_STRUCK_QUICK_SLOTS` of the quick lane's slots and no more,
 * whether or not the others are in use. The count starts again after a day
 * without one.
 */
export const WEBHOOK_STRIKE_MEMORY_MS = 10 * 60_000;
export const WEBHOOK_STRIKE_MEMORY_MAX_MS = 6 * 60 * 60_000;
export const WEBHOOK_STRIKE_RESET_MS = 24 * 60 * 60_000;
/** Quick-lane slots struck orgs have: sure of them (slowed, never starved), and held to them. */
export const WEBHOOK_STRUCK_QUICK_SLOTS = 2;
/**
 * Slow-lane deliveries one org may have waiting. Past it, an event is not
 * queued for the org's slow subscriptions (counted, and noted in their
 * history), so its quick subscriptions are never held up by its slow ones.
 */
export const WEBHOOK_ORG_SLOW_BACKLOG = 20;
/** Orgs whose scheduling record (lane time used, overruns) is remembered; least recently used forgotten first. */
export const WEBHOOK_TRACKED_ORGS = 10_000;

/** Events one org may hold, waiting or being delivered; later events are dropped and counted. */
export const WEBHOOK_ORG_QUEUE_EVENTS = 200;
/** Serialized bytes of the events one org holds. */
export const WEBHOOK_ORG_QUEUE_BYTES = 1024 * 1024;
/** One event's serialized size; a larger one is dropped and counted. */
export const WEBHOOK_EVENT_MAX_BYTES = 64 * 1024;
/**
 * Events held across all orgs. When an arrival would pass it, room is made
 * by dropping the newest waiting event of the org with the most waiting, so
 * a full queue costs the orgs that filled it, not the one arriving. Only an
 * org that itself has the most waiting has its arrival refused.
 */
export const WEBHOOK_GLOBAL_QUEUE_EVENTS = 8000;
/** Serialized bytes held across all orgs. */
export const WEBHOOK_GLOBAL_QUEUE_BYTES = 16 * 1024 * 1024;

/**
 * A receiver's deadline for lookup, connect and response headers. The clock
 * starts when the delivery has its slot and, for a name that needs the
 * gated system resolver, its lookup slot: time spent waiting for anything
 * shared is never the receiver's.
 */
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 5000;
/** How long loading an org's subscriptions may hold a quick-lane slot before the event is dropped. */
export const WEBHOOK_LOAD_TIMEOUT_MS = 5000;

/**
 * Receiver names are resolved with a c-ares resolver, which uses sockets
 * (no libuv pool thread), honours this timeout per try and can be cancelled.
 */
export const WEBHOOK_DNS_TIMEOUT_MS = 1000;
export const WEBHOOK_DNS_TRIES = 2;
/**
 * Only names on `WEBHOOK_ALLOWED_INTERNAL_HOSTS` (operator-chosen, and often
 * in /etc/hosts, which c-ares does not read) use the system resolver
 * (`getaddrinfo`). Each such lookup occupies a libuv pool thread until it
 * returns, timed out or not, and the pool (4 threads by default) also
 * serves file reads and password hashing, so at most this many run.
 */
export const WEBHOOK_DNS_GLOBAL_CONCURRENCY = 2;
/** System lookups in flight for one org. */
export const WEBHOOK_DNS_ORG_CONCURRENCY = 1;
/** Longest wait for a system-lookup slot; after it the delivery ends as "name resolution busy". */
export const WEBHOOK_DNS_GATE_WAIT_MS = 2000;
/** Deadline for the lookup made when a subscription is saved. */
export const WEBHOOK_SAVE_VET_TIMEOUT_MS = 3000;

/** Consecutive failed deliveries after which a subscription is suspended. */
export const WEBHOOK_SUSPEND_AFTER_FAILURES = 5;
/** First suspension; doubles each time the delivery tried after it fails again. */
export const WEBHOOK_SUSPEND_BASE_MS = 60_000;
export const WEBHOOK_SUSPEND_MAX_MS = 60 * 60_000;
/** Subscriptions whose failure state is remembered; the least recently used is forgotten first. */
export const WEBHOOK_TRACKED_SUBSCRIPTIONS = 10_000;

/** Delivery-history rows kept per subscription. */
export const WEBHOOK_HISTORY_KEEP = 100;
/** History is pruned once per this many new rows of a subscription (and on its first row after a start). */
export const WEBHOOK_HISTORY_PRUNE_EVERY = 20;
