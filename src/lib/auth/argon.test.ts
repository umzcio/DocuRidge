import { describe, expect, it, vi } from 'vitest';
import argon2 from 'argon2';
import { argon2InFlight, hashPassword, verifyDummyPassword, verifyPassword } from './argon';

describe('the ceiling on Argon2 work in flight', () => {
  it('runs at most ARGON2_CONCURRENCY hashes and verifies at once, and every one of the rest in turn', async () => {
    let running = 0;
    let peak = 0;
    const slow = async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return 'hash';
    };
    const hash = vi.spyOn(argon2, 'hash').mockImplementation(slow);
    const verify = vi.spyOn(argon2, 'verify').mockImplementation(async () => (await slow()) === 'hash');
    try {
      // Twenty requests at once, from as many addresses as you like: two run, the rest wait, none is refused.
      const work = Array.from({ length: 20 }, (_, i) => (i % 2 ? hashPassword(`p${i}`) : verifyPassword('hash', `p${i}`)));
      await new Promise((r) => setTimeout(r, 1));
      expect(argon2InFlight()).toEqual({ running: 2, waiting: 18 });
      const results = await Promise.all(work);
      expect(results.filter((r) => r === 'hash')).toHaveLength(10);
      expect(results.filter((r) => r === true)).toHaveLength(10);
      expect(peak).toBe(2);
      expect(argon2InFlight()).toEqual({ running: 0, waiting: 0 });
    } finally {
      hash.mockRestore();
      verify.mockRestore();
    }
  });

  it('gives the place back when the work fails', async () => {
    const verify = vi.spyOn(argon2, 'verify').mockRejectedValue(new Error('malformed hash'));
    try {
      await expect(Promise.all([verifyPassword('x', 'a'), verifyPassword('x', 'b'), verifyPassword('x', 'c')])).resolves.toEqual([false, false, false]);
      expect(argon2InFlight()).toEqual({ running: 0, waiting: 0 });
    } finally {
      verify.mockRestore();
    }
  });
});

describe('verifyDummyPassword', () => {
  it('never accepts a password, including an empty one', async () => {
    await expect(verifyDummyPassword('anything at all')).resolves.toBe(false);
    await expect(verifyDummyPassword('')).resolves.toBe(false);
  });

  it('runs a real Argon2 verify against a hash with the same cost as a stored one', async () => {
    const verify = vi.spyOn(argon2, 'verify');
    await verifyDummyPassword('guess');

    expect(verify).toHaveBeenCalledOnce();
    const [dummyHash] = verify.mock.calls[0]!;
    const stored = await hashPassword('a real password');
    const params = (h: string) => h.split('$')[3];
    expect(params(dummyHash)).toBe(params(stored));
    verify.mockRestore();
  });
});
