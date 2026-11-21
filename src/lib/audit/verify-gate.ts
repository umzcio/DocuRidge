/**
 * Who may verify an audit chain right now.
 *
 * Verifying costs a hash and a signature check per event: seconds of CPU for
 * a long chain, and a long chain is cheap to make (one builder save of a
 * draft with 2,000 fields appends 2,000 events). So verifications that serve
 * requests run a few at a time, process-wide, and no organisation holds
 * more than one of the places: one tenant's long chains cannot keep every
 * other tenant's export waiting. A request that cannot run at once waits
 * its turn, holding nothing (it has read nothing yet), for at most
 * CHAIN_VERIFY_WAIT_MS, and leaves the line when its client goes away.
 */

/** Verifications that run at once, process-wide, and per organisation. */
export const CHAIN_VERIFY_CONCURRENCY = 2;
export const CHAIN_VERIFY_PER_ORG = 1;
/** Requests that may wait their turn: in all, per organisation and per user. */
export const CHAIN_VERIFY_MAX_WAITING = 16;
export const CHAIN_VERIFY_MAX_WAITING_PER_ORG = 2;
export const CHAIN_VERIFY_MAX_WAITING_PER_USER = 1;
/** Longest a request waits for its turn. */
export const CHAIN_VERIFY_WAIT_MS = 15_000;

/** No place for this verification now: too many are waiting already, or its wait ran out. Answer 503 and let the caller retry. */
export class ChainVerifyBusyError extends Error {
  constructor() {
    super('The audit trail is being verified for other requests. Try again shortly.');
    this.name = 'ChainVerifyBusyError';
  }
}

/** The request went away while it waited its turn. */
export class ChainVerifyAbandonedError extends Error {
  constructor() {
    super('The request was abandoned while it waited to verify the audit trail.');
    this.name = 'ChainVerifyAbandonedError';
  }
}

export interface ChainVerifyCaller {
  orgId: string;
  userId: string;
}

interface Waiting extends ChainVerifyCaller {
  grant: () => void;
}

const gate = { active: [] as ChainVerifyCaller[], waiting: [] as Waiting[] };

const runnable = (who: ChainVerifyCaller) =>
  gate.active.length < CHAIN_VERIFY_CONCURRENCY &&
  gate.active.filter((a) => a.orgId === who.orgId).length < CHAIN_VERIFY_PER_ORG;

/** Give free places to those waiting, first come first served among those whose organisation has room. */
function admitWaiting(): void {
  for (let i = 0; i < gate.waiting.length; ) {
    const next = gate.waiting[i]!;
    if (!runnable(next)) {
      i++;
      continue;
    }
    gate.waiting.splice(i, 1);
    gate.active.push(next);
    next.grant();
  }
}

function waitForTurn(who: ChainVerifyCaller, signal: AbortSignal | undefined): Promise<ChainVerifyCaller> {
  return new Promise((resolve, reject) => {
    if (
      gate.waiting.length >= CHAIN_VERIFY_MAX_WAITING ||
      gate.waiting.filter((w) => w.orgId === who.orgId).length >= CHAIN_VERIFY_MAX_WAITING_PER_ORG ||
      gate.waiting.filter((w) => w.userId === who.userId).length >= CHAIN_VERIFY_MAX_WAITING_PER_USER
    ) {
      return reject(new ChainVerifyBusyError());
    }
    const leave = (err: Error) => {
      const at = gate.waiting.indexOf(entry);
      if (at === -1) return; // granted meanwhile
      gate.waiting.splice(at, 1);
      settle();
      reject(err);
    };
    const onAbort = () => leave(new ChainVerifyAbandonedError());
    const timer = setTimeout(() => leave(new ChainVerifyBusyError()), CHAIN_VERIFY_WAIT_MS);
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const entry: Waiting = {
      ...who,
      grant: () => {
        settle();
        resolve(entry);
      },
    };
    gate.waiting.push(entry);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run `work` (a chain verification) in one of the places, waiting for one if
 * need be. Rejects with `ChainVerifyBusyError` when the line is full for
 * this caller or the wait runs out, and with `ChainVerifyAbandonedError`
 * when `signal` fires first; in both cases `work` never started. Take the
 * place before reading anything of the chain: a request that is turned away
 * should have cost nothing.
 */
export async function withChainVerification<T>(
  who: ChainVerifyCaller,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new ChainVerifyAbandonedError();
  let place: ChainVerifyCaller;
  // Anyone waiting who could run was given a place when one came free.
  if (runnable(who)) {
    place = { ...who };
    gate.active.push(place);
  } else {
    place = await waitForTurn(who, signal);
  }
  try {
    return await work();
  } finally {
    gate.active.splice(gate.active.indexOf(place), 1);
    admitWaiting();
  }
}

/** Verifications running and waiting right now (tests and diagnostics). */
export function chainVerificationsInFlight(): { active: number; waiting: number } {
  return { active: gate.active.length, waiting: gate.waiting.length };
}
