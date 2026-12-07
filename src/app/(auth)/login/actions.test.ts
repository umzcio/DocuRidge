import { beforeEach, describe, expect, it, vi } from 'vitest';

const MAX_ATTEMPTS = 5;

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  userUpdate: vi.fn(),
  verifyPassword: vi.fn(),
  verifyDummyPassword: vi.fn(),
  reserveLoginAttempt: vi.fn(),
  giveBackLoginAttempt: vi.fn(),
  clearFailedAttempts: vi.fn(),
  createSession: vi.fn(),
  checkRateLimit: vi.fn(),
  rateLimitHasRoom: vi.fn(),
  recordUserSecurityEvent: vi.fn(),
  trustedBrowserId: vi.fn(),
  trustBrowser: vi.fn(),
  ip: { current: '203.0.113.1' },
  /** The Argon2 turn is refused as busy (argon.ts). */
  busy: { current: false },
  turns: [] as unknown[],
  Argon2BusyError: class Argon2BusyError extends Error {},
  LoginAttemptBusyError: class LoginAttemptBusyError extends Error {},
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));
vi.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique: mocks.findUnique, update: mocks.userUpdate } },
}));
vi.mock('@/lib/auth/argon', () => ({
  ARGON2_BUSY_MESSAGE: 'DocuRidge is busy. Try again in a moment.',
  Argon2BusyError: mocks.Argon2BusyError,
  // Each verify takes its own turn, refused as busy when `busy` is set.
  verifyPassword: async (hash: string, plain: string, caller: unknown) => {
    mocks.turns.push(caller);
    if (mocks.busy.current) throw new mocks.Argon2BusyError('busy');
    return mocks.verifyPassword(hash, plain);
  },
  verifyDummyPassword: async (plain: string, caller: unknown) => {
    mocks.turns.push(caller);
    if (mocks.busy.current) throw new mocks.Argon2BusyError('busy');
    return mocks.verifyDummyPassword(plain);
  },
}));
vi.mock('@/lib/auth/lockout', () => ({
  reserveLoginAttempt: mocks.reserveLoginAttempt,
  giveBackLoginAttempt: mocks.giveBackLoginAttempt,
  clearFailedAttempts: mocks.clearFailedAttempts,
  LoginAttemptBusyError: mocks.LoginAttemptBusyError,
}));
vi.mock('@/lib/auth/trusted-browser', () => ({
  trustedBrowserId: mocks.trustedBrowserId,
  trustBrowser: mocks.trustBrowser,
}));
vi.mock('@/lib/auth/session', () => ({
  createSession: mocks.createSession,
  captureClientContext: () => ({ ipAddress: mocks.ip.current, userAgent: 'vitest' }),
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit, rateLimitHasRoom: mocks.rateLimitHasRoom }));
vi.mock('@/lib/audit/user-security', () => ({ recordUserSecurityEvent: mocks.recordUserSecurityEvent }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ PASSWORD_MIN_LENGTH: 12 }) }));

import { loginAction } from './actions';

const CORRECT = 'correct horse battery staple';

const victim = {
  id: 'user-1',
  email: 'victim@example.com',
  passwordHash: 'hash',
  emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
  deletedAt: null,
  memberships: [{ orgId: 'org-1' }],
};

function form(email: string, password: string): FormData {
  const data = new FormData();
  data.set('email', email);
  data.set('password', password);
  return data;
}

/** An allowed reservation as reserveLoginAttempt returns it: counted for its source and, for a client, on the account. */
function slot(attempts: number, lockedUntil: Date | null = null, sourceLockedUntil: Date | null = null) {
  return {
    allowed: true as const,
    source: { key: 'source-1', bucket: new Date(0), attempts, lockedUntil: sourceLockedUntil },
    account: { allowed: true as const, attempts, lockedUntil, series: 'series-1' },
  };
}

/** Stand-in for the conditional UPDATE: each call atomically takes one slot. */
function atomicReservations() {
  let attempts = 0;
  let locked = false;
  return async () => {
    if (locked) return { allowed: false as const };
    attempts += 1;
    if (attempts >= MAX_ATTEMPTS) locked = true;
    return slot(attempts, locked ? new Date() : null);
  };
}

/** Stand-in for the per-minute bucket table, counting per key; `hasRoom` reads it without counting. */
function perKeyBuckets(limits: Record<string, number>) {
  const counts = new Map<string, number>();
  const check = async (key: string, action: string) => {
    const bucketKey = `${action}:${key}`;
    const count = (counts.get(bucketKey) ?? 0) + 1;
    counts.set(bucketKey, count);
    const limit = limits[action] ?? Infinity;
    return { allowed: count <= limit, count, limit, retryAfterSeconds: 60 };
  };
  const hasRoom = async (key: string, action: string) => (counts.get(`${action}:${key}`) ?? 0) < (limits[action] ?? Infinity);
  mocks.rateLimitHasRoom.mockImplementation(hasRoom);
  return check;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ip.current = '203.0.113.1';
  mocks.busy.current = false;
  mocks.turns.length = 0;
  mocks.findUnique.mockResolvedValue(victim);
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 10, retryAfterSeconds: 60 });
  mocks.verifyPassword.mockImplementation(async (_hash: string, plain: string) => {
    await new Promise((r) => setTimeout(r, 5));
    return plain === CORRECT;
  });
  mocks.verifyDummyPassword.mockResolvedValue(false);
  mocks.reserveLoginAttempt.mockImplementation(atomicReservations());
  mocks.createSession.mockResolvedValue('session-1');
  mocks.trustedBrowserId.mockResolvedValue(null);
});

describe('loginAction lockout reservation', () => {
  it('reserves an attempt before comparing the password', async () => {
    const order: string[] = [];
    mocks.reserveLoginAttempt.mockImplementation(async () => {
      order.push('reserve');
      return slot(1);
    });
    mocks.verifyPassword.mockImplementation(async () => {
      order.push('verify');
      return false;
    });

    await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));
    expect(order).toEqual(['reserve', 'verify']);
  });

  it('refuses a correct password without comparing it or creating a session when no slot is left', async () => {
    mocks.reserveLoginAttempt.mockResolvedValue({ allowed: false });

    const result = await loginAction({ ok: false }, form(victim.email, CORRECT));
    expect(result.ok).toBe(false);
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.clearFailedAttempts).not.toHaveBeenCalled();
  });

  it('lets at most LOCKOUT_MAX_ATTEMPTS of 50 concurrent guesses from distinct addresses reach verifyPassword', async () => {
    const burst = Array.from({ length: 50 }, (_, i) => {
      mocks.ip.current = `198.51.100.${i + 1}`;
      return loginAction({ ok: false }, form(victim.email, `wrong-guess-${i}-xyz`));
    });
    const results = await Promise.all(burst);

    expect(mocks.verifyPassword).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(results.every((r) => r.ok === false)).toBe(true);
  });

  it('does not create a session for a correct password sent in the same burst after the cap', async () => {
    const wrong = Array.from({ length: MAX_ATTEMPTS }, (_, i) =>
      loginAction({ ok: false }, form(victim.email, `wrong-guess-${i}-xyz`)),
    );
    const late = loginAction({ ok: false }, form(victim.email, CORRECT));
    const results = await Promise.all([...wrong, late]);

    expect(results.at(-1)?.ok).toBe(false);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.verifyPassword).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it('records a lockout event when a failed attempt took the last slot', async () => {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await loginAction({ ok: false }, form(victim.email, `wrong-guess-${i}-xyz`));
    }
    const types = mocks.recordUserSecurityEvent.mock.calls.map(([e]) => (e as { type: string }).type);
    expect(types.filter((t) => t === 'lockout_triggered')).toHaveLength(1);
  });

  it('signs in and clears the counter when the password is correct and a slot is free', async () => {
    await expect(loginAction({ ok: false }, form(victim.email, CORRECT))).rejects.toThrow(
      'REDIRECT:/dashboard',
    );
    expect(mocks.clearFailedAttempts).toHaveBeenCalledWith(victim.id, { kind: 'client', key: 'ip:203.0.113.1' });
    expect(mocks.createSession).toHaveBeenCalledOnce();
  });

  it('clears the counter for a correct password on an unverified account but creates no session', async () => {
    mocks.findUnique.mockResolvedValue({ ...victim, emailVerifiedAt: null });

    const result = await loginAction({ ok: false }, form(victim.email, CORRECT));
    expect(result.error).toMatch(/verify your email/i);
    expect(mocks.clearFailedAttempts).toHaveBeenCalledWith(victim.id, { kind: 'client', key: 'ip:203.0.113.1' });
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});

describe('loginAction per-account rate limit', () => {
  it('limits on the normalized email, independent of the source address', async () => {
    mocks.checkRateLimit.mockImplementation(perKeyBuckets({ login: 10, login_account: 3 }));
    mocks.reserveLoginAttempt.mockResolvedValue(slot(1));

    for (let i = 0; i < 6; i++) {
      mocks.ip.current = `198.51.100.${i + 1}`;
      await loginAction({ ok: false }, form('  Victim@Example.COM ', `wrong-guess-${i}-xyz`));
    }

    expect(mocks.checkRateLimit).toHaveBeenCalledWith('email:victim@example.com', 'login_account');
    expect(mocks.verifyPassword).toHaveBeenCalledTimes(3);
  });

  it('counts no more than half of an account\'s allowance for one client, so another client in the same minute is still checked', async () => {
    mocks.checkRateLimit.mockImplementation(perKeyBuckets({ login: 10, login_account: 10, login_account_client: 5 }));
    mocks.reserveLoginAttempt.mockResolvedValue(slot(1));
    for (let i = 0; i < 10; i++) await loginAction({ ok: false }, form(victim.email, `wrong-guess-${i}-xyz`));
    // All ten of its own limit get through (the lockout decides what they get), but only five spent the account's.
    expect(mocks.verifyPassword).toHaveBeenCalledTimes(10);
    expect(mocks.checkRateLimit.mock.calls.filter(([, a]) => a === 'login_account')).toHaveLength(5);
    expect(mocks.rateLimitHasRoom).toHaveBeenCalledTimes(5);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('email:victim@example.com|ip:203.0.113.1', 'login_account_client');

    mocks.ip.current = '198.51.100.7';
    await expect(loginAction({ ok: false }, form(victim.email, CORRECT))).rejects.toThrow('REDIRECT:/dashboard');
    expect(mocks.verifyPassword).toHaveBeenCalledTimes(11);
  });

  it('refuses a client past its half once the account\'s allowance is spent, without counting it', async () => {
    mocks.checkRateLimit.mockImplementation(perKeyBuckets({ login: 100, login_account: 10, login_account_client: 5 }));
    mocks.reserveLoginAttempt.mockResolvedValue(slot(1));
    for (const ip of ['198.51.100.1', '198.51.100.2']) {
      mocks.ip.current = ip;
      for (let i = 0; i < 5; i++) await loginAction({ ok: false }, form(victim.email, `wrong-guess-${i}-xyz`));
    }
    mocks.verifyPassword.mockClear();
    const results = [];
    for (const ip of ['198.51.100.1', '198.51.100.3']) {
      mocks.ip.current = ip;
      results.push(await loginAction({ ok: false }, form(victim.email, CORRECT)));
    }
    expect(results).toEqual([
      { ok: false, error: 'Too many attempts. Try again in a minute.' },
      { ok: false, error: 'Too many attempts. Try again in a minute.' },
    ]);
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
  });

  it('refuses without reserving or comparing once the account bucket is spent', async () => {
    mocks.checkRateLimit.mockImplementation(async (_key: string, action: string) =>
      action === 'login_account'
        ? { allowed: false, count: 11, limit: 10, retryAfterSeconds: 30 }
        : { allowed: true, count: 1, limit: 10, retryAfterSeconds: 30 },
    );

    const result = await loginAction({ ok: false }, form(victim.email, CORRECT));
    expect(result.error).toMatch(/too many attempts/i);
    expect(mocks.reserveLoginAttempt).not.toHaveBeenCalled();
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
  });
});

describe('loginAction from a browser the owner has signed in from', () => {
  it('counts the attempt for that browser alone: not on the per-account limit, and as its own source', async () => {
    mocks.trustedBrowserId.mockResolvedValue('browser-1');
    mocks.checkRateLimit.mockImplementation(async (_key: string, action: string) =>
      action === 'login' ? { allowed: true, count: 1, limit: 10, retryAfterSeconds: 30 } : { allowed: false, count: 99, limit: 10, retryAfterSeconds: 30 },
    );
    await expect(loginAction({ ok: false }, form(victim.email, CORRECT))).rejects.toThrow('REDIRECT:/dashboard');
    expect(mocks.trustedBrowserId).toHaveBeenCalledWith(victim.id, victim.passwordHash);
    expect(mocks.checkRateLimit.mock.calls.map(([, action]) => action)).toEqual(['login']);
    expect(mocks.reserveLoginAttempt).toHaveBeenCalledWith(victim.id, { kind: 'browser', id: 'browser-1' });
    expect(mocks.clearFailedAttempts).toHaveBeenCalledWith(victim.id, { kind: 'browser', id: 'browser-1' });
  });

  it('marks the browser after a sign-in that created a session, under the password it verified, and not otherwise', async () => {
    await expect(loginAction({ ok: false }, form(victim.email, CORRECT))).rejects.toThrow('REDIRECT:/dashboard');
    expect(mocks.trustBrowser).toHaveBeenCalledWith(victim.id, victim.passwordHash);
    expect(mocks.trustBrowser.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.createSession.mock.invocationCallOrder[0]!);

    vi.clearAllMocks();
    await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));
    mocks.createSession.mockResolvedValue(null);
    await loginAction({ ok: false }, form(victim.email, CORRECT));
    mocks.findUnique.mockResolvedValue({ ...victim, emailVerifiedAt: null });
    await loginAction({ ok: false }, form(victim.email, CORRECT));
    expect(mocks.trustBrowser).not.toHaveBeenCalled();
  });

  it('asks about the mark only for an account with a password, so an unknown address is answered as before', async () => {
    mocks.findUnique.mockResolvedValue(null);
    await loginAction({ ok: false }, form('nobody@example.com', 'wrong-guess-123'));
    expect(mocks.trustedBrowserId).not.toHaveBeenCalled();
  });

  it('records which lock a failed attempt set: the account-wide one, or its source\'s own', async () => {
    const until = new Date('2026-12-06T12:30:00.000Z');
    mocks.reserveLoginAttempt.mockResolvedValueOnce(slot(5, null, until)).mockResolvedValueOnce(slot(10, until));
    await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));
    await loginAction({ ok: false }, form(victim.email, 'wrong-guess-456'));
    const locks = mocks.recordUserSecurityEvent.mock.calls.map(([e]) => e as { type: string; data?: unknown }).filter((e) => e.type === 'lockout_triggered');
    expect(locks.map((e) => e.data)).toEqual([
      { scope: 'source', attempts: 5, until: until.toISOString() },
      { scope: 'account', attempts: 10, until: until.toISOString() },
    ]);
  });
});

describe('loginAction account-existence oracle', () => {
  const argonCalls = () =>
    mocks.verifyPassword.mock.calls.length + mocks.verifyDummyPassword.mock.calls.length;

  it.each([
    ['an unknown address', null],
    ['a deleted account', { ...victim, deletedAt: new Date() }],
    ['an account with no password set', { ...victim, passwordHash: null }],
  ])('answers %s exactly like a wrong password, after one Argon2 comparison', async (_label, row) => {
    const wrong = await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));
    expect(argonCalls()).toBe(1);

    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue(row);
    const probed = await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));

    expect(probed).toEqual(wrong);
    expect(argonCalls()).toBe(1);
    expect(mocks.verifyDummyPassword).toHaveBeenCalledWith('wrong-guess-123');
  });

  it('answers a locked account exactly like a wrong password, after one Argon2 comparison', async () => {
    const wrong = await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));

    vi.clearAllMocks();
    mocks.reserveLoginAttempt.mockResolvedValue({ allowed: false });
    const locked = await loginAction({ ok: false }, form(victim.email, CORRECT));

    expect(locked).toEqual(wrong);
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.verifyDummyPassword).toHaveBeenCalledOnce();
  });

  it('gives the same six responses for a known and an unknown address', async () => {
    const known = [];
    for (let i = 0; i < 6; i++) {
      known.push(await loginAction({ ok: false }, form(victim.email, `wrong-guess-${i}-xyz`)));
    }
    mocks.findUnique.mockResolvedValue(null);
    const unknown = [];
    for (let i = 0; i < 6; i++) {
      unknown.push(await loginAction({ ok: false }, form('nobody@example.com', `wrong-guess-${i}-xyz`)));
    }

    expect(known).toEqual(unknown);
    expect(new Set(known.map((r) => r.error))).toEqual(new Set(['Email or password is incorrect.']));
  });
});

describe('loginAction per-client limit', () => {
  it('counts every address of one IPv6 /64 as one client, so a host cannot spray accounts from fresh addresses', async () => {
    const counts = new Map<string, number>();
    mocks.checkRateLimit.mockImplementation(async (key: string, action: string) => {
      const count = (counts.get(`${action}:${key}`) ?? 0) + 1;
      counts.set(`${action}:${key}`, count);
      const limit = action === 'login' ? 10 : Infinity;
      return { allowed: count <= limit, count, limit, retryAfterSeconds: 60 };
    });
    mocks.findUnique.mockResolvedValue(null);
    const results = [];
    for (let i = 1; i <= 12; i++) {
      mocks.ip.current = `2001:db8:5:6:${i.toString(16)}::1`;
      results.push(await loginAction({ ok: false }, form(`account${i}@example.com`, 'guess-guess-guess')));
    }
    expect(results.filter((r) => /too many attempts/i.test(r.error ?? ''))).toHaveLength(2);
    // The refused ones spent no Argon2 work.
    expect(mocks.verifyDummyPassword).toHaveBeenCalledTimes(10);
    expect(new Set(mocks.checkRateLimit.mock.calls.filter(([, a]) => a === 'login').map(([k]) => k))).toEqual(new Set(['ip:2001:db8:5:6::/64']));
    // Another /64 is another client.
    mocks.ip.current = '2001:db8:5:7::1';
    expect((await loginAction({ ok: false }, form('account1@example.com', 'guess-guess-guess'))).error).not.toMatch(/too many/i);
  });
});

describe('loginAction when password checks are busy', () => {
  it('answers busy, not as a wrong password, gives back every attempt it reserved and records no failure', async () => {
    // Reservations and give-backs against one counter, as the conditional UPDATEs keep it.
    let attempts = 0;
    mocks.reserveLoginAttempt.mockImplementation(async () => {
      if (attempts >= MAX_ATTEMPTS) return { allowed: false };
      attempts += 1;
      return slot(attempts);
    });
    mocks.giveBackLoginAttempt.mockImplementation(async () => void (attempts -= 1));
    mocks.busy.current = true;
    const results = [];
    for (let i = 0; i < MAX_ATTEMPTS * 3; i++) results.push(await loginAction({ ok: false }, form(victim.email, CORRECT)));
    for (const r of results) expect(r).toEqual({ ok: false, error: 'DocuRidge is busy. Try again in a moment.' });
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.recordUserSecurityEvent).not.toHaveBeenCalled();
    // Each reservation was given back, so none of them counts.
    expect(mocks.giveBackLoginAttempt.mock.calls.length).toBe(mocks.reserveLoginAttempt.mock.calls.length);
    for (const [userId, reservation] of mocks.giveBackLoginAttempt.mock.calls) {
      expect(userId).toBe(victim.id);
      expect(reservation).toMatchObject({ allowed: true });
    }
    expect(attempts).toBe(0);
    // Once the crowd has gone, the owner signs in at once: nothing was counted against the account.
    mocks.busy.current = false;
    await expect(loginAction({ ok: false }, form(victim.email, CORRECT))).rejects.toThrow('REDIRECT:/dashboard');
  });

  it('reserves its attempt before it asks for its turn, so the turn holds the verify alone', async () => {
    const order: string[] = [];
    mocks.reserveLoginAttempt.mockImplementation(async () => {
      order.push(`reserve (turns taken: ${mocks.turns.length})`);
      return slot(1);
    });
    await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));
    expect(order).toEqual(['reserve (turns taken: 0)']);
    expect(mocks.turns).toHaveLength(1);
  });

  it('answers busy at no cost when the account row cannot be had promptly, and takes no turn', async () => {
    mocks.reserveLoginAttempt.mockRejectedValue(new mocks.LoginAttemptBusyError('row busy'));
    const result = await loginAction({ ok: false }, form(victim.email, CORRECT));
    expect(result).toEqual({ ok: false, error: 'DocuRidge is busy. Try again in a moment.' });
    expect(mocks.turns).toHaveLength(0);
    expect(mocks.giveBackLoginAttempt).not.toHaveBeenCalled();
    expect(mocks.recordUserSecurityEvent).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('answers an unknown address the same busy way, so a busy answer says nothing about the account', async () => {
    mocks.busy.current = true;
    const known = await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));
    mocks.findUnique.mockResolvedValue(null);
    const unknown = await loginAction({ ok: false }, form('nobody@example.com', 'wrong-guess-123'));
    expect(unknown).toEqual(known);
  });

  it('asks for its turn as the sign-in form, counted under the client address block', async () => {
    mocks.ip.current = '2001:db8:5:6::1';
    await loginAction({ ok: false }, form(victim.email, 'wrong-guess-123'));
    expect(mocks.turns).toEqual([{ entry: 'login', client: 'ip:2001:db8:5:6::/64' }]);
  });
});

describe('loginAction and the session it creates', () => {
  it('creates the session only under the password hash it verified', async () => {
    await expect(loginAction({ ok: false }, form(victim.email, CORRECT))).rejects.toThrow('REDIRECT:/dashboard');
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ userId: victim.id, verifiedPasswordHash: victim.passwordHash }));
  });

  it('answers as a wrong password, with no session, when the password changed while it was checked', async () => {
    mocks.createSession.mockResolvedValue(null);
    const result = await loginAction({ ok: false }, form(victim.email, CORRECT));
    expect(result).toEqual({ ok: false, error: 'Email or password is incorrect.' });
    const types = mocks.recordUserSecurityEvent.mock.calls.map(([e]) => (e as { type: string }).type);
    expect(types).not.toContain('login_succeeded');
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});
