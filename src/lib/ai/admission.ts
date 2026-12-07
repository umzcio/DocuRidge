/**
 * Who may have a call to the AI provider in flight (numbers in `limits.ts`).
 *
 * Every page analysed is one provider call that can take up to the
 * provider's 45 s limit, and a user's per-minute limit bounds only how
 * often they ask: one account with slow pages held about fifteen calls open
 * at once, and the provider queued every other organisation's page behind
 * them until it timed out. So calls in flight are bounded for the process
 * (`DOCURIDGE_AI_CONCURRENCY`, 2 by default) and shared by the rule the PDF
 * worker's slots follow (fair-gate.ts):
 *
 *   - one call in flight per user (the builder analyses one page at a time);
 *   - one organisation, all its users together, never holds every slot:
 *     at most all but one (one, when there is only one), so another
 *     organisation's page is forwarded at once, whoever else is busy. While
 *     another organisation waits, half of them at most;
 *   - a slot that comes free goes to the waiting organisation that has used
 *     the provider least lately, then to its user that has, so making more
 *     accounts gets an organisation no further ahead;
 *   - a page that has no slot within `AI_QUEUE_MS` is answered busy (503),
 *     as is one past its organisation's or user's share of the wait list.
 *
 * The state lives on `globalThis`, like the other gates: the limit is the
 * process's, whatever instances of this module Next makes.
 */
import { fairGate, newFairGateState, type FairGateHolding, type FairGateState } from '../fair-gate';
import { AI_MAX_WAITING, AI_MAX_WAITING_PER_ORG, AI_QUEUE_MS, aiConcurrency } from './limits';

/** No provider slot within the wait, or the wait list is full for this organisation or user. */
export class AiBusyError extends Error {
  constructor() {
    super('AI analysis is busy');
    this.name = 'AiBusyError';
  }
}

/** The request was withdrawn (the browser went away) while it waited. */
export class AiWaitCancelledError extends Error {
  constructor() {
    super('AI analysis cancelled while waiting');
    this.name = 'AiWaitCancelledError';
  }
}

const POOL = Symbol.for('docuridge.aiProvider.gate');
const gate = fairGate<'call'>(
  ((globalThis as Record<symbol, unknown>)[POOL] ??= newFairGateState()) as FairGateState,
  {
    capacity: aiConcurrency,
    reserved: () => ({}),
    sharePerCaller: (capacity) => Math.max(1, Math.floor(capacity / 2)),
    shareCeiling: (capacity) => Math.max(1, capacity - 1),
    perKey: 1,
    maxWaitingPerKey: 1,
    maxWaitingPerShare: AI_MAX_WAITING_PER_ORG,
    maxWaiting: AI_MAX_WAITING,
    rankByShare: true,
    useHalfLifeMs: 5 * 60_000,
    useRemembered: 10_000,
    busy: () => new AiBusyError(),
    aborted: () => new AiWaitCancelledError(),
  },
);

/**
 * A slot for one provider call by `userId` of `orgId`, waiting up to
 * `AI_QUEUE_MS`. Release it when the call has ended. Rejects with
 * AiBusyError, or AiWaitCancelledError once `signal` aborts.
 */
export function admitAiCall(who: { orgId: string; userId: string }, signal?: AbortSignal): Promise<FairGateHolding> {
  return gate.acquire({ key: `${who.orgId}\n${who.userId}`, share: who.orgId, cls: 'call', units: 1, queueMs: AI_QUEUE_MS, signal });
}

/** Provider calls in flight and waiting right now (tests and diagnostics). */
export function aiCallsInFlight(): { held: number; waiting: number } {
  return gate.inFlight();
}

/** Forget every organisation's and user's use (tests). */
export function forgetAiUse(): void {
  gate.forgetUse();
}
