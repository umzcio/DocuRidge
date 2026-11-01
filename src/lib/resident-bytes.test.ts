import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PDF_RESIDENT_BYTES,
  ResidentBytesBusyError,
  pdfResidentBytesLimit,
  reserveResidentBytes,
  reserveResidentGroup,
  residentBytesHeld,
} from './resident-bytes';

const ORIGINAL = process.env.PDF_RESIDENT_BYTES;
beforeEach(() => {
  process.env.PDF_RESIDENT_BYTES = '1000';
});
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.PDF_RESIDENT_BYTES;
  else process.env.PDF_RESIDENT_BYTES = ORIGINAL;
  // Every test gives back what it took.
  expect(residentBytesHeld()).toBe(0);
});

const settled = async (p: Promise<unknown>) => {
  let done = false;
  void p.then(() => (done = true), () => (done = true));
  await new Promise((r) => setTimeout(r, 5));
  return done;
};

describe('reserveResidentBytes', () => {
  it('reads its ceiling per call, with a default below the 4 GiB container limit', () => {
    expect(pdfResidentBytesLimit()).toBe(1000);
    delete process.env.PDF_RESIDENT_BYTES;
    expect(pdfResidentBytesLimit()).toBe(DEFAULT_PDF_RESIDENT_BYTES);
    expect(DEFAULT_PDF_RESIDENT_BYTES).toBeLessThan(1024 * 1024 * 1024);
  });

  it('admits reservations while they fit and makes later ones wait for a release', async () => {
    const a = await reserveResidentBytes(600, 1000);
    const b = await reserveResidentBytes(400, 1000);
    expect(residentBytesHeld()).toBe(1000);
    const waiting = reserveResidentBytes(1, 1000);
    expect(await settled(waiting)).toBe(false);
    a.release();
    const c = await waiting;
    expect(residentBytesHeld()).toBe(401);
    b.release();
    c.release();
  });

  it('admits in order: a small reservation does not pass a large one waiting before it', async () => {
    const a = await reserveResidentBytes(900, 1000);
    const large = reserveResidentBytes(500, 1000);
    const small = reserveResidentBytes(50, 1000);
    expect(await settled(small)).toBe(false);
    a.release();
    const [l, s] = await Promise.all([large, small]);
    expect(residentBytesHeld()).toBe(550);
    l.release();
    s.release();
  });

  it('refuses as busy when nothing frees up in time, and admits what waited behind it', async () => {
    const a = await reserveResidentBytes(950, 1000);
    const refused = reserveResidentBytes(500, 20);
    const behind = reserveResidentBytes(40, 1000);
    await expect(refused).rejects.toBeInstanceOf(ResidentBytesBusyError);
    const b = await behind;
    expect(residentBytesHeld()).toBe(990);
    a.release();
    b.release();
  });

  it('shrinks to what is held, admitting waiters, and grows without waiting', async () => {
    const a = await reserveResidentBytes(1000, 1000);
    const waiting = reserveResidentBytes(500, 1000);
    a.resize(300);
    const b = await waiting;
    expect(residentBytesHeld()).toBe(800);
    // Growing past the ceiling is counted (the bytes already exist) and delays the next one.
    a.resize(700);
    expect(residentBytesHeld()).toBe(1200);
    const next = reserveResidentBytes(1, 1000);
    expect(await settled(next)).toBe(false);
    b.release();
    a.release();
    (await next).release();
  });

  it('never asks for more than the whole ceiling, so one reservation fits an idle process', async () => {
    const a = await reserveResidentBytes(5000, 10);
    expect(a.bytes).toBe(1000);
    a.release();
  });

  it('releases once, and ignores a resize after release', async () => {
    const a = await reserveResidentBytes(300, 10);
    a.release();
    a.release();
    a.resize(900);
    expect(residentBytesHeld()).toBe(0);
  });
});

describe('reserveResidentGroup', () => {
  it('lets its leases draw on its reservation without waiting, and counts what they hold beyond it', async () => {
    const group = await reserveResidentGroup(600, 10);
    expect(residentBytesHeld()).toBe(600);
    const a = group.lease(300);
    const b = group.lease(300);
    expect(residentBytesHeld()).toBe(600);
    // Past the reservation, and past the ceiling: counted, never waited for.
    expect(group.held).toBe(600);
    const c = group.lease(500);
    expect(residentBytesHeld()).toBe(1100);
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
    // Three requests, each to hold up to three 120-byte copies of at most 128
    // bytes, in a 768-byte budget: each reserves 3 x 128 up front.
    process.env.PDF_RESIDENT_BYTES = '768';
    const request = async () => {
      const group = await reserveResidentGroup(3 * 128, 1000);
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
    expect(await Promise.all([request(), request(), request()])).toEqual(['done', 'done', 'done']);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('is refused as busy, holding nothing, when its reservation does not fit in time', async () => {
    const other = await reserveResidentBytes(900, 10);
    await expect(reserveResidentGroup(200, 20)).rejects.toBeInstanceOf(ResidentBytesBusyError);
    expect(residentBytesHeld()).toBe(900);
    other.release();
  });
});
