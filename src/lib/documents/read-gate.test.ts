import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DOCUMENT_READ_CONCURRENCY,
  DOCUMENT_MAKE_CONCURRENCY,
  DOCUMENT_READ_MAX_MS,
  DOCUMENT_READ_MAX_WAITING,
  DOCUMENT_READ_MAX_WAITING_PER_KEY,
  DOCUMENT_READ_MAX_WAITING_PER_ORG,
  DOCUMENT_READ_PER_KEY,
  DOCUMENT_VERIFY_CONCURRENCY,
  DOCUMENT_READ_USE_HALF_LIFE_MS,
  DocumentReadAbortedError,
  DocumentReadBusyError,
  admitDocumentRead,
  documentReadOrgCeiling,
  documentReadUse,
  documentReadsInFlight,
  forgetDocumentReadUse,
  withDocumentMake,
  withDocumentVerify,
  type DocumentReadSlot,
} from './read-gate';

/** Unless a case says otherwise, each caller is of an organisation of its own. */
const orgOf = (key: string) => `org:${key}`;
const held: DocumentReadSlot[] = [];
const admit = async (key: string, org = orgOf(key)) => {
  const slot = await admitDocumentRead(key, org);
  held.push(slot);
  return slot;
};
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
/** Release every slot as it is granted until nothing is in flight or waiting. */
const drain = async () => {
  for (;;) {
    for (const slot of held.splice(0)) slot.release();
    await tick();
    const { active, waiting } = documentReadsInFlight();
    if (active === 0 && waiting === 0 && held.length === 0) return;
  }
};

afterEach(() => {
  vi.useRealTimers();
  for (const slot of held.splice(0)) slot.release();
  delete process.env.DOCUMENT_READ_CONCURRENCY;
  delete process.env.DOCUMENT_READ_QUEUE_MS;
  expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
  // Each case starts with callers nobody has seen.
  forgetDocumentReadUse();
});

describe('admitDocumentRead', () => {
  it('admits up to the process-wide limit, whoever asks, and refuses the next after its wait', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '3';
    process.env.DOCUMENT_READ_QUEUE_MS = '30';
    await admit('a');
    await admit('b');
    await admit('c');
    await expect(admitDocumentRead('d', orgOf('d'))).rejects.toBeInstanceOf(DocumentReadBusyError);
    expect(documentReadsInFlight()).toEqual({ active: 3, waiting: 0 });
  });

  it('a waiting read is admitted when a slot is released, first come first served', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    const first = await admit('a');
    const order: string[] = [];
    const second = admit('b').then((s) => (order.push('b'), s));
    const third = admit('c').then((s) => (order.push('c'), s));
    await tick();
    expect(documentReadsInFlight()).toEqual({ active: 1, waiting: 2 });
    first.release();
    (await second).release();
    await third;
    expect(order).toEqual(['b', 'c']);
  });

  it('holds one caller to its share without holding up the callers behind it', async () => {
    process.env.DOCUMENT_READ_QUEUE_MS = '30';
    const mine = await Promise.all(Array.from({ length: DOCUMENT_READ_PER_KEY }, () => admit('sign:r1')));
    const seventh = admit('sign:r1');
    // Another caller is admitted at once, past the one that waits.
    await admit('sign:r2');
    mine[0]!.release();
    await seventh;
    await expect(admitDocumentRead('sign:r1', orgOf('sign:r1'))).rejects.toBeInstanceOf(DocumentReadBusyError);
  });

  it('refuses at once when the wait list is at its backstop', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    process.env.DOCUMENT_READ_QUEUE_MS = '300';
    await admit('a');
    const waiting = Array.from({ length: DOCUMENT_READ_MAX_WAITING }, (_, i) => admitDocumentRead(`w${i}`, orgOf(`w${i}`)));
    const started = Date.now();
    await expect(admitDocumentRead('late', orgOf('late'))).rejects.toBeInstanceOf(DocumentReadBusyError);
    expect(Date.now() - started).toBeLessThan(40);
    const outcomes = await Promise.allSettled(waiting);
    expect(outcomes.every((o) => o.status === 'rejected')).toBe(true);
  });

  it('admits a caller under its share whenever a slot is free, whoever is waiting', async () => {
    process.env.DOCUMENT_READ_QUEUE_MS = '60';
    // Three callers at their share, each with as many more queued as it may have: 18 of 32 slots taken.
    const queued: Array<Promise<unknown>> = [];
    for (const key of ['a0', 'a1', 'a2']) {
      for (let i = 0; i < DOCUMENT_READ_PER_KEY; i++) await admit(key);
      for (let i = 0; i < 86; i++) queued.push(admitDocumentRead(key, orgOf(key)).catch((err: unknown) => err));
    }
    expect(documentReadsInFlight()).toEqual({ active: 18, waiting: 3 * DOCUMENT_READ_MAX_WAITING_PER_KEY });
    // Fourteen slots are free: another caller takes one at once, and thirteen more behind it.
    const started = Date.now();
    for (let i = 0; i < 14; i++) await admit(i < 6 ? 'victim' : `other${i}`);
    expect(Date.now() - started).toBeLessThan(40);
    const outcomes = await Promise.all(queued);
    expect(outcomes.every((o) => o instanceof DocumentReadBusyError)).toBe(true);
  });

  it('caps the reads one caller may have waiting, refusing the next at once and no one else', async () => {
    process.env.DOCUMENT_READ_QUEUE_MS = '60';
    for (let i = 0; i < DOCUMENT_READ_PER_KEY; i++) await admit('greedy');
    const waiting = Array.from({ length: DOCUMENT_READ_MAX_WAITING_PER_KEY }, () =>
      admitDocumentRead('greedy', orgOf('greedy')).catch((err: unknown) => err),
    );
    const started = Date.now();
    await expect(admitDocumentRead('greedy', orgOf('greedy'))).rejects.toBeInstanceOf(DocumentReadBusyError);
    expect(Date.now() - started).toBeLessThan(30);
    expect(documentReadsInFlight().waiting).toBe(DOCUMENT_READ_MAX_WAITING_PER_KEY);
    await admit('modest');
    // A waiting read that gave up leaves room for another of the same caller.
    await Promise.all(waiting);
    expect(documentReadsInFlight().waiting).toBe(0);
    const again = admitDocumentRead('greedy', orgOf('greedy')).catch((err: unknown) => err);
    expect(documentReadsInFlight().waiting).toBe(1);
    await again;
  });

  it('says when a refusal was caused by the caller\'s own reads, and when by the server', async () => {
    process.env.DOCUMENT_READ_QUEUE_MS = '30';
    const ownLoad = (p: Promise<unknown>) => p.then(() => 'admitted', (err: unknown) => (err as DocumentReadBusyError).ownLoad);
    // Its whole share in flight: the next waits on its own reads and runs out of time.
    for (let i = 0; i < DOCUMENT_READ_PER_KEY; i++) await admit('user:self');
    const waiting = Array.from({ length: DOCUMENT_READ_MAX_WAITING_PER_KEY }, () => ownLoad(admitDocumentRead('user:self', orgOf('user:self'))));
    // Its wait list full too: refused at once, its own doing.
    await expect(ownLoad(admitDocumentRead('user:self', orgOf('user:self')))).resolves.toBe(true);
    expect(await Promise.all(waiting)).toEqual(Array(DOCUMENT_READ_MAX_WAITING_PER_KEY).fill(true));
    await drain();

    // Every slot taken by others: a caller with nothing in flight is refused, and not by itself.
    process.env.DOCUMENT_READ_CONCURRENCY = '2';
    await admit('user:a');
    await admit('user:b');
    await expect(ownLoad(admitDocumentRead('user:self', orgOf('user:self')))).resolves.toBe(false);
  });

  it('remembers the slot time a caller used after its reads end, halving with age', async () => {
    const slot = await admit('user:u1');
    await tick(40);
    // In flight, it counts up to now.
    expect(documentReadUse('user:u1')).toBeGreaterThanOrEqual(35);
    slot.release();
    held.length = 0;
    const used = documentReadUse('user:u1');
    expect(used).toBeGreaterThanOrEqual(35);
    expect(documentReadUse('user:nobody')).toBe(0);
    vi.useFakeTimers({ toFake: ['performance'] });
    vi.advanceTimersByTime(DOCUMENT_READ_USE_HALF_LIFE_MS);
    expect(documentReadUse('user:u1')).toBeGreaterThan(used * 0.45);
    expect(documentReadUse('user:u1')).toBeLessThan(used * 0.55);
    vi.advanceTimersByTime(20 * DOCUMENT_READ_USE_HALF_LIFE_MS);
    expect(documentReadUse('user:u1')).toBeLessThan(0.001);
  });

  it('a caller that finishes a read and asks again is not new: it waits behind one that has used less', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    // `back` holds the only slot for a while, ends, and comes straight back; `fresh` has had nothing.
    const first = await admit('share:back');
    await tick(30);
    const blocker = admit('share:blocker');
    first.release();
    await blocker;
    const order: string[] = [];
    const again = admit('share:back').then(() => order.push('back'));
    const fresh = admit('sign:fresh').then(() => order.push('fresh'));
    await tick();
    held[held.length - 1]!.release();
    await fresh;
    expect(order).toEqual(['fresh']);
    await drain();
    await again;
  });

  it('serves a signer asking for 25 documents ahead of forty callers that each keep one read cycling', async () => {
    // Forty callers with one request open each: read, finish, ask again at once (15 a minute each
    // in real time, under any limit). Between them they hold every slot all the time. The gate that
    // ranked by reads held, and forgot a caller the moment it held none, gave the signer 1 of 25.
    process.env.DOCUMENT_READ_QUEUE_MS = '1500';
    const cycling = new Map<string, DocumentReadSlot>();
    let stop = false;
    const ask = (key: string) =>
      admitDocumentRead(key, orgOf(key)).then(
        (slot) => {
          if (stop) slot.release();
          else cycling.set(key, slot);
        },
        () => undefined,
      );
    for (let i = 0; i < 31; i++) await ask(`share:a${i}`);
    const late = Array.from({ length: 9 }, (_, i) => ask(`share:a${31 + i}`));
    let granted = 0;
    let refused = 0;
    const page = Array.from({ length: 25 }, () =>
      admitDocumentRead('sign:signer', orgOf('sign:signer')).then(
        (slot) => {
          granted++;
          setTimeout(() => slot.release(), 5);
        },
        () => void refused++,
      ),
    );
    const started = performance.now();
    while (performance.now() - started < 1600 && granted + refused < 25) {
      // The caller that has held its slot longest ends its read and asks again at once.
      const [key, slot] = cycling.entries().next().value!;
      cycling.delete(key);
      slot.release();
      void ask(key);
      await tick(10);
    }
    await Promise.all(page);
    expect({ granted, refused }).toEqual({ granted: 25, refused: 0 });
    stop = true;
    for (const slot of cycling.values()) slot.release();
    await Promise.all(late);
    for (let i = 0; i < 200 && documentReadsInFlight().active + documentReadsInFlight().waiting > 0; i++) {
      for (const slot of cycling.values()) slot.release();
      await tick(10);
    }
  }, 15_000);

  it('an aborted request leaves the wait list at once, and gives a slot it holds back at once', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    const gone = new AbortController();
    const holder = await admitDocumentRead('a', 'org:a', gone.signal);
    const waiting = new AbortController();
    const second = admitDocumentRead('b', 'org:b', waiting.signal).catch((err: unknown) => err);
    const third = admit('c');
    await tick();
    expect(documentReadsInFlight()).toEqual({ active: 1, waiting: 2 });
    // Aborted while it waits: out of the list, rejected, and not in anyone's way.
    waiting.abort();
    expect(await second).toBeInstanceOf(DocumentReadAbortedError);
    expect(documentReadsInFlight()).toEqual({ active: 1, waiting: 1 });
    // Aborted while it holds a slot: the slot goes to the next read.
    const ended = vi.fn();
    holder.onRelease(ended);
    gone.abort();
    expect(holder.released).toBe(true);
    expect(ended).toHaveBeenCalledTimes(1);
    await third;
    // Aborted before it asked: refused without a place in the list.
    await expect(admitDocumentRead('d', 'org:d', gone.signal)).rejects.toBeInstanceOf(DocumentReadAbortedError);
  });

  it('gives a freed slot to the caller holding the fewest, not to the longest queue', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '4';
    // Three is as many as one organisation holds of four; the fourth is another's.
    await Promise.all(Array.from({ length: 3 }, () => admit('heavy')));
    const other = await admit('other');
    const order: string[] = [];
    const more = Array.from({ length: 20 }, () => admit('heavy').then(() => order.push('heavy')));
    const light = admit('light').then(() => order.push('light'));
    await tick();
    other.release();
    await light;
    expect(order).toEqual(['light']);
    await drain();
    await Promise.all(more);
  });

  it('many callers, each within its own limits, cannot push another behind all their queued reads', async () => {
    // Forty callers ask for 38 documents each at once: 1,520 requests for 32 slots.
    const attackers: Array<Promise<DocumentReadSlot | unknown>> = [];
    const refused: unknown[] = [];
    for (let k = 0; k < 40; k++) {
      for (let i = 0; i < 38; i++) {
        attackers.push(admit(`attacker${k}`).catch((err: unknown) => void refused.push(err)));
      }
    }
    await tick();
    const state = documentReadsInFlight();
    expect(state.active).toBe(32);
    // Five callers hold their share and a sixth two slots; no caller has more than its cap waiting.
    expect(state.waiting).toBeLessThanOrEqual(40 * DOCUMENT_READ_MAX_WAITING_PER_KEY);
    expect(refused.length).toBeGreaterThan(0);

    let admitted = false;
    const victim = admit('victim').then(() => (admitted = true));
    await tick();
    expect(admitted).toBe(false);
    // Slots come free one at a time. Ahead of the victim are the 34 callers that hold nothing and
    // asked first, one read each: not the thousand reads queued behind those.
    let releases = 0;
    while (!admitted && releases < 200) {
      held.shift()!.release();
      releases++;
      await tick();
    }
    expect(releases).toBeLessThanOrEqual(35);
    await victim;
    // Everything else drains as slots free.
    await drain();
    await Promise.all(attackers);
  });

  it('a slot is given back after DOCUMENT_READ_MAX_MS however its holder behaves, and tells the holder', async () => {
    vi.useFakeTimers();
    const slot = await admit('a');
    const ended = vi.fn();
    slot.onRelease(ended);
    vi.advanceTimersByTime(DOCUMENT_READ_MAX_MS - 1);
    expect(slot.released).toBe(false);
    vi.advanceTimersByTime(1);
    expect(slot.released).toBe(true);
    expect(ended).toHaveBeenCalledTimes(1);
    // Releasing again changes nothing.
    slot.release();
    expect(documentReadsInFlight().active).toBe(0);
  });
});

describe.each([
  [
    'withDocumentVerify',
    async (i: number, work: () => Promise<number>) => {
      const slot = await admit(`sign:v${i}`, 'org:one');
      try {
        return await withDocumentVerify(slot, work);
      } finally {
        slot.release();
      }
    },
    DOCUMENT_VERIFY_CONCURRENCY,
  ],
  [
    'withDocumentMake',
    (i: number, work: () => Promise<number>) => withDocumentMake({ key: `sign:m${i}`, org: 'org:one' }, null, work),
    DOCUMENT_MAKE_CONCURRENCY,
  ],
] as const)('%s', (_name, run, limit) => {
  it('runs at most its limit at once and every call in the end, a failed one included', async () => {
    let running = 0;
    let most = 0;
    const results = await Promise.allSettled(
      Array.from({ length: limit * 4 }, (_, i) =>
        run(i, async () => {
          most = Math.max(most, ++running);
          await tick(2);
          running--;
          if (i === 1) throw new Error('one fails');
          return i;
        }),
      ),
    );
    expect(most).toBe(limit);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(limit * 4 - 1);
  });
});

describe('SECURITY: one organisation with many callers', () => {
  /** A read as serve.ts makes one of a canonical copy: a slot, the hash before the first byte, the slot back. */
  const read = async (key: string, org: string, hashMs: number) => {
    const slot = await admitDocumentRead(key, org);
    try {
      await withDocumentVerify(slot, () => tick(hashMs));
    } finally {
      slot.release();
    }
  };

  it("keeps the gate full with 500 recipient links, and another organisation's signer still gets all 25 documents", async () => {
    // The finding's model: each link keeps one read of a large copy open, asking again the moment it
    // ends. Per-caller shares and use made each link a light caller, and the signer's 25 reads, each
    // charged for its wait behind the links' hashing, lost every freed slot to them.
    process.env.DOCUMENT_READ_QUEUE_MS = '2500';
    let stop = false;
    const cycle = async (key: string) => {
      while (!stop) {
        try {
          await read(key, 'org:attacker', 20);
        } catch {
          await tick(5);
        }
      }
    };
    const links = Array.from({ length: 500 }, (_, i) => cycle(`sign:a${i}`));
    await tick(300);
    expect(documentReadsInFlight().active).toBeGreaterThanOrEqual(documentReadOrgCeiling(DEFAULT_DOCUMENT_READ_CONCURRENCY) - 2);
    let granted = 0;
    let refused = 0;
    await Promise.all(
      Array.from({ length: 25 }, () =>
        read('sign:signer', 'org:victim', 20).then(
          () => void granted++,
          () => void refused++,
        ),
      ),
    );
    stop = true;
    await Promise.all(links);
    expect({ granted, refused }).toEqual({ granted: 25, refused: 0 });
  }, 30_000);

  it('a read of another organisation waits in the hashing line for one hash, not behind every read the first has admitted', async () => {
    const theirs = await Promise.all(Array.from({ length: 26 }, (_, i) => admit(`sign:a${i}`, 'org:attacker')));
    const hashes = theirs.map((slot) => withDocumentVerify(slot, () => tick(30)).finally(() => slot.release()));
    await tick(5);
    const mine = await admit('sign:victim', 'org:victim');
    const asked = performance.now();
    let waited = Infinity;
    await withDocumentVerify(mine, async () => {
      waited = performance.now() - asked;
    });
    // One 30 ms hash of theirs at most; behind all of them it was thirteen.
    expect(waited).toBeLessThan(90);
    await Promise.all(hashes);
  });

  it("does not count the time a read waits behind other callers' hashing as its caller's slot time", async () => {
    const theirs = await Promise.all([0, 1].map((i) => admit(`sign:h${i}`, 'org:other')));
    const hashes = theirs.map((slot) => withDocumentVerify(slot, () => tick(150)));
    const mine = await admit('sign:me', 'org:mine');
    const verified = withDocumentVerify(mine, async () => undefined);
    await tick(100);
    expect(documentReadUse('sign:me')).toBeLessThan(20);
    await Promise.all(hashes);
    await verified;
  });

  it('a read whose slot is given back while it waits to hash leaves the line at once', async () => {
    const theirs = await Promise.all([0, 1].map((i) => admit(`sign:h${i}`, 'org:other')));
    const hashes = theirs.map((slot) => withDocumentVerify(slot, () => tick(100)));
    const mine = await admit('sign:me', 'org:mine');
    const work = vi.fn(async () => undefined);
    const verified = withDocumentVerify(mine, work).catch((err: unknown) => err);
    await tick(5);
    mine.release();
    expect(await verified).toBeInstanceOf(DocumentReadAbortedError);
    await Promise.all(hashes);
    expect(work).not.toHaveBeenCalled();
  });

  it('leaves a few slots to another organisation however long the first one holds its reads', async () => {
    process.env.DOCUMENT_READ_QUEUE_MS = '30';
    const theirs = Array.from({ length: 40 }, (_, i) => admit(`sign:a${i}`, 'org:attacker').catch(() => undefined));
    await tick();
    expect(documentReadsInFlight().active).toBe(documentReadOrgCeiling(DEFAULT_DOCUMENT_READ_CONCURRENCY));
    // Nothing of theirs ends, and another organisation's reader is admitted at once.
    await admit('sign:victim', 'org:victim');
    await Promise.all(theirs);
  });

  it("holds all of one organisation's callers to its share while another organisation waits", async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '8';
    process.env.DOCUMENT_READ_QUEUE_MS = '500';
    // Alone, it has its ceiling: 6 of 8.
    const theirs = await Promise.all(Array.from({ length: 6 }, (_, i) => admit(`sign:a${i}`, 'org:attacker')));
    const more = Array.from({ length: 10 }, (_, i) => admit(`sign:b${i}`, 'org:attacker').catch((err: unknown) => err));
    const mine = Array.from({ length: 4 }, () => admit('user:victim', 'org:victim'));
    await Promise.all(mine.slice(0, 2));
    // Its slots come free one by one: each goes to the victim, until the attacker is down to its share (4).
    for (let i = 0; i < 2; i++) {
      theirs[i]!.release();
      await tick();
    }
    await Promise.all(mine);
    expect(documentReadsInFlight().active).toBe(8);
    await drain();
    await Promise.all(more);
  });

  it("caps the reads one organisation's callers have waiting together, however many callers it makes", async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    process.env.DOCUMENT_READ_QUEUE_MS = '200';
    await admit('holder');
    const theirs = Array.from({ length: DOCUMENT_READ_MAX_WAITING_PER_ORG }, (_, i) =>
      admitDocumentRead(`sign:a${i}`, 'org:attacker').catch((err: unknown) => err),
    );
    const started = Date.now();
    await expect(admitDocumentRead('sign:one-more', 'org:attacker')).rejects.toBeInstanceOf(DocumentReadBusyError);
    expect(Date.now() - started).toBeLessThan(40);
    // Another organisation still has its place in the list.
    const mine = admitDocumentRead('sign:victim', 'org:victim').catch((err: unknown) => err);
    expect(documentReadsInFlight().waiting).toBe(DOCUMENT_READ_MAX_WAITING_PER_ORG + 1);
    await Promise.all([...theirs, mine]);
  });

  it('eight organisations filling the wait list together do not shut out a ninth: its read takes the place of their newest', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '128';
    process.env.DOCUMENT_READ_QUEUE_MS = '5000';
    const orgs = DOCUMENT_READ_MAX_WAITING / DOCUMENT_READ_MAX_WAITING_PER_ORG;
    const keysPerOrg = DOCUMENT_READ_MAX_WAITING_PER_ORG / DOCUMENT_READ_MAX_WAITING_PER_KEY;
    // Each organisation's callers hold a slot each (16 of its 64-slot share) and have as many reads waiting as they may.
    for (let o = 0; o < orgs; o++) for (let k = 0; k < keysPerOrg; k++) await admit(`sign:o${o}k${k}`, `org:o${o}`);
    const theirs: Array<Promise<unknown>> = [];
    for (let o = 0; o < orgs; o++) {
      for (let k = 0; k < keysPerOrg; k++) {
        for (let i = 0; i < DOCUMENT_READ_MAX_WAITING_PER_KEY; i++) {
          theirs.push(admitDocumentRead(`sign:o${o}k${k}`, `org:o${o}`).then((slot) => slot.release(), (err: unknown) => err));
        }
      }
    }
    expect(documentReadsInFlight()).toEqual({ active: 128, waiting: DOCUMENT_READ_MAX_WAITING });
    await tick(5);
    // The list is full: another organisation's read is queued, and one of theirs is refused in its place.
    const mine = admitDocumentRead('sign:victim', 'org:victim');
    expect(documentReadsInFlight().waiting).toBe(DOCUMENT_READ_MAX_WAITING);
    expect(await Promise.race(theirs)).toBeInstanceOf(DocumentReadBusyError);
    // Its caller has used nothing: the next slot to come free is its.
    held.shift()!.release();
    const slot = await mine;
    expect(documentReadsInFlight().active).toBe(128);
    slot.release();
    await drain();
    await Promise.all(theirs);
  }, 30_000);
});
