/**
 * Admission to a process-wide resource that is counted in units (worker
 * slots, bytes) and asked for by callers who must not be able to keep each
 * other out: the PDF worker's main slots (pdf-worker/runner.ts) and the
 * budget on PDF bytes held in memory (resident-bytes.ts). It is the rule the
 * stored-PDF reads (documents/read-gate.ts) and the image lanes already
 * follow, written once for a resource with sizes and with kinds of work.
 *
 * A request names its caller (`key`: an organisation), its kind of work
 * (`cls`) and how many units it wants. Three things bound what it may take:
 *   - the capacity: units held in all;
 *   - reserves: units kept for one kind of work. Requests of another kind
 *     are admitted while what would be left still holds every other kind's
 *     unused reserve;
 *   - shares: units one caller may hold (`share`, per kind of work or over
 *     all of them, as the resource says). A caller that holds nothing may
 *     always have one request granted, whatever its size, so a share
 *     smaller than a request never refuses it for good.
 *
 * Reserves and shares decide between parties; they never leave units idle
 * that nobody else is waiting for. Once every request has had what it is
 * entitled to by the rules above, what is still free is given out past them:
 *   - past its share, to a caller, while no other caller has a request
 *     waiting that is within its own share. One organisation alone on a
 *     deployment is held to nothing but the capacity;
 *   - out of another kind's reserve (`lendReserves`), while no request of
 *     that kind is waiting.
 * Nothing granted is taken back, so what this costs the party a share or a
 * reserve is for is a wait for ONE holding to end: from the moment its
 * request waits, nothing more is given out past the share or out of the
 * reserve, and what comes free next is its own. Where a holding can last
 * long and that wait would be too much, the resource keeps its reserve
 * unlent (`lendReserves` unset).
 *
 * Who is next. Each caller has a figure for what it has used lately:
 * units x the time it held them, what it holds now included up to now, with
 * what is older halving every `useHalfLifeMs`. It is remembered after the
 * caller's holdings end (for the `useRemembered` callers seen most
 * recently), so giving something back and asking again does not make a
 * caller new. Whenever units come free, and whenever a request arrives, the
 * waiting requests are gone through in order of that figure (least first;
 * among equals, the one that asked first), and each that fits its caller's
 * share, the reserves and the capacity is granted.
 *
 * So the property is: a waiting request that is within its caller's share
 * is passed over only for a request whose caller has used less than its own
 * (or the same, and asked earlier),
 * or for one that fits where it does not (a smaller one, or one of a kind
 * with a reserve). How many requests other callers have waiting, how much
 * they hold and how often they give it back and return do not move them
 * ahead. Nothing is taken back once granted, so the wait of a caller that
 * has used nothing is for one holding to end, not for a line to clear.
 *
 * A request that does not fit never holds back one that does: a caller
 * whose requests are never granted has used nothing, would rank first for
 * good, and could otherwise stand in everyone's way by asking for more than
 * there is.
 *
 * What this does not do: tell one person from many. Callers nobody has seen
 * all count as having used nothing, and are served in the order they asked.
 *
 * The state lives with the caller (on `globalThis`: Next can hold several
 * instances of a module, and the limits are process-wide). Imports nothing.
 */

export interface FairGateRules<C extends string> {
  /** Units in all. Read on every admission, so a setting may change between calls. */
  capacity(): number;
  /** Units of `capacity` kept for each kind of work (a kind left out has none). */
  reserved(capacity: number): Partial<Record<C, number>>;
  /** Units one share may hold of work of kind `cls`, while another caller waits for them. */
  sharePerCaller(capacity: number, cls: C): number;
  /**
   * Lend a kind's unused reserve to other kinds while no request of that
   * kind is waiting. The kind then waits for one holding to end when it
   * comes back, so: only where a holding is short enough for that.
   */
  lendReserves?: boolean;
  /** Requests one share may have waiting; one more is refused at once. */
  maxWaitingPerShare: number;
  /** Requests waiting in all, a backstop on the list's length. */
  maxWaiting: number;
  /** How fast a caller's use is forgotten: it halves in this long. */
  useHalfLifeMs: number;
  /** Callers whose use is remembered once they hold nothing (the most recently seen). */
  useRemembered: number;
  /** The error a request is refused with: no room within its wait, or its share of the wait list is full. */
  busy(): Error;
}

export interface FairGateRequest<C extends string> {
  /** Who is asking: ranks the request by what this caller has used lately. */
  key: string;
  /** What the caller's share is counted under; `key` when left out. */
  share?: string;
  cls: C;
  units: number;
  /** Longest wait before the request is refused as busy. */
  queueMs: number;
  /**
   * Withdraws the request while it waits (its caller has gone away): it is
   * refused as busy, and no longer stands in the way of others. No effect
   * once granted; release the holding instead.
   */
  signal?: AbortSignal;
}

export interface FairGateHolding {
  /** Units held now. */
  readonly units: number;
  /**
   * Hold `units` instead: shrinking admits waiting requests; growing never
   * waits (what it counts exists already), it only delays later ones. A
   * no-op once released.
   */
  resize(units: number): void;
  /** Give the units back. Idempotent. */
  release(): void;
}

interface Held {
  key: string;
  share: string;
  cls: string;
  units: number;
  /** When it last changed size: its use up to then is already on record. */
  since: number;
}

interface Waiting {
  key: string;
  share: string;
  cls: string;
  units: number;
  /** Order of asking, for ties. */
  asked: number;
  grant: () => void;
}

export interface FairGateState {
  held: Set<Held>;
  waiting: Waiting[];
  /** What each caller has used in holdings that ended or changed size (`amount` as of `at`, halving with age), most recently seen last. */
  used: Map<string, { amount: number; at: number }>;
  asked: number;
}

export function newFairGateState(): FairGateState {
  return { held: new Set(), waiting: [], used: new Map(), asked: 0 };
}

export interface FairGate<C extends string> {
  /** Units for one request: at once when they fit, else waiting up to `queueMs`. Rejects with `rules.busy()`. */
  acquire(request: FairGateRequest<C>): Promise<FairGateHolding>;
  /** Units held and requests waiting right now (tests and diagnostics). */
  inFlight(): { held: number; waiting: number };
  /** What `key` has used lately (tests and diagnostics). */
  use(key: string): number;
  /** Forget every caller's use (tests). */
  forgetUse(): void;
}

const whole = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0);

export function fairGate<C extends string>(state: FairGateState, rules: FairGateRules<C>): FairGate<C> {
  const now = () => performance.now();

  const decayed = (key: string, at: number): number => {
    const past = state.used.get(key);
    return past ? past.amount * 0.5 ** (Math.max(0, at - past.at) / rules.useHalfLifeMs) : 0;
  };

  /** Add to a caller's use, and keep the record of callers bounded. */
  const charge = (key: string, amount: number, at: number): void => {
    const total = decayed(key, at) + amount;
    // Re-inserted, so the map's order is "seen most recently last".
    state.used.delete(key);
    state.used.set(key, { amount: total, at });
    if (state.used.size > rules.useRemembered) {
      for (const oldest of state.used.keys()) {
        state.used.delete(oldest);
        if (state.used.size <= rules.useRemembered) break;
      }
    }
  };

  /** The most a request of kind `cls` can ever be granted: the capacity less every other kind's reserve. */
  const ceiling = (capacity: number, cls: string): number => {
    let most = capacity;
    for (const [other, kept] of Object.entries(rules.reserved(capacity)) as Array<[string, number]>) {
      if (other !== cls) most -= whole(kept);
    }
    return Math.max(0, most);
  };

  function admit(): void {
    if (state.waiting.length === 0) return;
    const at = now();
    const capacity = rules.capacity();
    const reserved = Object.entries(rules.reserved(capacity)) as Array<[string, number]>;
    let total = 0;
    const byClass = new Map<string, number>();
    const byShare = new Map<string, number>();
    const inFlight = new Map<string, number>();
    for (const h of state.held) {
      total += h.units;
      byClass.set(h.cls, (byClass.get(h.cls) ?? 0) + h.units);
      byShare.set(h.share, (byShare.get(h.share) ?? 0) + h.units);
      inFlight.set(h.key, (inFlight.get(h.key) ?? 0) + h.units * (at - h.since));
    }
    const useOf = new Map<string, number>();
    const rank = (key: string): number => {
      let use = useOf.get(key);
      if (use === undefined) {
        use = decayed(key, at) + (inFlight.get(key) ?? 0);
        useOf.set(key, use);
      }
      return use;
    };
    const withinShare = (w: Waiting): boolean => {
      const mine = byShare.get(w.share) ?? 0;
      return mine === 0 || mine + w.units <= rules.sharePerCaller(capacity, w.cls as C);
    };
    /** What is free for a request of kind `cls`, less the unused reserve of every other kind (of those in `lent`, nothing). */
    const roomFor = (cls: string, lent?: (other: string) => boolean): number => {
      let room = capacity - total;
      for (const [other, kept] of reserved) {
        if (other !== cls && !lent?.(other)) room -= Math.max(0, whole(kept) - (byClass.get(other) ?? 0));
      }
      return room;
    };
    const grant = (w: Waiting): void => {
      total += w.units;
      byClass.set(w.cls, (byClass.get(w.cls) ?? 0) + w.units);
      byShare.set(w.share, (byShare.get(w.share) ?? 0) + w.units);
      state.waiting.splice(state.waiting.indexOf(w), 1);
      w.grant();
    };
    // In order of rank, and a grant only ever leaves less room, so a request
    // passed over stays passed over until something is given back.
    const order = [...state.waiting].sort((a, b) => rank(a.key) - rank(b.key) || a.asked - b.asked);
    // First what each request is entitled to: within its caller's share,
    // leaving every other kind its reserve.
    let rest: Waiting[] = [];
    for (const w of order) {
      if (withinShare(w) && w.units <= roomFor(w.cls)) grant(w);
      else rest.push(w);
    }
    // Then what nobody else is waiting for. Past its share: only while no
    // other caller waits within its own (one that does is waiting for room,
    // and what is free is the start of it). Out of a kind's reserve: only
    // while no request of that kind waits at all.
    for (const w of [...rest]) {
      const others = rest.filter((o) => o !== w);
      if (!withinShare(w) && others.some((o) => o.key !== w.key && withinShare(o))) continue;
      const lent = rules.lendReserves ? (cls: string) => !others.some((o) => o.cls === cls) : undefined;
      if (w.units > roomFor(w.cls, lent)) continue;
      grant(w);
      rest = others;
    }
  }

  function hold(key: string, share: string, cls: string, units: number): FairGateHolding {
    const held: Held = { key, share, cls, units, since: now() };
    state.held.add(held);
    let released = false;
    /** Put the use so far on the caller's record. */
    const settle = (): void => {
      const at = now();
      charge(key, held.units * (at - held.since), at);
      held.since = at;
    };
    return {
      get units() {
        return released ? 0 : held.units;
      },
      resize(units: number) {
        if (released) return;
        const next = whole(units);
        const shrank = next < held.units;
        settle();
        held.units = next;
        if (shrank) admit();
      },
      release() {
        if (released) return;
        released = true;
        settle();
        state.held.delete(held);
        admit();
      },
    };
  }

  return {
    acquire(request) {
      const { key, cls } = request;
      const share = request.share ?? key;
      // At most what its kind of work can ever have, so one request always
      // fits an idle process.
      const units = Math.min(whole(request.units), ceiling(rules.capacity(), cls));
      return new Promise((resolve, reject) => {
        const { signal } = request;
        if (
          signal?.aborted ||
          state.waiting.length >= rules.maxWaiting ||
          state.waiting.reduce((n, w) => n + (w.share === share ? 1 : 0), 0) >= rules.maxWaitingPerShare
        ) {
          return reject(rules.busy());
        }
        const entry: Waiting = {
          key,
          share,
          cls,
          units,
          asked: state.asked++,
          grant: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', withdraw);
            resolve(hold(key, share, cls, units));
          },
        };
        const timer = setTimeout(() => {
          const at = state.waiting.indexOf(entry);
          if (at < 0) return;
          state.waiting.splice(at, 1);
          signal?.removeEventListener('abort', withdraw);
          reject(rules.busy());
        }, request.queueMs);
        function withdraw(): void {
          const at = state.waiting.indexOf(entry);
          if (at < 0) return;
          state.waiting.splice(at, 1);
          clearTimeout(timer);
          reject(rules.busy());
          // A request that waited may have kept others to their shares.
          admit();
        }
        signal?.addEventListener('abort', withdraw, { once: true });
        // Through the wait list even when there is room: the order of rank
        // decides between this request and whatever is waiting.
        state.waiting.push(entry);
        admit();
      });
    },
    inFlight() {
      let held = 0;
      for (const h of state.held) held += h.units;
      return { held, waiting: state.waiting.length };
    },
    use(key) {
      const at = now();
      let use = decayed(key, at);
      for (const h of state.held) if (h.key === key) use += h.units * (at - h.since);
      return use;
    },
    forgetUse() {
      state.used.clear();
    },
  };
}
