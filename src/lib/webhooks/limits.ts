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
 *   - the quick lane, where a delivery may hold a slot for
 *     `WEBHOOK_QUICK_DNS_MS` while its receiver's name resolves and then for
 *     `WEBHOOK_QUICK_MS` from the moment the connection attempt starts, and
 *     no longer. Every subscription starts here.
 *   - the slow lane, for deliveries that used up that time and for
 *     subscriptions that keep doing so, with the full
 *     `WEBHOOK_DELIVERY_TIMEOUT_MS`.
 */
export const WEBHOOK_QUICK_CONCURRENCY = 8;
export const WEBHOOK_SLOW_CONCURRENCY = 4;
/** Most sockets the dispatcher has open at once. */
export const WEBHOOK_GLOBAL_CONCURRENCY = WEBHOOK_QUICK_CONCURRENCY + WEBHOOK_SLOW_CONCURRENCY;
/** Slots one org may hold in each lane, so a single tenant cannot hold a whole lane. */
export const WEBHOOK_ORG_QUICK_CONCURRENCY = 2;
export const WEBHOOK_ORG_SLOW_CONCURRENCY = 1;

/**
 * How long a delivery may hold a quick-lane slot once its connection attempt
 * has started. One still running then ("an overrun") moves to a free
 * slow-lane slot if its org may have one, or is cut off and sent again
 * through the slow lane.
 */
export const WEBHOOK_QUICK_MS = 1000;
/**
 * How long resolving the receiver's name may hold a quick-lane slot before
 * that counts as an overrun too. Separate from `WEBHOOK_QUICK_MS`, and
 * longer than a retried DNS query (`WEBHOOK_DNS_TIMEOUT_MS`), so a lost
 * packet is not held against the receiver.
 */
export const WEBHOOK_QUICK_DNS_MS = 500;
/**
 * Overruns after which a subscription is delivered through the slow lane.
 * More than one, so a single slow answer changes nothing for it. The count
 * drops by one per `WEBHOOK_SUB_OVERRUN_DECAY_MS` without an overrun.
 */
export const WEBHOOK_SLOW_AFTER_OVERRUNS = 2;
export const WEBHOOK_SUB_OVERRUN_DECAY_MS = 60 * 60_000;
/**
 * A subscription in the slow lane returns to the quick lane after this many
 * deliveries in a row answered within `WEBHOOK_QUICK_MS`; the number doubles
 * for each overrun still counted beyond `WEBHOOK_SLOW_AFTER_OVERRUNS`, up to
 * the maximum.
 */
export const WEBHOOK_REQUICK_AFTER = 2;
export const WEBHOOK_REQUICK_AFTER_MAX = 64;
/**
 * An org's standing in the quick lane is its count of recent overruns (and
 * subscription loads that timed out), which drops by one per
 * `WEBHOOK_ORG_OVERRUN_DECAY_MS` and is capped at `WEBHOOK_ORG_OVERRUNS_MAX`:
 *
 *   - 0: good standing. Served before every org with a higher count.
 *   - 1 to `WEBHOOK_STRUCK_AT - 1`: served before struck orgs. One or
 *     two slow answers cost a good org its place ahead of the orgs in good
 *     standing for a few minutes and nothing else.
 *   - `WEBHOOK_STRUCK_AT` or more: "struck".
 *
 * Among orgs with a count above 0 the lower count goes first on every
 * other start, and the org that has waited longest (least recently served)
 * on the rest, so an org with a lower count and work always ready cannot
 * keep the others out: with n of them waiting, each is started within
 * about 2n of their starts.
 *
 * All orgs with a count above 0 are sure of `WEBHOOK_STRUCK_QUICK_SLOTS`
 * of the lane's slots between them (slowed, never starved) and together
 * never hold more than `WEBHOOK_OVERRUN_QUICK_SLOTS`; struck orgs never
 * more than the first number. So at least
 * `WEBHOOK_QUICK_CONCURRENCY - WEBHOOK_OVERRUN_QUICK_SLOTS` slots are only
 * ever held by orgs in good standing, whose deliveries are over within
 * `WEBHOOK_QUICK_DNS_MS + WEBHOOK_QUICK_MS`.
 */
export const WEBHOOK_STRUCK_AT = 3;
export const WEBHOOK_ORG_OVERRUN_DECAY_MS = 10 * 60_000;
export const WEBHOOK_ORG_OVERRUNS_MAX = 36;
export const WEBHOOK_STRUCK_QUICK_SLOTS = 2;
export const WEBHOOK_OVERRUN_QUICK_SLOTS = 4;
/**
 * How far (seconds of lane time) an org's fair-queuing tag may run ahead of
 * the lane's clock. Without it an org that was served for hours from the
 * reserved slots would wait as long again once back in good standing.
 */
export const WEBHOOK_TAG_LEAD_MAX_S = 5;
/**
 * Slow-lane deliveries one org may have waiting. Past it, an event is not
 * queued for the org's slow subscriptions (counted, and noted in their
 * history), so its quick subscriptions are never held up by its slow ones.
 */
export const WEBHOOK_ORG_SLOW_BACKLOG = 20;
/**
 * Orgs whose record (lane time used, overruns) is remembered after their
 * queue has emptied; least recently used forgotten first. Several times
 * `WEBHOOK_QUEUE_ORGS`, so that many orgs passing through the table do not
 * wipe the records of the others.
 */
export const WEBHOOK_TRACKED_ORGS = 65_536;

/** Events one org may hold, in any form: waiting, queued as deliveries, or being delivered. */
export const WEBHOOK_ORG_QUEUE_EVENTS = 200;
/** Serialized bytes of the events one org holds. */
export const WEBHOOK_ORG_QUEUE_BYTES = 1024 * 1024;
/** One event's serialized size; a larger one is dropped and counted. */
export const WEBHOOK_EVENT_MAX_BYTES = 64 * 1024;
/**
 * Events held across all orgs, in any form. When an arrival would pass
 * either total, room is made by dropping the newest queued work of the org
 * that holds the most, so a full queue costs the orgs that filled it, not
 * the one arriving. See `makeRoom` in `dispatch.ts` for the rule and the
 * argument that an org holding less than the fullest always gets in.
 */
export const WEBHOOK_GLOBAL_QUEUE_EVENTS = 8000;
/** Serialized bytes held across all orgs. */
export const WEBHOOK_GLOBAL_QUEUE_BYTES = 16 * 1024 * 1024;
/**
 * THE FLOOR. Each org may always hold this much, outside the totals above
 * and never dropped to make room for another org: so however full the
 * shared totals are, and whoever filled them, an org can queue a burst
 * behind an event of its own that is still being delivered. Small events
 * only: an event that does not fit what is left of the floor's bytes goes
 * to the shared totals.
 */
export const WEBHOOK_ORG_FLOOR_EVENTS = 16;
export const WEBHOOK_ORG_FLOOR_BYTES = 8 * 1024;
/**
 * Orgs that may hold queue state at once. This is what keeps the floors
 * bounded: THE HARD BOUND on event bodies held is
 *
 *   WEBHOOK_GLOBAL_QUEUE_BYTES + WEBHOOK_QUEUE_ORGS x WEBHOOK_ORG_FLOOR_BYTES
 *   = 16 MiB + 16384 x 8 KiB = 144 MiB,
 *
 * in at most 8000 + 16384 x 16 = 270144 events. An org has a place in the
 * table for as long as it holds an event, a delivery in flight or an
 * unwritten note, and no org is ever put out of it for another: that is
 * what makes the floor a guarantee. So when the table is full, the events
 * of an org that has no place are refused until one comes free. The
 * refusals are counted per org, for up to `WEBHOOK_TURNED_AWAY_ORGS` orgs,
 * and written to their history (`reportTurnedAway` in `dispatch.ts`);
 * beyond that they are only logged.
 */
export const WEBHOOK_QUEUE_ORGS = 16_384;
export const WEBHOOK_TURNED_AWAY_ORGS = 4096;
/** Orgs whose turned-away count is written to their history in one pass (one pass per `WEBHOOK_NOTE_INTERVAL_MS`). */
export const WEBHOOK_TURNED_AWAY_PER_PASS = 64;
/**
 * Counted notes (events dropped or skipped) are written to the history when
 * the org's queue goes quiet, and at least this often while it does not.
 */
export const WEBHOOK_NOTE_INTERVAL_MS = 60_000;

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
 * The read of a subscription's row made just before each send: how long one
 * attempt may take, and how long the delivery waits (holding no slot, at
 * the head of its org's queue) before each further attempt. After the last,
 * the delivery is dropped with a counted note. So a database that does not
 * answer delays a delivery by at most the waits (5.25 s) plus four attempts
 * (8 s) before it is given up, and a blip shorter than that loses nothing.
 */
export const WEBHOOK_SUBSCRIPTION_READ_TIMEOUT_MS = 2000;
export const WEBHOOK_SUBSCRIPTION_READ_RETRY_MS = [250, 1000, 4000] as const;

/**
 * Receiver names are resolved with a c-ares resolver, which uses sockets
 * (no libuv pool thread), honours this timeout per try (doubling: 250, 500,
 * 1000 ms, about 2 s in all) and can be cancelled.
 */
export const WEBHOOK_DNS_TIMEOUT_MS = 250;
export const WEBHOOK_DNS_TRIES = 3;
/** Once an A answer is in, how long to wait for the AAAA answer before going on without it. */
export const WEBHOOK_DNS_AAAA_GRACE_MS = 50;
/**
 * How long a resolved, all-public answer is reused, and for how many names.
 * See `dns-gate.ts` for why this does not weaken the rebinding protection.
 */
export const WEBHOOK_DNS_CACHE_MS = 60_000;
export const WEBHOOK_DNS_CACHE_ENTRIES = 2000;
/**
 * Addresses taken from one answer: the first this many (A before AAAA), the
 * rest ignored before the answer is vetted, pinned or cached. The name's
 * owner, a tenant, decides how many records it has, so without this one
 * answer could be thousands of addresses, each held and checked on every
 * use. Real receivers have a handful.
 *
 * So the cache holds at most WEBHOOK_DNS_CACHE_ENTRIES x
 * WEBHOOK_DNS_MAX_ADDRESSES = 32,000 addresses under 2000 names of at most
 * 253 characters: of the order of a few MiB with the objects around them.
 */
export const WEBHOOK_DNS_MAX_ADDRESSES = 16;
/**
 * Expired cache entries are swept this often while the cache holds any, so
 * an entry is gone at most this long after it expires even if its name is
 * never looked up again.
 */
export const WEBHOOK_DNS_CACHE_SWEEP_MS = 10_000;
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
