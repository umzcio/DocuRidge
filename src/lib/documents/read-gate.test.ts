import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DOCUMENT_MAKE_CONCURRENCY,
  DOCUMENT_READ_MAX_MS,
  DOCUMENT_READ_MAX_WAITING,
  DOCUMENT_READ_MAX_WAITING_PER_KEY,
  DOCUMENT_READ_PER_KEY,
  DOCUMENT_VERIFY_CONCURRENCY,
  DocumentReadBusyError,
  admitDocumentRead,
  documentReadsInFlight,
  withDocumentMake,
  withDocumentVerify,
  type DocumentReadSlot,
} from './read-gate';

const held: DocumentReadSlot[] = [];
const admit = async (key: string) => {
  const slot = await admitDocumentRead(key);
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
});

describe('admitDocumentRead', () => {
  it('admits up to the process-wide limit, whoever asks, and refuses the next after its wait', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '3';
    process.env.DOCUMENT_READ_QUEUE_MS = '30';
    await admit('a');
    await admit('b');
    await admit('c');
    await expect(admitDocumentRead('d')).rejects.toBeInstanceOf(DocumentReadBusyError);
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
    await expect(admitDocumentRead('sign:r1')).rejects.toBeInstanceOf(DocumentReadBusyError);
  });

  it('refuses at once when the wait list is at its backstop', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    process.env.DOCUMENT_READ_QUEUE_MS = '300';
    await admit('a');
    const waiting = Array.from({ length: DOCUMENT_READ_MAX_WAITING }, (_, i) => admitDocumentRead(`w${i}`));
    const started = Date.now();
    await expect(admitDocumentRead('late')).rejects.toBeInstanceOf(DocumentReadBusyError);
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
      for (let i = 0; i < 86; i++) queued.push(admitDocumentRead(key).catch((err: unknown) => err));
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
      admitDocumentRead('greedy').catch((err: unknown) => err),
    );
    const started = Date.now();
    await expect(admitDocumentRead('greedy')).rejects.toBeInstanceOf(DocumentReadBusyError);
    expect(Date.now() - started).toBeLessThan(30);
    expect(documentReadsInFlight().waiting).toBe(DOCUMENT_READ_MAX_WAITING_PER_KEY);
    await admit('modest');
    // A waiting read that gave up leaves room for another of the same caller.
    await Promise.all(waiting);
    expect(documentReadsInFlight().waiting).toBe(0);
    const again = admitDocumentRead('greedy').catch((err: unknown) => err);
    expect(documentReadsInFlight().waiting).toBe(1);
    await again;
  });

  it('gives a freed slot to the caller holding the fewest, not to the longest queue', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '4';
    const mine = await Promise.all(Array.from({ length: 4 }, () => admit('heavy')));
    const order: string[] = [];
    const more = Array.from({ length: 20 }, () => admit('heavy').then(() => order.push('heavy')));
    const light = admit('light').then(() => order.push('light'));
    await tick();
    mine[0]!.release();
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
  ['withDocumentVerify', withDocumentVerify, DOCUMENT_VERIFY_CONCURRENCY],
  ['withDocumentMake', withDocumentMake, DOCUMENT_MAKE_CONCURRENCY],
] as const)('%s', (_name, run, limit) => {
  it('runs at most its limit at once and every call in the end, a failed one included', async () => {
    let running = 0;
    let most = 0;
    const results = await Promise.allSettled(
      Array.from({ length: limit * 4 }, (_, i) =>
        run(async () => {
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
