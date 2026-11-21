/**
 * Name resolution for webhook receivers, built so that no tenant's names can
 * hold up another tenant's deliveries or the rest of the app.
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
 *     no public receiver name depends on. The answer is used exactly as
 *     before: every address is checked and the connection is pinned to them.
 *   - A name on the allowlist is the operator's own and may exist only in
 *     /etc/hosts, so it keeps the system resolver, behind a gate: at most
 *     `WEBHOOK_DNS_GLOBAL_CONCURRENCY` such lookups for the process and
 *     `WEBHOOK_DNS_ORG_CONCURRENCY` for one org, a slot being given back
 *     only when the lookup has really returned. The wait for a slot is not
 *     the receiver's time: its clock is stopped meanwhile, and a delivery
 *     that gets no slot within `WEBHOOK_DNS_GATE_WAIT_MS` ends as "name
 *     resolution busy", which is never counted against the receiver.
 */
import { Resolver as CaresResolver } from 'node:dns/promises';
import { parseHostAllowlist, systemResolver, type ResolvedAddress, type Resolver } from '../net/outbound';
import {
  WEBHOOK_DNS_GATE_WAIT_MS,
  WEBHOOK_DNS_GLOBAL_CONCURRENCY,
  WEBHOOK_DNS_ORG_CONCURRENCY,
  WEBHOOK_DNS_TIMEOUT_MS,
  WEBHOOK_DNS_TRIES,
  WEBHOOK_SAVE_VET_TIMEOUT_MS,
} from './limits';

// ─── Public names: c-ares ───────────────────────────────────────────────

/** Resolve A and AAAA with a resolver of its own, cancelled when `signal` aborts. */
export async function caresLookup(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]> {
  if (signal.aborted) throw new Error('lookup cancelled');
  const resolver = new CaresResolver({ timeout: WEBHOOK_DNS_TIMEOUT_MS, tries: WEBHOOK_DNS_TRIES });
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
    const answers: ResolvedAddress[] = [];
    if (v4.status === 'fulfilled') for (const address of v4.value) answers.push({ address, family: 4 });
    if (v6.status === 'fulfilled') for (const address of v6.value) answers.push({ address, family: 6 });
    // A family that did not answer is simply not connected to: the socket is pinned to these.
    if (answers.length === 0) throw v4.status === 'rejected' ? v4.reason : new Error('no addresses');
    return answers;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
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

// Shared through globalThis for the reason given in `pdf-worker/runner.ts`:
// a production build can hold several instances of this module, and the
// limit is for the process.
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

/** The receiver's clock, stopped while its delivery waits for something shared. */
export interface ReceiverClock {
  pause(): void;
  resume(): void;
}

export interface WebhookResolver {
  resolve: Resolver;
  /** True when no system-lookup slot came free in time: no lookup was started, and the receiver is not at fault. */
  starved(): boolean;
}

export interface WebhookResolverOptions {
  clock?: ReceiverClock;
  /** Test seams. */
  systemLookup?: Resolver;
  publicLookup?: (hostname: string, signal: AbortSignal) => Promise<ResolvedAddress[]>;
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
  return {
    starved: () => starved,
    resolve: async (hostname) => {
      if (!parseHostAllowlist(process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS).has(hostname)) {
        return (options.publicLookup ?? caresLookup)(hostname, signal);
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
