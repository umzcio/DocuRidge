/**
 * Name resolution for webhook receivers, built so that no tenant's names can
 * hold up another tenant's deliveries or the rest of the app, and so that a
 * slow resolver is not held against a receiver.
 *
 * `guardedFetch` resolves with the system resolver by default (`dns.lookup`,
 * i.e. `getaddrinfo`). That runs on the libuv thread pool, which file reads
 * and password hashing share, and it cannot be cancelled: when a caller
 * gives up, the lookup keeps its thread until the resolver itself returns.
 * A receiver name whose DNS answers slowly is attacker-chosen.
 *
 * So webhook names are resolved here instead:
 *
 *   - Any name not on `WEBHOOK_ALLOWED_INTERNAL_HOSTS` goes to a c-ares
 *     resolver (`dns.Resolver`): plain sockets, a real timeout per try, and
 *     cancelled the moment its delivery's deadline passes. It needs no
 *     shared slot, so there is nothing for one tenant to occupy. It reads
 *     the same name servers from /etc/resolv.conf but not /etc/hosts, which
 *     no public receiver name depends on. A query is retried after
 *     `WEBHOOK_DNS_TIMEOUT_MS`, and once the A answer is in, the AAAA answer
 *     is waited for only `WEBHOOK_DNS_AAAA_GRACE_MS`.
 *   - A name on the allowlist is the operator's own and may exist only in
 *     /etc/hosts, so it keeps the system resolver, behind a gate: at most
 *     `WEBHOOK_DNS_GLOBAL_CONCURRENCY` such lookups for the process and
 *     `WEBHOOK_DNS_ORG_CONCURRENCY` for one org, a slot being given back
 *     only when the lookup has really returned. The wait for a slot is not
 *     the receiver's time: its clock is stopped meanwhile, and a delivery
 *     that gets no slot within `WEBHOOK_DNS_GATE_WAIT_MS` ends as "name
 *     resolution busy", which is never counted against the receiver.
 *
 * THE CACHE. An answer from the c-ares path whose every address is public
 * is reused for `WEBHOOK_DNS_CACHE_MS`. This does not reopen DNS rebinding,
 * because the protection never rested on the answer being fresh. It rests
 * on two things `guardedFetch` does with whatever this resolver returns, on
 * every request, cached or not:
 *
 *   1. it classifies every returned address and refuses the request if any
 *      is not public, and
 *   2. it pins the socket to exactly those addresses (`pinnedLookup`), so
 *      no second resolution happens between the check and the connect.
 *
 * A cached answer goes through both again. So the only address a cached
 * entry can lead to is one that was this name's answer at most
 * `WEBHOOK_DNS_CACHE_MS` ago and is public. A name that is rebound to an
 * internal address while cached keeps being delivered to its earlier public
 * address until the entry expires; the next lookup then returns the
 * internal address, which is refused and never cached (only all-public
 * answers are stored, and failures are not stored at all). The cache is
 * keyed by name and filled only from our own resolver's answers, so one
 * tenant cannot plant an entry for another's name. What it does cost is
 * ordinary DNS caching: for up to a minute a receiver that moved may be
 * sent to its previous public address (the record's own TTL is not read).
 * Allowlisted names are never cached: they are exempt from the address
 * check, so for them freshness is all there is.
 *
 * WHAT IT HOLDS. Whoever owns a receiver's name decides how many records it
 * has, so every answer, on either path, is cut to its first
 * `WEBHOOK_DNS_MAX_ADDRESSES` before it is vetted, pinned or cached, and at
 * most `WEBHOOK_DNS_CACHE_ENTRIES` names are kept. Expired entries are swept
 * every `WEBHOOK_DNS_CACHE_SWEEP_MS` while any are held, so a name that is
 * never used again is not held on to either.
 */
import { Resolver as CaresResolver } from 'node:dns/promises';
import { classifyIp } from '../net/ip-policy';
import { parseHostAllowlist, systemResolver, type ResolvedAddress, type Resolver } from '../net/outbound';
import {
  WEBHOOK_DNS_AAAA_GRACE_MS,
  WEBHOOK_DNS_CACHE_ENTRIES,
  WEBHOOK_DNS_CACHE_MS,
  WEBHOOK_DNS_CACHE_SWEEP_MS,
  WEBHOOK_DNS_GATE_WAIT_MS,
  WEBHOOK_DNS_GLOBAL_CONCURRENCY,
  WEBHOOK_DNS_MAX_ADDRESSES,
  WEBHOOK_DNS_ORG_CONCURRENCY,
  WEBHOOK_DNS_TIMEOUT_MS,
  WEBHOOK_DNS_TRIES,
  WEBHOOK_SAVE_VET_TIMEOUT_MS,
} from './limits';

// ─── Public names: c-ares ───────────────────────────────────────────────

type Settled = { ok: true; addresses: string[] } | { ok: false; error: unknown };

function settled(query: Promise<string[]>): Promise<Settled> {
  return query.then(
    (addresses): Settled => ({ ok: true, addresses }),
    (error): Settled => ({ ok: false, error }),
  );
}

/** What a lookup whose caller has given up ends with, whatever answers had already arrived. */
function cancelled(): Error {
  return Object.assign(new Error('lookup cancelled'), { code: 'ECANCELLED' });
}

/**
 * Resolve a name with a resolver of its own, cancelled when `signal` aborts.
 * The A answer decides: with one in hand the AAAA answer gets a short grace
 * and is otherwise done without (the socket is pinned to what is returned,
 * so an address not returned is simply never connected to). Only a name
 * with no A answer waits for AAAA.
 *
 * Once `signal` has aborted it fails, even if one family had answered
 * before: cancelling fails only the query still pending, and an answer
 * built from the other would reach a delivery that has already ended.
 */
export async function caresLookup(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]> {
  if (signal.aborted) throw cancelled();
  const resolver = new CaresResolver({ timeout: WEBHOOK_DNS_TIMEOUT_MS, tries: WEBHOOK_DNS_TRIES });
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  let grace: NodeJS.Timeout | undefined;
  try {
    const v6 = settled(resolver.resolve6(hostname));
    const v4 = await settled(resolver.resolve4(hostname));
    const answers: ResolvedAddress[] = [];
    if (v4.ok) for (const address of v4.addresses) answers.push({ address, family: 4 });
    const late = new Promise<null>((resolve) => {
      grace = setTimeout(() => resolve(null), WEBHOOK_DNS_AAAA_GRACE_MS);
    });
    const v6Answer = answers.length > 0 ? await Promise.race([v6, late]) : await v6;
    if (signal.aborted) throw cancelled();
    if (v6Answer === null) resolver.cancel();
    else if (v6Answer.ok) for (const address of v6Answer.addresses) answers.push({ address, family: 6 });
    if (answers.length === 0) throw v4.ok ? new Error('no addresses') : v4.error;
    return answers;
  } finally {
    clearTimeout(grace);
    signal.removeEventListener('abort', cancel);
  }
}

// ─── The cache of all-public answers ────────────────────────────────────

interface CachedAnswer {
  addresses: ResolvedAddress[];
  expires: number;
}

// Shared through globalThis for the reason given in `pdf-worker/runner.ts`.
const CACHE = Symbol.for('docuridge.webhooks.dnsCache');
/** Least recently stored first. */
const cache: Map<string, CachedAnswer> = ((globalThis as Record<symbol, unknown>)[CACHE] ??= new Map()) as Map<
  string,
  CachedAnswer
>;
const SWEEP = Symbol.for('docuridge.webhooks.dnsCacheSweep');
const sweeper: { timer: NodeJS.Timeout | null } = ((globalThis as Record<symbol, unknown>)[SWEEP] ??= {
  timer: null,
}) as { timer: NodeJS.Timeout | null };

/** The first `WEBHOOK_DNS_MAX_ADDRESSES` of an answer, the same ones for the same answer. */
function capped(addresses: ResolvedAddress[]): ResolvedAddress[] {
  return addresses.length > WEBHOOK_DNS_MAX_ADDRESSES ? addresses.slice(0, WEBHOOK_DNS_MAX_ADDRESSES) : addresses;
}

/** Arm the next sweep, unless one is armed or there is nothing to sweep. */
function scheduleSweep(): void {
  if (sweeper.timer || cache.size === 0) return;
  sweeper.timer = setTimeout(sweep, WEBHOOK_DNS_CACHE_SWEEP_MS);
  sweeper.timer.unref?.();
}

/** Drop every expired entry. A full pass, not just the oldest: a clock set back would leave expiries out of order. */
function sweep(): void {
  sweeper.timer = null;
  const now = Date.now();
  for (const [hostname, entry] of cache) if (entry.expires <= now) cache.delete(hostname);
  scheduleSweep();
}

function cached(hostname: string): ResolvedAddress[] | null {
  const entry = cache.get(hostname);
  if (!entry) return null;
  if (entry.expires <= Date.now()) {
    cache.delete(hostname);
    return null;
  }
  return entry.addresses.map((a) => ({ ...a }));
}

function remember(hostname: string, addresses: ResolvedAddress[]): void {
  // Only an answer `guardedFetch` will accept as it stands; see the module comment.
  if (addresses.length === 0 || addresses.some((a) => classifyIp(a.address) !== null)) return;
  cache.delete(hostname);
  cache.set(hostname, {
    addresses: capped(addresses).map((a) => ({ ...a })),
    expires: Date.now() + WEBHOOK_DNS_CACHE_MS,
  });
  if (cache.size > WEBHOOK_DNS_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  scheduleSweep();
}

// ─── Allowlisted names: gated system resolver ───────────────────────────

interface Waiter {
  orgId: string;
  grant: () => void;
}

interface DnsGate {
  active: number;
  perOrg: Map<string, number>;
  waiting: Waiter[];
}

const GATE = Symbol.for('docuridge.webhooks.dnsGate');
const gate: DnsGate = ((globalThis as Record<symbol, unknown>)[GATE] ??= {
  active: 0,
  perOrg: new Map(),
  waiting: [],
}) as DnsGate;

function admitWaiting(): void {
  for (let i = 0; i < gate.waiting.length && gate.active < WEBHOOK_DNS_GLOBAL_CONCURRENCY; ) {
    const waiter = gate.waiting[i]!;
    if ((gate.perOrg.get(waiter.orgId) ?? 0) >= WEBHOOK_DNS_ORG_CONCURRENCY) {
      i++;
      continue;
    }
    gate.waiting.splice(i, 1);
    waiter.grant();
  }
}

/** Resolves with a one-shot release once a slot is free; rejects after `waitMs` or when `signal` aborts. */
function acquire(orgId: string, signal: AbortSignal, waitMs: number): Promise<() => void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('webhook resolver busy'));
      return;
    }
    const giveUp = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', giveUp);
      const at = gate.waiting.indexOf(waiter);
      if (at >= 0) gate.waiting.splice(at, 1);
      reject(new Error('webhook resolver busy'));
    };
    const waiter: Waiter = {
      orgId,
      grant: () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', giveUp);
        gate.active++;
        gate.perOrg.set(orgId, (gate.perOrg.get(orgId) ?? 0) + 1);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          gate.active--;
          const left = (gate.perOrg.get(orgId) ?? 1) - 1;
          if (left > 0) gate.perOrg.set(orgId, left);
          else gate.perOrg.delete(orgId);
          admitWaiting();
        });
      },
    };
    const timer = setTimeout(giveUp, waitMs);
    signal.addEventListener('abort', giveUp, { once: true });
    gate.waiting.push(waiter);
    admitWaiting();
  });
}

// ─── The resolver a delivery uses ───────────────────────────────────────

/** The receiver's clock, as far as resolution moves it. */
export interface ReceiverClock {
  /** Stopped while the delivery waits for something shared. */
  pause(): void;
  resume(): void;
  /** The name is resolved: from here on it is the connection attempt that is timed. */
  resolved(): void;
}

export interface WebhookResolver {
  resolve: Resolver;
  /** True when no system-lookup slot came free in time: no lookup was started, and the receiver is not at fault. */
  starved(): boolean;
}

export type PublicLookup = (hostname: string, signal: AbortSignal) => Promise<ResolvedAddress[]>;

export interface WebhookResolverOptions {
  clock?: ReceiverClock;
  /** Test seams. */
  systemLookup?: Resolver;
  publicLookup?: PublicLookup;
}

/**
 * A resolver for one delivery (or one save-time check) of `orgId`. `signal`
 * is the caller's deadline: it cancels a c-ares lookup and ends the wait for
 * a system-lookup slot, but cannot end a system lookup already started.
 */
export function webhookResolver(
  orgId: string,
  signal: AbortSignal,
  options: WebhookResolverOptions = {},
): WebhookResolver {
  let starved = false;
  const resolveName = async (hostname: string): Promise<ResolvedAddress[]> => {
    if (!parseHostAllowlist(process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS).has(hostname)) {
      const known = cached(hostname);
      if (known) return known;
      const answers = capped(await (options.publicLookup ?? caresLookup)(hostname, signal));
      if (signal.aborted) throw cancelled();
      remember(hostname, answers);
      return answers;
    }
    let release: () => void;
    options.clock?.pause();
    try {
      release = await acquire(orgId, signal, WEBHOOK_DNS_GATE_WAIT_MS);
    } catch (err) {
      starved = true;
      throw err;
    } finally {
      options.clock?.resume();
    }
    const pending = (options.systemLookup ?? systemResolver)(hostname);
    // Settled, not abandoned: the thread is free only now.
    void pending.then(release, release);
    // The caller stops waiting at its deadline even though the lookup cannot be stopped.
    return new Promise<ResolvedAddress[]>((resolve, reject) => {
      const onAbort = () => reject(new Error('lookup abandoned at deadline'));
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  };
  return {
    starved: () => starved,
    resolve: async (hostname) => {
      const answers = capped(await resolveName(hostname));
      // An answer that arrives after the caller gave up goes nowhere: its delivery has ended, and its clock with it.
      if (signal.aborted) throw cancelled();
      options.clock?.resolved();
      return answers;
    },
  };
}

/** The resolver for the check made when a subscription is saved: same paths, one short deadline. */
export function saveTimeResolver(orgId: string): Resolver {
  return webhookResolver(orgId, AbortSignal.timeout(WEBHOOK_SAVE_VET_TIMEOUT_MS)).resolve;
}

/** Test-only: system lookups in flight and callers waiting for a slot. */
export function _dnsGateStats(): { active: number; waiting: number } {
  return { active: gate.active, waiting: gate.waiting.length };
}

/** Test-only: names cached, and addresses held under them. */
export function _webhookDnsCacheStats(): { entries: number; addresses: number } {
  let addresses = 0;
  for (const entry of cache.values()) addresses += entry.addresses.length;
  return { entries: cache.size, addresses };
}

/** Test-only: forget every cached answer. */
export function _clearWebhookDnsCache(): void {
  cache.clear();
  if (sweeper.timer) clearTimeout(sweeper.timer);
  sweeper.timer = null;
}
