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

/** Simultaneous deliveries (one socket each) for the whole process. */
export const WEBHOOK_GLOBAL_CONCURRENCY = 8;
/** Simultaneous deliveries for one org, so a single tenant cannot hold every process-wide slot. */
export const WEBHOOK_ORG_CONCURRENCY = 2;

/** Events one org may have waiting; later events are dropped and counted until the queue drains. */
export const WEBHOOK_ORG_QUEUE_EVENTS = 200;
/** Serialized bytes of one org's waiting events. */
export const WEBHOOK_ORG_QUEUE_BYTES = 1024 * 1024;
/** Events waiting across all orgs. */
export const WEBHOOK_GLOBAL_QUEUE_EVENTS = 2000;
/** Serialized bytes waiting across all orgs. */
export const WEBHOOK_GLOBAL_QUEUE_BYTES = 16 * 1024 * 1024;

/** Whole-delivery deadline: slot for the name lookup, lookup, connect and response headers. */
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 5000;

/**
 * System name lookups (`getaddrinfo`) in flight for deliveries. Each one
 * occupies a libuv pool thread until it returns, timed out or not, and the
 * pool (4 threads by default) also serves file reads and password hashing,
 * so deliveries never hold more than this many.
 */
export const WEBHOOK_DNS_GLOBAL_CONCURRENCY = 2;
/** Lookups in flight for one org. */
export const WEBHOOK_DNS_ORG_CONCURRENCY = 1;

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
