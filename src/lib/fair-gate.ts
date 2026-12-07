/**
 * Admission to a process-wide resource that is counted in units (worker
 * slots, bytes) and asked for by callers who must not be able to keep each
 * other out: the PDF worker's main slots (pdf-worker/runner.ts), the budget
 * on PDF bytes held in memory (resident-bytes.ts) and the stored-PDF reads
 * with the lines inside them (documents/read-gate.ts). It is the rule the
 * image lanes already follow, written once for a resource with sizes and
 * with kinds of work.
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
 * or for one that fits where it does not (one of a kind with a reserve, or
 * a smaller one: but by a smaller one that asked after it, only
 * `KEEP_ROOM_AFTER` times, see below). How many requests other callers have
 * waiting, how much they hold and how often they give it back and return do
 * not move them ahead. Nothing is taken back once granted, so the wait of a
 * caller that has used nothing is for one holding to end, not for a line to
 * clear.
 *
 * Sizes. Smaller requests fit where a larger one does not, and every unit
 * given back is room for one of them, so a steady supply of small requests,
 * each within its caller's share, could keep a larger one waiting for good
 * (the shares of several callers can add up to more than the capacity).
 * So once a waiting request within its share, and no larger than a share,
 * has been passed `KEEP_ROOM_AFTER` times by smaller ones that asked after
 * it, room is kept for it: nothing else is granted room it would need (a
 * kind's own unused reserve, which it could never have, is not that room),
 * so it is granted after at most as many holdings end as it is units short.
 * One request at a time, the best ranked; for as long as it waits within
 * its share, and never longer than its wait.
 *
 * A request that never fits never holds back one that does: a caller
 * whose requests are never granted has used nothing, would rank first for
 * good, and could otherwise stand in everyone's way by asking for more than
 * there is. Room is kept only for a request no larger than its kind can
 * ever have and than a share (a caller that holds nothing may still ask for
 * more, and have it once it fits, but not with the rest left idle for it),
 * and for no longer than it waits. Nor does a full wait list: its caps
 * (`maxWaiting`, per share, per key) are applied to a request only once it
 * has been gone through with the rest and would wait, so whoever can fill
 * the list cannot keep out a request that fits.
 *
 * What this does not do: tell one person from many. Callers nobody has seen
 * all count as having used nothing, and are served in the order they asked.
 *
 * Callers and the party they answer to. A resource whose callers are cheap
 * to make (a signing link, an API token) names, as `share`, the party that
 * makes them: the organisation. The share's limits are then on all its
 * callers together, so making more callers does not make more share, while
 * the rank still goes by each caller's own use, so a party's light callers
 * are not kept behind its heavy ones. Such a resource may also want, per
 * caller, a hard cap on what it holds (`perKey`) and on what it has waiting
 * (`maxWaitingPerKey`), and, per share, a ceiling it is held to even with
 * nobody else waiting (`shareCeiling`): what that leaves free is there for
 * whoever comes next at once, however long the share's own holdings last.
 * Where a party's fresh callers would otherwise rank level with another
 * party's caller and win by asking first (a resource of one or two units,
 * where a share's limits cannot keep them apart), the rank may go by the
 * share's use first (`rankByShare`). And where the wait list must stay short
 * (`makeRoom`), a full one makes room for a newcomer at the expense of the
 * share best off, not of whoever asked last.
 *
 * Time a holding spends waiting on something else (another gate's line),
 * run through `whileWaiting`, is not counted as its caller's use: that line
 * ranks it by its own measure, and a caller kept waiting there behind other
 * callers' work must not lose its turn here for it.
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
  /**
   * Requests one share may have waiting; one more is refused at once. Like
   * every cap on the wait list, it applies only to a request that would
   * wait: one that is granted on arrival is never refused for it.
   */
  maxWaitingPerShare: number;
  /** Requests waiting in all, a backstop on the list's length (for a request that would wait). */
  maxWaiting: number;
  /** How fast a caller's use is forgotten: it halves in this long. */
  useHalfLifeMs: number;
  /** Callers whose use is remembered once they hold nothing (the most recently seen). */
  useRemembered: number;
  /** The error a request is refused with: no room within its wait, or its share of the wait list is full. */
  busy(): Error;
  /**
   * Units one share may hold of work of kind `cls` even while nobody else
   * waits (left out: the capacity). A share that holds nothing may still
   * always have one request granted.
   */
  shareCeiling?(capacity: number, cls: C): number;
  /** Units one key may hold at once, whatever is free (left out: no cap but its share's). A key that holds nothing may always have one request granted. */
  perKey?: number;
  /** Requests one key may have waiting; one more is refused at once (left out: only its share's cap). */
  maxWaitingPerKey?: number;
  /** The error a waiting request is refused with when its `signal` aborts (left out: `busy()`). */
  aborted?(): Error;
  /**
   * When the wait list is full (`maxWaiting`), make room for a request at
   * the expense of a share better off than its own would be: one with more
   * requests waiting than its share would have with it, or with as many and
   * units held besides where its share holds none. Of those, the share with
   * the most waiting (then the one holding units, then the one whose newest
   * request's caller has used the most) has its newest request refused as
   * busy. With no such share the arriving request is the one refused: it has
   * lost nothing yet, and the request it would put out may be its share's
   * only one. Left out: a full list refuses every arrival.
   */
  makeRoom?: boolean;
  /**
   * Rank waiting requests by what their share has used lately first, and by
   * what their caller has used only among requests of shares that have used
   * the same. For a resource whose shares are parties that make callers
   * freely: a party's fresh callers have used nothing each, and would
   * otherwise rank level with, and ahead of by asking first, another
   * party's caller every time the first party holds nothing.
   */
  rankByShare?: boolean;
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
  /** Aborted before or while the request waits: it leaves the wait list at once, refused with `rules.aborted()`. */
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
  /**
   * Run `wait` (a wait in another gate's line) without counting the time it
   * takes as the caller's use. The units stay held all the while.
   */
  whileWaiting<T>(wait: () => Promise<T>): Promise<T>;
}

interface Held {
  key: string;
  share: string;
  cls: string;
  units: number;
  /** When it last changed size: its use up to then is already on record. */
  since: number;
  /** Waits in progress through `whileWaiting`: while any is, its time is not use. */
  paused: number;
}

interface Waiting {
  key: string;
  share: string;
  cls: string;
  units: number;
  /** Order of asking, for ties. */
  asked: number;
  grant: () => void;
  /** Put out of the wait list to make room (`makeRoom`): refused as busy. */
  evict: () => void;
  /** Times a smaller request that asked after it was granted room it needed (see `KEEP_ROOM_AFTER`). */
  passed: number;
}

export interface FairGateState {
  held: Set<Held>;
  waiting: Waiting[];
  /** What each caller has used in holdings that ended or changed size (`amount` as of `at`, halving with age), most recently seen last. */
  used: Map<string, { amount: number; at: number }>;
  /** The same for each share (`rankByShare`). */
  usedByShare?: Map<string, { amount: number; at: number }>;
  asked: number;
  /** The waiting request room is being kept for, if any (see `KEEP_ROOM_AFTER`). */
  keptFor?: Waiting | null;
}

export function newFairGateState(): FairGateState {
  return { held: new Set(), waiting: [], used: new Map(), usedByShare: new Map(), asked: 0 };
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

/**
 * How often a waiting request within its share may be passed over by a
 * smaller one that asked after it and took room it needed, before room is
 * kept for it. Smaller requests fit where a larger one does not, so without
 * this a steady supply of them, each within its own share, kept a larger
 * one waiting until its wait ran out, however its caller ranked (a Save of
 * several documents behind other organisations' previews).
 */
export const KEEP_ROOM_AFTER = 1;

export function fairGate<C extends string>(state: FairGateState, rules: FairGateRules<C>): FairGate<C> {
  const now = () => performance.now();

  const shareBook = (state.usedByShare ??= new Map());
  type Book = FairGateState['used'];
  const decayedIn = (book: Book, id: string, at: number): number => {
    const past = book.get(id);
    return past ? past.amount * 0.5 ** (Math.max(0, at - past.at) / rules.useHalfLifeMs) : 0;
  };
  const decayed = (key: string, at: number): number => decayedIn(state.used, key, at);

  /** Add to a caller's use (and its share's, where shares are ranked), and keep the records bounded. */
  const charge = (key: string, share: string, amount: number, at: number): void => {
    const books: Array<[Book, string]> = rules.rankByShare ? [[state.used, key], [shareBook, share]] : [[state.used, key]];
    for (const [book, id] of books) {
      const total = decayedIn(book, id, at) + amount;
      // Re-inserted, so the map's order is "seen most recently last".
      book.delete(id);
      book.set(id, { amount: total, at });
      if (book.size > rules.useRemembered) {
        for (const oldest of book.keys()) {
          book.delete(oldest);
          if (book.size <= rules.useRemembered) break;
        }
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
    if (state.keptFor && !state.waiting.includes(state.keptFor)) state.keptFor = null;
    if (state.waiting.length === 0) return;
    const at = now();
    const capacity = rules.capacity();
    const reserved = Object.entries(rules.reserved(capacity)) as Array<[string, number]>;
    let total = 0;
    const byClass = new Map<string, number>();
    const byShare = new Map<string, number>();
    const byKey = new Map<string, number>();
    const inFlight = new Map<string, number>();
    const shareInFlight = new Map<string, number>();
    for (const h of state.held) {
      if (h.paused === 0) shareInFlight.set(h.share, (shareInFlight.get(h.share) ?? 0) + h.units * (at - h.since));
      total += h.units;
      byClass.set(h.cls, (byClass.get(h.cls) ?? 0) + h.units);
      byShare.set(h.share, (byShare.get(h.share) ?? 0) + h.units);
      byKey.set(h.key, (byKey.get(h.key) ?? 0) + h.units);
      if (h.paused === 0) inFlight.set(h.key, (inFlight.get(h.key) ?? 0) + h.units * (at - h.since));
    }
    // Nothing free for anything that asks for a unit: nothing to rank. (A
    // long wait list behind a full resource is gone through on every arrival.)
    if (total >= capacity && state.waiting.every((w) => w.units > 0)) return;
    const useOf = new Map<string, number>();
    const rank = (key: string): number => {
      let use = useOf.get(key);
      if (use === undefined) {
        use = decayed(key, at) + (inFlight.get(key) ?? 0);
        useOf.set(key, use);
      }
      return use;
    };
    const shareUseOf = new Map<string, number>();
    const shareRank = (share: string): number => {
      if (!rules.rankByShare) return 0;
      let use = shareUseOf.get(share);
      if (use === undefined) {
        use = decayedIn(shareBook, share, at) + (shareInFlight.get(share) ?? 0);
        shareUseOf.set(share, use);
      }
      return use;
    };
    const withinShare = (w: Waiting): boolean => {
      const mine = byShare.get(w.share) ?? 0;
      return mine === 0 || mine + w.units <= rules.sharePerCaller(capacity, w.cls as C);
    };
    /** Within the hard caps, which hold whoever else is or is not waiting: the key's, and the share's ceiling. */
    const withinCaps = (w: Waiting): boolean => {
      const keyHolds = byKey.get(w.key) ?? 0;
      if (rules.perKey !== undefined && keyHolds > 0 && keyHolds + w.units > rules.perKey) return false;
      const shareHolds = byShare.get(w.share) ?? 0;
      return !rules.shareCeiling || shareHolds === 0 || shareHolds + w.units <= rules.shareCeiling(capacity, w.cls as C);
    };
    /** What a request is entitled to, room permitting. */
    const entitled = (w: Waiting): boolean => withinShare(w) && withinCaps(w);
    /** What is free for a request of kind `cls`, less the unused reserve of every other kind (of those in `lent`, nothing). */
    const roomFor = (cls: string, lent?: (other: string) => boolean): number => {
      let room = capacity - total;
      for (const [other, kept] of reserved) {
        if (other !== cls && !lent?.(other)) room -= Math.max(0, whole(kept) - (byClass.get(other) ?? 0));
      }
      return room;
    };
    /**
     * Whether granting `w` leaves a request of kind `cls` less room: always,
     * unless all of it comes out of the unused reserve of `w`'s own kind,
     * which a request of another kind could never have had.
     */
    const takesFrom = (w: Waiting, cls: string): boolean => {
      if (w.units === 0) return false;
      if (w.cls === cls) return true;
      const kept = whole(reserved.find(([other]) => other === w.cls)?.[1] ?? 0);
      return w.units > Math.max(0, kept - (byClass.get(w.cls) ?? 0));
    };
    // Room kept for one request (`KEEP_ROOM_AFTER`): nothing else is granted
    // room it needs, so it has the next that comes free. Only while it waits
    // within its share, and only for a request no larger than a share (a
    // caller that holds nothing may ask for more, but not have the rest kept
    // waiting for it) and than its kind can ever have.
    const largestKept = new Map<string, number>();
    const keepable = (w: Waiting): boolean => {
      let most = largestKept.get(w.cls);
      if (most === undefined) {
        most = Math.min(rules.sharePerCaller(capacity, w.cls as C), ceiling(capacity, w.cls));
        largestKept.set(w.cls, most);
      }
      return w.units <= most && entitled(w);
    };
    let keptFor = state.keptFor ?? null;
    if (keptFor && !keepable(keptFor)) keptFor = null;
    const blocked = (w: Waiting): boolean => keptFor !== null && w !== keptFor && takesFrom(w, keptFor.cls);
    const kinds = new Set(state.waiting.map((w) => w.cls));
    const grants: Array<{ w: Waiting; from: Set<string> }> = [];
    const grantedNow = new Set<Waiting>();
    const grant = (w: Waiting): void => {
      grants.push({ w, from: new Set([...kinds].filter((cls) => takesFrom(w, cls))) });
      grantedNow.add(w);
      if (w === keptFor) keptFor = null;
      total += w.units;
      byClass.set(w.cls, (byClass.get(w.cls) ?? 0) + w.units);
      byShare.set(w.share, (byShare.get(w.share) ?? 0) + w.units);
      byKey.set(w.key, (byKey.get(w.key) ?? 0) + w.units);
      state.waiting.splice(state.waiting.indexOf(w), 1);
      w.grant();
    };
    if (keptFor && keptFor.units <= roomFor(keptFor.cls)) grant(keptFor);
    // In order of rank, and a grant only ever leaves less room, so a request
    // passed over stays passed over until something is given back.
    const order = [...state.waiting].sort(
      (a, b) => shareRank(a.share) - shareRank(b.share) || rank(a.key) - rank(b.key) || a.asked - b.asked,
    );
    // First what each request is entitled to: within its caller's share,
    // leaving every other kind its reserve.
    const rest: Waiting[] = [];
    for (const w of order) {
      if (entitled(w) && w.units <= roomFor(w.cls) && !blocked(w)) grant(w);
      else rest.push(w);
    }
    // Then what nobody else is waiting for. Past its share: only while no
    // other caller waits within its own (one that does is waiting for room,
    // and what is free is the start of it). Out of a kind's reserve: only
    // while no request of that kind waits at all. Never past a hard cap.
    // The list can be thousands long, so what each request is checked
    // against is counted once, and again only after a grant (a few at most):
    // a grant only ever makes other requests less entitled.
    const granted = new Set<Waiting>();
    let entitledKeys = new Map<string, number>();
    let waitingByClass = new Map<string, number>();
    const recount = (): void => {
      entitledKeys = new Map();
      waitingByClass = new Map();
      for (const o of rest) {
        if (granted.has(o)) continue;
        if (entitled(o)) entitledKeys.set(o.key, (entitledKeys.get(o.key) ?? 0) + 1);
        waitingByClass.set(o.cls, (waitingByClass.get(o.cls) ?? 0) + 1);
      }
    };
    recount();
    for (const w of rest) {
      if (blocked(w) || !withinCaps(w)) continue;
      const otherEntitled = entitledKeys.size > 1 || (entitledKeys.size === 1 && !entitledKeys.has(w.key));
      if (!withinShare(w) && otherEntitled) continue;
      const lent = rules.lendReserves
        ? (cls: string) => (waitingByClass.get(cls) ?? 0) - (w.cls === cls ? 1 : 0) === 0
        : undefined;
      if (w.units > roomFor(w.cls, lent)) continue;
      grant(w);
      granted.add(w);
      recount();
    }
    // A request within its share that a smaller one, asking after it, has
    // taken room from: once that has happened `KEEP_ROOM_AFTER` times, room
    // is kept for it (for the best ranked such request, one at a time).
    if (grants.length > 0) {
      for (const w of state.waiting) {
        if (!keepable(w)) continue;
        if (grants.some((g) => g.w.asked > w.asked && g.w.units < w.units && g.from.has(w.cls))) w.passed++;
      }
    }
    keptFor ??= order.find((w) => !grantedNow.has(w) && w.passed >= KEEP_ROOM_AFTER && keepable(w)) ?? null;
    state.keptFor = keptFor;
  }

  function hold(key: string, share: string, cls: string, units: number): FairGateHolding {
    const held: Held = { key, share, cls, units, since: now(), paused: 0 };
    state.held.add(held);
    let released = false;
    /** Put the use so far on the caller's record (none while a wait elsewhere is in progress). */
    const settle = (): void => {
      const at = now();
      if (held.paused === 0) charge(key, share, held.units * (at - held.since), at);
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
      async whileWaiting(wait) {
        settle();
        held.paused++;
        try {
          return await wait();
        } finally {
          // From here its time is use again; none of the wait's is.
          held.since = now();
          held.paused--;
        }
      },
    };
  }

  /** What `key` has used lately, its holdings now included (time in `whileWaiting` aside). */
  const usedLately = (key: string, at: number): number => {
    let use = decayed(key, at);
    for (const h of state.held) if (h.key === key && h.paused === 0) use += h.units * (at - h.since);
    return use;
  };

  /**
   * `makeRoom`: put out the newest waiting request of a share better off
   * than `share` would be with one more waiting (it has `mine`). Whether one
   * was put out.
   */
  function makeRoomFor(share: string, mine: number): boolean {
    const counts = new Map<string, number>();
    const newest = new Map<string, Waiting>();
    for (const w of state.waiting) {
      counts.set(w.share, (counts.get(w.share) ?? 0) + 1);
      newest.set(w.share, w);
    }
    const holding = new Set<string>();
    for (const h of state.held) if (h.units > 0) holding.add(h.share);
    const at = now();
    const newestCallersUse = (s: string) => usedLately(newest.get(s)!.key, at);
    let heaviest: string | null = null;
    let most = 0;
    for (const [other, n] of counts) {
      if (other === share) continue;
      const betterOff = n > mine + 1 || (n === mine + 1 && holding.has(other) && !holding.has(share));
      if (!betterOff) continue;
      const ahead =
        heaviest === null ||
        n > most ||
        (n === most &&
          (holding.has(other) !== holding.has(heaviest) ? holding.has(other) : newestCallersUse(other) > newestCallersUse(heaviest)));
      if (ahead) {
        heaviest = other;
        most = n;
      }
    }
    if (heaviest === null) return false;
    const out = newest.get(heaviest)!;
    state.waiting.splice(state.waiting.indexOf(out), 1);
    out.evict();
    return true;
  }

  return {
    acquire(request) {
      const { key, cls } = request;
      const share = request.share ?? key;
      // At most what its kind of work can ever have, so one request always
      // fits an idle process.
      const units = Math.min(whole(request.units), ceiling(rules.capacity(), cls));
      const { signal } = request;
      const aborted = () => (rules.aborted ? rules.aborted() : rules.busy());
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(aborted());
        /** Out of the wait list, refused with `err`; what it stood in front of may now fit. */
        const leave = (err: Error): void => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const at = state.waiting.indexOf(entry);
          if (at < 0) return;
          state.waiting.splice(at, 1);
          reject(err);
          admit();
        };
        const onAbort = () => leave(aborted());
        const entry: Waiting = {
          key,
          share,
          cls,
          units,
          asked: state.asked++,
          passed: 0,
          grant: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(hold(key, share, cls, units));
          },
          evict: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(rules.busy());
          },
        };
        const timer = setTimeout(() => leave(rules.busy()), request.queueMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        // Through the wait list even when there is room: the order of rank
        // decides between this request and whatever is waiting.
        state.waiting.push(entry);
        admit();
        if (!state.waiting.includes(entry)) return;
        // Still waiting: only now do the caps on the wait list apply. They
        // bound what waits; a request that fits now holds a connection no
        // longer than one that is refused, and refusing it because others
        // are waiting for what it does not need would let anyone who can
        // fill the list shut everyone out (a signer's body that fits the
        // room kept for it, behind a list of builder requests).
        state.waiting.splice(state.waiting.indexOf(entry), 1);
        const mine = state.waiting.reduce((n, w) => n + (w.share === share ? 1 : 0), 0);
        const full = state.waiting.length >= rules.maxWaiting;
        const refused =
          mine >= rules.maxWaitingPerShare ||
          (rules.maxWaitingPerKey !== undefined &&
            state.waiting.reduce((n, w) => n + (w.key === key ? 1 : 0), 0) >= rules.maxWaitingPerKey) ||
          (full && !(rules.makeRoom && makeRoomFor(share, mine)));
        if (refused) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(rules.busy());
          // While it was in the list it counted against what others may be
          // given past their shares or out of a reserve.
          admit();
          return;
        }
        // Back in its place: it was the newest, and nothing has been queued since.
        state.waiting.push(entry);
        // A request put out to make room may have been what kept another from
        // being given room past its share or out of a reserve.
        if (full) admit();
      });
    },
    inFlight() {
      let held = 0;
      for (const h of state.held) held += h.units;
      return { held, waiting: state.waiting.length };
    },
    use(key) {
      return usedLately(key, now());
    },
    forgetUse() {
      state.used.clear();
      shareBook.clear();
    },
  };
}
