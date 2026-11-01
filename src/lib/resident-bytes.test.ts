import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PDF_RESIDENT_BYTES,
  ResidentBytesBusyError,
  pdfResidentBytesLimit,
  reserveResidentBytes,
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
