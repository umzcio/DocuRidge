import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PDF_RESIDENT_BYTES,
  RESIDENT_BYTES_MAX_WAITING_PER_ORG,
  ResidentBytesBusyError,
  forgetResidentBytesUse,
  pdfResidentBytesLimit,
  reserveResidentBytes,
  reserveResidentGroup,
  residentBytesHeld,
  residentBytesWaiting,
  type ResidentBytesGroup,
  type ResidentBytesLease,
} from './resident-bytes';

// A budget of 1200: 200 of it (a sixth) is kept for seals, so uploads and
// previews have 1000 between them, and one organisation 600 (half).
const ORIGINAL = process.env.PDF_RESIDENT_BYTES;
beforeEach(() => {
  process.env.PDF_RESIDENT_BYTES = '1200';
  forgetResidentBytesUse();
});
afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL === undefined) delete process.env.PDF_RESIDENT_BYTES;
  else process.env.PDF_RESIDENT_BYTES = ORIGINAL;
  // Every test gives back what it took.
  expect(residentBytesHeld()).toBe(0);
  expect(residentBytesWaiting()).toBe(0);
});

const settled = async (p: Promise<unknown>) => {
  let done = false;
  void p.then(() => (done = true), () => (done = true));
  await new Promise((r) => setTimeout(r, 5));
  return done;
};
const org = (name: string) => ({ caller: name });

describe('reserveResidentBytes', () => {
  it('reads its ceiling per call, with a default below the 4 GiB container limit', () => {
    expect(pdfResidentBytesLimit()).toBe(1200);
    delete process.env.PDF_RESIDENT_BYTES;
    expect(pdfResidentBytesLimit()).toBe(DEFAULT_PDF_RESIDENT_BYTES);
    expect(DEFAULT_PDF_RESIDENT_BYTES).toBeLessThan(1024 * 1024 * 1024);
  });

  it('admits reservations while they fit and makes later ones wait for a release', async () => {
    const a = await reserveResidentBytes(600, 1000, org('a'));
    const b = await reserveResidentBytes(400, 1000, org('b'));
    expect(residentBytesHeld()).toBe(1000);
    const waiting = reserveResidentBytes(1, 1000, org('c'));
    expect(await settled(waiting)).toBe(false);
    a.release();
    const c = await waiting;
    expect(residentBytesHeld()).toBe(401);
    b.release();
    c.release();
  });

  it('a reservation that does not fit yet does not hold back a smaller one that does', async () => {
    const a = await reserveResidentBytes(900, 1000, org('a'));
    const large = reserveResidentBytes(500, 1000, org('b'));
    const small = await reserveResidentBytes(50, 1000, org('c'));
    expect(await settled(large)).toBe(false);
    a.release();
    const l = await large;
    expect(residentBytesHeld()).toBe(550);
    l.release();
    small.release();
  });

  it('refuses as busy when nothing frees up in time, and admits what waited behind it', async () => {
    const a = await reserveResidentBytes(950, 1000, org('a'));
    const refused = reserveResidentBytes(500, 20, org('b'));
    const behind = reserveResidentBytes(40, 1000, org('c'));
    await expect(refused).rejects.toBeInstanceOf(ResidentBytesBusyError);
    const b = await behind;
    expect(residentBytesHeld()).toBe(990);
    a.release();
    b.release();
  });

  it('shrinks to what is held, admitting waiters, and grows without waiting', async () => {
    const a = await reserveResidentBytes(1000, 1000, org('a'));
    const waiting = reserveResidentBytes(500, 1000, org('b'));
    a.resize(300);
    const b = await waiting;
    expect(residentBytesHeld()).toBe(800);
    // Growing past the ceiling is counted (the bytes already exist) and delays the next one.
    a.resize(1100);
    expect(a.bytes).toBe(1100);
    expect(residentBytesHeld()).toBe(1600);
    const next = reserveResidentBytes(1, 1000, org('c'));
    expect(await settled(next)).toBe(false);
    b.release();
    a.release();
    (await next).release();
  });

  it('never asks for more than its kind of work can have, so one reservation fits an idle process', async () => {
    const a = await reserveResidentBytes(5000, 10, org('a'));
    expect(a.bytes).toBe(1000);
    a.release();
    const seal = await reserveResidentBytes(5000, 10, { caller: 'a', forSeal: true });
    expect(seal.bytes).toBe(1200);
    seal.release();
  });

  it('releases once, and ignores a resize after release', async () => {
    const a = await reserveResidentBytes(300, 10, org('a'));
    a.release();
    a.release();
    a.resize(900);
    expect(residentBytesHeld()).toBe(0);
  });

  it('counts reservations that name nobody together, as one caller', async () => {
    const a = await reserveResidentBytes(400, 10);
    // Another organisation waits for more than is left, so shares are in force.
    const other = reserveResidentBytes(700, 1000, org('other'));
    const b = reserveResidentBytes(400, 1000);
    expect(await settled(b)).toBe(false);
    a.release();
    (await other).release();
    (await b).release();
  });
});

describe('SECURITY: whose reservation fits', () => {
  // The finding: a reservation is held through the wait for a worker and
  // the job, six of them are the whole default budget, and they were
  // granted first come, first served to anyone.
  it('once another organisation waits, one organisation is given no more past half the budget, however many of its requests ask, and what it gives back is the other\'s', async () => {
    // Greedy has its half (600) and something of another's is in flight (200): 200 are free.
    const mine = await Promise.all([1, 2, 3].map(() => reserveResidentBytes(200, 10, org('greedy'))));
    const third = await reserveResidentBytes(200, 10, org('third'));
    // Another organisation asks for a Save's worth, which does not fit yet.
    let other: ResidentBytesLease | undefined;
    void reserveResidentBytes(400, 5000, org('other')).then((l) => (other = l));
    // Greedy's further requests fit the 200 that are free. They are not
    // granted: it is past its share and those 200 are half of what the
    // other waits for.
    const more = Array.from({ length: 3 }, () => reserveResidentBytes(200, 150, org('greedy')).then((l) => l, () => 'busy' as const));
    await new Promise((r) => setTimeout(r, 20));
    expect(residentBytesHeld()).toBe(800);
    expect(other).toBeUndefined();
    // One holding given back, and the other organisation has its room.
    mine[0]!.release();
    await new Promise((r) => setTimeout(r, 5));
    expect(other).toBeDefined();
    expect(residentBytesHeld()).toBe(1000);
    expect(await Promise.all(more)).toEqual(['busy', 'busy', 'busy']);
    for (const lease of [mine[1]!, mine[2]!, third, other!]) lease.release();
  });

  it('an organisation alone is held to the budget, not to its share: a Save while it holds anything else, and a colleague\'s upload during a Save', async () => {
    // The default budget, in MiB as the app reserves them: 768, 640 of it for uploads, a share of 384.
    const MiB = 1024 * 1024;
    delete process.env.PDF_RESIDENT_BYTES;
    // A colleague holds a stored copy being checked, resized to its 2 MiB...
    const colleague = await reserveResidentBytes(128 * MiB, 10, org('a'));
    colleague.resize(2 * MiB);
    // ...and a Save of three documents or more reserves 384 MiB: 766 of 768 are free.
    const save = await reserveResidentGroup(384 * MiB, 10, org('a'));
    // During the Save, two more colleagues upload a document each.
    const uploads = await Promise.all([reserveResidentBytes(128 * MiB, 10, org('a')), reserveResidentBytes(120 * MiB, 10, org('a'))]);
    expect(residentBytesHeld()).toBe((2 + 384 + 128 + 120) * MiB);
    // The seals' sixth is not theirs, alone or not: a seal's copy fits beside all that.
    await expect(reserveResidentBytes(128 * MiB, 20, org('a'))).rejects.toBeInstanceOf(ResidentBytesBusyError);
    const seal = await reserveResidentBytes(128 * MiB, 10, { caller: 'b', forSeal: true });
    for (const lease of [colleague, ...uploads, seal]) lease.release();
    save.release();
  });

  it('lets an organisation that holds nothing have one reservation larger than its share, whoever waits', async () => {
    // A budget at the least the sizing note allows: a full Save, plus one copy.
    process.env.PDF_RESIDENT_BYTES = '512';
    const held = await reserveResidentBytes(400, 10, org('b'));
    const save = reserveResidentGroup(384, 1000, org('a'));
    const waiting = reserveResidentBytes(300, 1000, org('c'));
    expect(await settled(save)).toBe(false);
    held.release();
    // 384 of the 427 uploads may have, where its share is 256.
    const group = await save;
    expect(residentBytesHeld()).toBe(384);
    group.release();
    (await waiting).release();
  });

  it('keeps room for a seal\'s checks that uploads and previews never take, the seal\'s own organisation\'s included', async () => {
    // Uploads and previews of five organisations: everything they can have.
    const uploads = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((name) => reserveResidentBytes(200, 10, org(name))));
    expect(residentBytesHeld()).toBe(1000);
    await expect(reserveResidentBytes(1, 20, org('f'))).rejects.toBeInstanceOf(ResidentBytesBusyError);
    // A seal's copy fits at once, for an organisation with uploads of its own in flight too.
    const seal = await reserveResidentBytes(200, 10, { caller: 'a', forSeal: true });
    expect(residentBytesHeld()).toBe(1200);
    // One copy at a time for one organisation's seals: its second waits for the first.
    const second = reserveResidentBytes(200, 1000, { caller: 'a', forSeal: true });
    expect(await settled(second)).toBe(false);
    seal.release();
    (await second).release();
    for (const lease of uploads) lease.release();
  });

  it('gives room that comes free to the organisation that has held least lately, however early the others asked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    // Two organisations hold everything for a minute, and each asks for more.
    const held = await Promise.all([reserveResidentBytes(500, 10, org('a')), reserveResidentBytes(500, 10, org('b'))]);
    await vi.advanceTimersByTimeAsync(60_000);
    const order: string[] = [];
    const ask = (name: string) =>
      reserveResidentBytes(100, 120_000, org(name)).then((lease) => {
        order.push(name);
        return lease;
      });
    const more = [ask('a'), ask('b')];
    // A third, which has held nothing, asks last.
    const fresh = ask('victim');
    await vi.advanceTimersByTimeAsync(1000);
    expect(order).toEqual([]);
    held[0]!.resize(400);
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['victim']);
    for (const lease of held) lease.release();
    for (const lease of await Promise.all([...more, fresh])) lease.release();
  });

  it('accounts that keep a preview\'s reservation in line for a worker do not keep another organisation\'s upload out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    // Six accounts; each reserves a copy (200) and then holds it for 30 s
    // (its wait for a worker, or its job), without pause.
    let stopped = false;
    for (let i = 0; i < 6; i++) {
      void (async () => {
        while (!stopped) {
          const lease = await reserveResidentBytes(200, 30_000, org(`attacker-${i}`)).catch(() => null);
          if (!lease) continue;
          await new Promise((r) => setTimeout(r, 30_000));
          lease.release();
        }
      })();
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 7000);
    expect(residentBytesHeld()).toBe(1000);
    // A victim asks at twenty different moments: admitted every time,
    // within its wait, as soon as any one of them lets go.
    for (let i = 0; i < 20; i++) {
      let lease: ResidentBytesLease | 'busy' | undefined;
      void reserveResidentBytes(200, 30_000, org(`victim-${i}`)).then((l) => (lease = l), () => (lease = 'busy'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lease).not.toBe('busy');
      expect(lease).toBeDefined();
      await vi.advanceTimersByTimeAsync(2000 + i * 613);
      (lease as ResidentBytesLease).release();
    }
    stopped = true;
    await vi.advanceTimersByTimeAsync(120_000);
  });

  // The finding: previews of one copy each, kept in flight by accounts of
  // two or three organisations, each within its share. Each copy given back
  // left room for one copy, which went to the next preview, never two or
  // three copies together: a Save of two or three documents waited out its
  // 30 s and was refused, on every retry.
  it('SECURITY: previews kept cycling by other organisations do not keep out a Save of two or three documents', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let stopped = false;
    let previews = 0;
    for (let i = 0; i < 6; i++) {
      void (async () => {
        await new Promise((r) => setTimeout(r, i * 4000));
        while (!stopped) {
          const lease = await reserveResidentBytes(200, 30_000, org(`attacker-${i % 3}`)).catch(() => null);
          if (!lease) continue;
          previews++;
          await new Promise((r) => setTimeout(r, 25_000));
          lease.release();
        }
      })();
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 3000);
    expect(residentBytesHeld()).toBe(1000);
    for (const [round, bytes] of [400, 600, 400, 600].entries()) {
      let save: ResidentBytesGroup | 'busy' | undefined;
      void reserveResidentGroup(bytes, 30_000, org('victim')).then((g) => (save = g), () => (save = 'busy'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(save, `a Save of ${bytes / 200} documents, round ${round}`).not.toBe('busy');
      expect(save).toBeDefined();
      // The Save prepares its documents for a while, then gives everything back.
      await vi.advanceTimersByTimeAsync(5000);
      (save as ResidentBytesGroup).release();
      await vi.advanceTimersByTimeAsync(7000 + round * 1300);
    }
    // And the previews were served throughout.
    const before = previews;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(previews).toBeGreaterThan(before);
    stopped = true;
    await vi.advanceTimersByTimeAsync(120_000);
  });

  it('refuses at once the reservation of an organisation with a full line of its own, and nobody else\'s', async () => {
    const held = await reserveResidentBytes(1000, 10, org('a'));
    const line = Array.from({ length: RESIDENT_BYTES_MAX_WAITING_PER_ORG }, () =>
      reserveResidentBytes(100, 50, org('a')).then((l) => l.release(), () => 'busy'),
    );
    const started = Date.now();
    await expect(reserveResidentBytes(100, 5000, org('a'))).rejects.toBeInstanceOf(ResidentBytesBusyError);
    expect(Date.now() - started).toBeLessThan(40);
    // Another organisation is not refused for that line: it waits, and has the room that comes free.
    const other = reserveResidentBytes(100, 5000, org('b'));
    expect(await settled(other)).toBe(false);
    held.resize(900);
    (await other).release();
    await Promise.all(line);
    held.release();
  });
});

describe('reserveResidentGroup', () => {
  it('lets its leases draw on its reservation without waiting, and counts what they hold beyond it', async () => {
    const group = await reserveResidentGroup(600, 10, org('a'));
    expect(residentBytesHeld()).toBe(600);
    const a = group.lease(300);
    const b = group.lease(300);
    expect(residentBytesHeld()).toBe(600);
    // Past the reservation, and past the ceiling: counted, never waited for.
    expect(group.held).toBe(600);
    const c = group.lease(700);
    expect(residentBytesHeld()).toBe(1300);
    c.release();
    a.resize(100);
    expect(residentBytesHeld()).toBe(600);
    // Nothing more will be added: only what the leases hold counts.
    group.reserve(0);
    expect(residentBytesHeld()).toBe(400);
    b.release();
    expect(residentBytesHeld()).toBe(100);
    group.release();
    group.release();
    a.release();
  });

  it('never leaves requests that hold copies waiting on each other (the hold-and-wait the per-copy reservations allowed)', async () => {
    // Three requests of three organisations, each to hold up to three
    // 120-byte copies of at most 128 bytes: each reserves 3 x 128 up front.
    // The default proportions: 768 in all, 640 of it for uploads.
    process.env.PDF_RESIDENT_BYTES = '768';
    const request = async (name: string) => {
      const group = await reserveResidentGroup(3 * 128, 1000, org(name));
      try {
        const copies = [];
        for (let i = 0; i < 3; i++) {
          const lease = group.lease(128);
          await new Promise((r) => setTimeout(r, 5));
          lease.resize(120);
          copies.push(lease);
        }
        for (const copy of copies) copy.release();
        return 'done';
      } finally {
        group.release();
      }
    };
    const t = Date.now();
    expect(await Promise.all([request('a'), request('b'), request('c')])).toEqual(['done', 'done', 'done']);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('is refused as busy, holding nothing, when its reservation does not fit in time', async () => {
    const other = await reserveResidentBytes(900, 10, org('a'));
    await expect(reserveResidentGroup(200, 20, org('b'))).rejects.toBeInstanceOf(ResidentBytesBusyError);
    expect(residentBytesHeld()).toBe(900);
    other.release();
  });
});
