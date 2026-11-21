/**
 * Bounded name resolution for webhook deliveries.
 *
 * `guardedFetch` resolves the receiver's name with the system resolver
 * (`dns.lookup`, i.e. `getaddrinfo`), which runs on the libuv thread pool and
 * cannot be cancelled: when a delivery gives up at its deadline the lookup
 * keeps its thread until the resolver itself returns. A receiver name whose
 * DNS answers slowly is attacker-chosen, and the pool is shared with file
 * reads and password hashing.
 *
 * So a lookup takes a slot first and gives it back only when the lookup has
 * really returned, not when its delivery stopped waiting. At most
 * `WEBHOOK_DNS_GLOBAL_CONCURRENCY` lookups are in flight for the process and
 * `WEBHOOK_DNS_ORG_CONCURRENCY` for one org. A delivery that gets no slot
 * before its deadline fails as "resolver busy" without having started one.
 */
import { systemResolver, type Resolver } from '../net/outbound';
import { WEBHOOK_DNS_GLOBAL_CONCURRENCY, WEBHOOK_DNS_ORG_CONCURRENCY } from './limits';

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

/** Resolves with a one-shot release once a slot is free; rejects when `signal` aborts first. */
function acquire(orgId: string, signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('webhook resolver busy'));
      return;
    }
    const waiter: Waiter = {
      orgId,
      grant: () => {
        signal.removeEventListener('abort', onAbort);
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
    const onAbort = () => {
      const at = gate.waiting.indexOf(waiter);
      if (at >= 0) gate.waiting.splice(at, 1);
      reject(new Error('webhook resolver busy'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    gate.waiting.push(waiter);
    admitWaiting();
  });
}

export interface GatedResolver {
  resolve: Resolver;
  /** True when the delivery's deadline passed while it was still waiting for a slot: no lookup was started. */
  starved(): boolean;
}

/**
 * A resolver for one delivery of `orgId`. `signal` is the delivery's
 * deadline: it ends the wait for a slot, never a lookup already started.
 */
export function gatedResolver(orgId: string, signal: AbortSignal, lookup: Resolver = systemResolver): GatedResolver {
  let starved = false;
  return {
    starved: () => starved,
    resolve: async (hostname) => {
      let release: () => void;
      try {
        release = await acquire(orgId, signal);
      } catch (err) {
        starved = true;
        throw err;
      }
      const pending = lookup(hostname);
      // Settled, not abandoned: the thread is free only now.
      void pending.then(release, release);
      return pending;
    },
  };
}

/** Test-only: lookups in flight and deliveries waiting for a slot. */
export function _dnsGateStats(): { active: number; waiting: number } {
  return { active: gate.active, waiting: gate.waiting.length };
}
