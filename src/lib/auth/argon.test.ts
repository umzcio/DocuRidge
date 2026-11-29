import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import argon2 from 'argon2';
import {
  ARGON2_MAX_WAITING,
  ARGON2_MAX_WAITING_PER_ENTRY,
  ARGON2_QUEUE_MS,
  Argon2BusyError,
  argon2InFlight,
  forgetArgon2Use,
  hashPassword,
  verifyDummyPassword,
  verifyPassword,
  withArgon2Turn,
  type Argon2Caller,
} from './argon';

/** Argon2 work that ends when the test says: `finish()` ends the oldest job still running. */
function controlledArgon2() {
  const running: Array<() => void> = [];
  const started: string[] = [];
  let peak = 0;
  let active = 0;
  const job = async (label: string) => {
    started.push(label);
    active++;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => running.push(resolve));
    active--;
  };
  const hash = vi.spyOn(argon2, 'hash').mockImplementation(async (plain) => {
    await job(String(plain));
    return 'hash';
  });
  const verify = vi.spyOn(argon2, 'verify').mockImplementation(async (_hash, plain) => {
    await job(String(plain));
    return true;
  });
  return {
    started,
    peak: () => peak,
    /** End the oldest running job and let whoever is next start. */
    async finish() {
      running.shift()?.();
      await settle();
    },
    async finishAll() {
      while (running.length > 0) await this.finish();
    },
    restore() {
      hash.mockRestore();
      verify.mockRestore();
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const caller = (entry: Argon2Caller['entry'], i: number): Argon2Caller => ({ entry, client: `ip:198.51.100.${i}` });

beforeEach(() => forgetArgon2Use());
afterEach(() => expect(argon2InFlight()).toEqual({ running: 0, waiting: 0 }));

describe('the ceiling on Argon2 work in flight', () => {
  it('runs at most ARGON2_CONCURRENCY hashes and verifies at once, and the rest in turn', async () => {
    const work = controlledArgon2();
    try {
      // Ten requests at once from as many addresses and several forms: two run, the rest wait, none is refused.
      const entries = ['register', 'reset', 'verify_email', 'login', 'setup'] as const;
      const all = Array.from({ length: 10 }, (_, i) =>
        i % 2 ? hashPassword(`p${i}`, caller(entries[i % 5]!, i)) : verifyPassword('hash', `p${i}`, caller(entries[i % 5]!, i)),
      );
      await settle();
      expect(argon2InFlight()).toEqual({ running: 2, waiting: 8 });
      await work.finishAll();
      const results = await Promise.all(all);
      expect(results.filter((r) => r === 'hash')).toHaveLength(5);
      expect(results.filter((r) => r === true)).toHaveLength(5);
      expect(work.peak()).toBe(2);
    } finally {
      work.restore();
    }
  });

  it('gives the place back when the work fails', async () => {
    const verify = vi.spyOn(argon2, 'verify').mockRejectedValue(new Error('malformed hash'));
    try {
      await expect(Promise.all([verifyPassword('x', 'a'), verifyPassword('x', 'b'), verifyPassword('x', 'c')])).resolves.toEqual([false, false, false]);
    } finally {
      verify.mockRestore();
    }
  });

  it('holds what waits to a hard ceiling: one form past its share of the list is refused at once, and its work never runs', async () => {
    const work = controlledArgon2();
    try {
      // A flood of reset completions from a hundred addresses.
      const flood = Array.from({ length: 100 }, (_, i) => hashPassword(`reset${i}`, caller('reset', i)).catch((e: unknown) => e));
      await settle();
      expect(argon2InFlight()).toEqual({ running: 2, waiting: ARGON2_MAX_WAITING_PER_ENTRY });
      await work.finishAll();
      const outcomes = await Promise.all(flood);
      const refused = outcomes.filter((o) => o instanceof Argon2BusyError);
      expect(refused).toHaveLength(100 - 2 - ARGON2_MAX_WAITING_PER_ENTRY);
      // Only what was admitted ever hashed.
      expect(work.started).toHaveLength(2 + ARGON2_MAX_WAITING_PER_ENTRY);
    } finally {
      work.restore();
    }
  });

  it('holds the whole list to ARGON2_MAX_WAITING, making room for a form with less waiting at the expense of the one with most', async () => {
    const work = controlledArgon2();
    try {
      const reset = Array.from({ length: 40 }, (_, i) => hashPassword(`r${i}`, caller('reset', i)).catch((e: unknown) => e));
      const register = Array.from({ length: 40 }, (_, i) => hashPassword(`g${i}`, caller('register', i)).catch((e: unknown) => e));
      await settle();
      expect(argon2InFlight().waiting).toBe(ARGON2_MAX_WAITING);
      const verifyEmail = verifyPassword('hash', 'mine', caller('verify_email', 1));
      await settle();
      expect(argon2InFlight().waiting).toBe(ARGON2_MAX_WAITING);
      await work.finishAll();
      await expect(verifyEmail).resolves.toBe(true);
      await Promise.all([...reset, ...register]);
    } finally {
      work.restore();
    }
  });

  it('refuses a request whose turn has not come within ARGON2_QUEUE_MS, and never runs its work', async () => {
    const work = controlledArgon2();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const running = [hashPassword('a', caller('register', 1)), hashPassword('b', caller('register', 2))];
      const waiting = verifyPassword('hash', 'late', caller('verify_email', 3)).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(ARGON2_QUEUE_MS - 1);
      expect(argon2InFlight()).toEqual({ running: 2, waiting: 1 });
      await vi.advanceTimersByTimeAsync(1);
      expect(await waiting).toBeInstanceOf(Argon2BusyError);
      expect(argon2InFlight()).toEqual({ running: 2, waiting: 0 });
      vi.useRealTimers();
      await work.finishAll();
      await Promise.all(running);
      expect(work.started).toEqual(['a', 'b']);
    } finally {
      vi.useRealTimers();
      work.restore();
    }
  });
});

describe('a sign-in during a flood of another form', () => {
  it('waits for one hash to finish, not for the backlog, and is never answered as a wrong password', async () => {
    const work = controlledArgon2();
    try {
      const flood = Array.from({ length: 60 }, (_, i) => hashPassword(`reset${i}`, caller('reset', i)).catch((e: unknown) => e));
      await settle();
      expect(work.started).toHaveLength(2);
      const login = verifyPassword('hash', 'the-real-password', caller('login', 200));
      await settle();
      // One flood job ends: the sign-in is next, ahead of every reset still waiting.
      await work.finish();
      expect(work.started.at(-1)).toBe('the-real-password');
      await work.finishAll();
      await expect(login).resolves.toBe(true);
      await Promise.all(flood);
    } finally {
      work.restore();
    }
  });

  it('gets its slot even when the other form holds both and has used less lately than sign-in', async () => {
    const work = controlledArgon2();
    try {
      // Sign-in has been busy; registration has not.
      const earlier = Array.from({ length: 4 }, (_, i) => verifyPassword('hash', `earlier${i}`, caller('login', i)));
      await settle();
      await work.finishAll();
      await Promise.all(earlier);
      const flood = Array.from({ length: 10 }, (_, i) => hashPassword(`reg${i}`, caller('register', 50 + i)));
      await settle();
      const login = verifyPassword('hash', 'signin', caller('login', 99));
      await settle();
      await work.finish();
      expect(work.started.at(-1)).toBe('signin');
      await work.finishAll();
      await expect(login).resolves.toBe(true);
      await Promise.all(flood);
    } finally {
      work.restore();
    }
  });
});

describe('withArgon2Turn', () => {
  it('runs nothing of its work when refused as busy, so a lockout attempt reserved inside it is never spent', async () => {
    const work = controlledArgon2();
    try {
      const flood = Array.from({ length: 2 + ARGON2_MAX_WAITING_PER_ENTRY }, (_, i) =>
        hashPassword(`s${i}`, caller('login', i)).catch((e: unknown) => e),
      );
      await settle();
      const reserved = vi.fn();
      const refused = withArgon2Turn(caller('login', 999), async (turn) => {
        reserved();
        return turn.verify('hash', 'x');
      }).catch((e: unknown) => e);
      expect(await refused).toBeInstanceOf(Argon2BusyError);
      expect(reserved).not.toHaveBeenCalled();
      await work.finishAll();
      await Promise.all(flood);
    } finally {
      work.restore();
    }
  });

  it('runs its verify inside the turn it holds, without queueing again', async () => {
    const work = controlledArgon2();
    try {
      const turn = withArgon2Turn(caller('login', 1), (t) => t.verify('hash', 'inside'));
      await settle();
      expect(argon2InFlight()).toEqual({ running: 1, waiting: 0 });
      await work.finishAll();
      await expect(turn).resolves.toBe(true);
    } finally {
      work.restore();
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
