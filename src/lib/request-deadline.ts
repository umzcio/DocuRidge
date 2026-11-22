/**
 * An overall time limit on one request's work. Each wait and each job inside
 * the request is given its own limit or the time the request has left,
 * whichever is less (`clamp`), so the request ends by its deadline however
 * long others keep it waiting, and gives back what it holds when it does.
 * Without one, every wait (for room, for a worker) and every job came with
 * its own full limit, one after another, and a request that held a large
 * body had no end but the client's patience.
 *
 * Imports nothing.
 */

export interface RequestDeadline {
  /** The limit it was made with. */
  readonly ms: number;
  /** Milliseconds left; 0 once it has passed. */
  remaining(): number;
  expired(): boolean;
  /** `limit`, or the time left when that is less (0 once it has passed): what one wait or job inside the request may take. */
  clamp(limit: number): number;
}

export function requestDeadline(ms: number, now: () => number = () => performance.now()): RequestDeadline {
  const end = now() + ms;
  const remaining = () => Math.max(0, Math.floor(end - now()));
  return {
    ms,
    remaining,
    expired: () => remaining() <= 0,
    clamp: (limit) => Math.min(limit, remaining()),
  };
}
