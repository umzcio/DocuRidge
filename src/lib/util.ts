import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { cutOnCodePoint } from './storable-text';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/**
 * Constant-time string comparison. Use for any user-supplied secret comparison
 * (bootstrap token, hashed-token lookups never reach here — they go through
 * jose / argon2 verify).
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/** SHA-256 hex digest of a UTF-8 string. */
export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** A base64url-encoded random byte string of the given length. */
export function randomBase64Url(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Buffer.from(buf).toString('base64url');
}

/**
 * Longest User-Agent kept anywhere (session and recipient rows, audit events).
 * Real ones run to a few hundred characters; the header itself can be as long
 * as the server's header limit, and audit events are stored for good.
 */
export const USER_AGENT_MAX_LENGTH = 512;

/** The request's User-Agent, cut to USER_AGENT_MAX_LENGTH; `'unknown'` when absent. */
export function getUserAgent(headers: Headers): string {
  return cutOnCodePoint(headers.get('user-agent') ?? 'unknown', USER_AGENT_MAX_LENGTH);
}

/** What `getClientIp` answers when no header can be believed. */
export const UNKNOWN_CLIENT_ADDRESS = 'unknown';

/**
 * The client's address, from the headers the reverse proxy sets, believed
 * only as far as TRUSTED_PROXY_HOPS says the app is behind proxies that set
 * them. The value is written into the Ed25519-signed audit chain and keys
 * rate limits and the thinning of share-link views, so a client must not be
 * able to choose it.
 *
 *  - TRUSTED_PROXY_HOPS=1 (the default: the documented deployment, behind
 *    one nginx). The shipped snippet (deploy/nginx/docuridge.conf) sets both
 *    `X-Real-IP` (replacing whatever the client sent) and `X-Forwarded-For`
 *    (appending its peer address to whatever the client sent, so only the
 *    right-most entry is nginx's). When both are present they must name the
 *    same address; when they differ, one of them came from the client (a
 *    proxy that sets only one passes the other through), and neither is
 *    believed. When only one is present it is the proxy's.
 *  - TRUSTED_PROXY_HOPS=n > 1 (another proxy in front, e.g. a CDN): the
 *    entry n from the right of `X-Forwarded-For`. `X-Real-IP` is ignored: it
 *    is the address of the proxy in front of nginx, not the client's. A list
 *    shorter than n did not come through all n proxies, and is not believed.
 *  - TRUSTED_PROXY_HOPS=0 (no proxy: the app is reached directly): no header
 *    is believed. Every client is then `'unknown'`, and per-address rate
 *    limits are one bucket.
 *
 * `'unknown'` (UNKNOWN_CLIENT_ADDRESS) whenever nothing can be believed.
 */
export function getClientIp(headers: Headers): string {
  const hops = getTrustedProxyHops();
  if (hops === 0) return UNKNOWN_CLIENT_ADDRESS;

  const list = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const forwarded = list.length >= hops ? list[list.length - hops]! : null;
  if (hops > 1) return forwarded ?? UNKNOWN_CLIENT_ADDRESS;

  const realIp = headers.get('x-real-ip')?.trim() || null;
  if (forwarded && realIp) return forwarded === realIp ? realIp : UNKNOWN_CLIENT_ADDRESS;
  return realIp ?? forwarded ?? UNKNOWN_CLIENT_ADDRESS;
}

/**
 * Reads TRUSTED_PROXY_HOPS directly from process.env rather than through the
 * app's validated env loader — this module is imported in contexts without a
 * fully-validated app env (see the same constraint documented in
 * `src/lib/mail/allowlist.ts`), so it must not depend on that loader. Unset,
 * empty or not a whole number of 0 or more (the loader refuses that at boot):
 * 1, the documented deployment.
 */
function getTrustedProxyHops(): number {
  const text = process.env.TRUSTED_PROXY_HOPS?.trim();
  if (!text) return 1;
  const raw = Number(text);
  if (!Number.isInteger(raw) || raw < 0) return 1;
  return raw;
}
