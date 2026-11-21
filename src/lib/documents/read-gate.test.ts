import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DOCUMENT_MAKE_CONCURRENCY,
  DOCUMENT_READ_MAX_MS,
  DOCUMENT_READ_MAX_WAITING,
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

  it('refuses at once when too many reads are waiting already', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    process.env.DOCUMENT_READ_QUEUE_MS = '60';
    await admit('a');
    const waiting = Array.from({ length: DOCUMENT_READ_MAX_WAITING }, (_, i) => admitDocumentRead(`w${i}`));
    const started = Date.now();
    await expect(admitDocumentRead('late')).rejects.toBeInstanceOf(DocumentReadBusyError);
    expect(Date.now() - started).toBeLessThan(40);
    const outcomes = await Promise.allSettled(waiting);
    expect(outcomes.every((o) => o.status === 'rejected')).toBe(true);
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
