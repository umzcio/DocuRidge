import { createHmac } from 'node:crypto';
import { cookies } from 'next/headers';
import { getBasePath, getEnv } from '../env';
import { randomBase64Url, timingSafeEqual } from '../util';
import { credentialTag } from './session';

/**
 * A browser the owner has signed in from: the one thing that tells the owner
 * apart from a stranger who knows the address. Set when the correct password
 * has been given (a sign-in, an email verification) or a password reset has
 * been completed, and checked at sign-in. A browser holding it for the
 * account is not counted on the account-wide lockout or the per-account
 * request limit, only on its own lock (lockout.ts), so strangers who lock the
 * account from many addresses cannot keep its owner out of it; and an owner
 * on a new browser while the account is locked resets the password, which
 * makes that browser a trusted one.
 *
 * The cookie is `<browser id>.<user id>.<mac>`, the MAC an HMAC-SHA256 (key
 * derived from SESSION_SECRET with a fixed label) over the browser id, the
 * user id and the account's `credentialTag`. It holds nothing secret and
 * grants nothing by itself (the password is still checked); it ends with
 * the password it was set under, so a reset or a password change voids every
 * one issued before. One per browser: signing in to another account replaces
 * it.
 */

const COOKIE = 'docuridge_trusted_browser';
const KEY_LABEL = 'docuridge/trusted-browser/v1';
export const TRUSTED_BROWSER_TTL_DAYS = 90;
const ID = /^[A-Za-z0-9_-]{22}$/;

function mac(browserId: string, userId: string, passwordHash: string): string {
  const key = createHmac('sha256', getEnv().SESSION_SECRET).update(KEY_LABEL).digest();
  return createHmac('sha256', key).update(`${browserId}.${userId}.${credentialTag(passwordHash)}`).digest('base64url');
}

/** The id of this browser if it holds a valid trusted-browser cookie for this account under its current password, else null. */
export async function trustedBrowserId(userId: string, passwordHash: string): Promise<string | null> {
  const raw = (await cookies()).get(COOKIE)?.value;
  if (!raw) return null;
  const [browserId, cookieUser, cookieMac, ...rest] = raw.split('.');
  if (rest.length || !browserId || !ID.test(browserId) || cookieUser !== userId || !cookieMac) return null;
  return timingSafeEqual(cookieMac, mac(browserId, userId, passwordHash)) ? browserId : null;
}

/** Mark this browser as one the owner of `userId` signs in from, under the password whose stored hash is `passwordHash`. */
export async function trustBrowser(userId: string, passwordHash: string): Promise<void> {
  const browserId = randomBase64Url(16);
  (await cookies()).set(COOKIE, `${browserId}.${userId}.${mac(browserId, userId, passwordHash)}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: getBasePath() || '/',
    maxAge: TRUSTED_BROWSER_TTL_DAYS * 24 * 60 * 60,
  });
}
