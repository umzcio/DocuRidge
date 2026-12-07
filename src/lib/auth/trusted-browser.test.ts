import { beforeEach, describe, expect, it, vi } from 'vitest';

const jar = vi.hoisted(() => ({ cookies: new Map<string, { value: string; opts: unknown }>() }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.cookies.has(name) ? { name, value: jar.cookies.get(name)!.value } : undefined),
    set: (name: string, value: string, opts: unknown) => void jar.cookies.set(name, { value, opts }),
  }),
}));
vi.mock('../env', () => ({
  getEnv: () => ({ SESSION_SECRET: 'a-session-secret-of-enough-length-for-tests' }),
  getBasePath: () => '/DocuRidge',
}));

import { TRUSTED_BROWSER_TTL_DAYS, trustBrowser, trustedBrowserId } from './trusted-browser';

const COOKIE = 'docuridge_trusted_browser';

beforeEach(() => jar.cookies.clear());

describe('trusted-browser mark', () => {
  it('is read back for the account and password it was set under', async () => {
    await trustBrowser('user-1', 'hash-1');
    const set = jar.cookies.get(COOKIE)!;
    expect(set.opts).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/DocuRidge', maxAge: TRUSTED_BROWSER_TTL_DAYS * 86_400 });
    const id = await trustedBrowserId('user-1', 'hash-1');
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(set.value.startsWith(`${id}.user-1.`)).toBe(true);
  });

  it('is void under another password (a reset or change), for another account, or altered', async () => {
    await trustBrowser('user-1', 'hash-1');
    expect(await trustedBrowserId('user-1', 'hash-2')).toBeNull();
    expect(await trustedBrowserId('user-2', 'hash-1')).toBeNull();
    const [id, user, mac] = jar.cookies.get(COOKIE)!.value.split('.');
    for (const forged of [`${id}.user-2.${mac}`, `${id}x.${user}.${mac}`, `${id}.${user}.${mac}A`, `${id}.${user}`, `${id}.${user}.${mac}.extra`, '']) {
      jar.cookies.set(COOKIE, { value: forged, opts: {} });
      expect(await trustedBrowserId('user-1', 'hash-1')).toBeNull();
    }
  });

  it('is absent in a browser that never got one', async () => {
    expect(await trustedBrowserId('user-1', 'hash-1')).toBeNull();
  });

  it('gives each sign-in a browser id of its own', async () => {
    await trustBrowser('user-1', 'hash-1');
    const first = await trustedBrowserId('user-1', 'hash-1');
    await trustBrowser('user-1', 'hash-1');
    expect(await trustedBrowserId('user-1', 'hash-1')).not.toBe(first);
  });
});
