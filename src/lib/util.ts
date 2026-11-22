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

/** What `getClientIp` answers when there is no source to take the address from. */
export const UNKNOWN_CLIENT_ADDRESS = 'unknown';

/** The header the client's address is taken from: one source per configuration, never a comparison of two. */
export type ClientIpHeader = 'x-forwarded-for' | 'x-real-ip';

export interface ClientAddress {
  address: string;
  /**
   * Set when the request looks like the proxy and the configuration do not
   * match: what an operator should read, once, in the log.
   */
  hint?: string;
}

/**
 * The client's address, and whether the request suggests a misconfiguration.
 *
 * The value is written into the Ed25519-signed audit chain, keys the per-IP
 * rate limits and tells share-link viewers apart, so a client must not be
 * able to choose it, and adding a header must never change which value is
 * believed. So exactly one source is believed per configuration:
 *
 *  - TRUSTED_PROXY_HOPS=0 (no proxy: the app is reached directly): none.
 *    Every client is `'unknown'`, and the per-IP limits are one bucket.
 *  - CLIENT_IP_HEADER=x-forwarded-for (the default), TRUSTED_PROXY_HOPS=n:
 *    the entry n from the right of `X-Forwarded-For` (the last one for the
 *    default n=1). Each proxy appends the address it saw, so the n right-most
 *    entries are the proxies' own and anything further left is the client's.
 *    A list shorter than n takes its first entry: the request skipped an
 *    outer proxy, and that entry is still one a trusted proxy wrote.
 *    `X-Real-IP` is not read at all.
 *  - CLIENT_IP_HEADER=x-real-ip: `X-Real-IP` alone, for a proxy that sets it
 *    (replacing the client's) and does not append to `X-Forwarded-For`.
 *    `X-Forwarded-For` is not read at all.
 *
 * The proxy has to set the header that is believed. Next fills a missing
 * `X-Forwarded-For` with the address of whoever connected to it, i.e. the
 * proxy, so a proxy that sets only `X-Real-IP` under the default leaves
 * every client at the proxy's address (one shared rate limit) unless the
 * client sends an `X-Forwarded-For` of its own, which is then believed. That
 * cannot be told from a client inventing `X-Real-IP` behind a proxy that
 * sets `X-Forwarded-For`, so it is not guessed at: when the two headers
 * name different addresses the configured one is believed and `hint` says
 * what to check. The shipped nginx snippet sets both to the same address,
 * so either setting is right for it.
 */
export function resolveClientAddress(headers: Headers): ClientAddress {
  const hops = getTrustedProxyHops();
  if (hops === 0) return { address: UNKNOWN_CLIENT_ADDRESS };

  const realIp = headers.get('x-real-ip')?.trim() || null;
  if (getClientIpHeader() === 'x-real-ip') {
    return realIp
      ? { address: realIp }
      : { address: UNKNOWN_CLIENT_ADDRESS, hint: 'CLIENT_IP_HEADER=x-real-ip, but a request arrived without X-Real-IP: the proxy does not set it. Every such client shares one rate limit.' };
  }

  const list = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (list.length === 0) {
    return { address: UNKNOWN_CLIENT_ADDRESS, hint: 'A request arrived without X-Forwarded-For: nothing says where it came from. Every such client shares one rate limit.' };
  }
  const address = list[Math.max(0, list.length - hops)]!;
  if (hops === 1 && realIp && realIp !== address) {
    return {
      address,
      hint:
        'X-Real-IP and the last X-Forwarded-For entry name different addresses; the address is taken from X-Forwarded-For. ' +
        'If the proxy sets only X-Real-IP, every client is seen at the proxy\'s address and shares one rate limit: ' +
        'set CLIENT_IP_HEADER=x-real-ip, or have the proxy set X-Forwarded-For. ' +
        'If the proxy does set X-Forwarded-For, a client sent an X-Real-IP of its own, which is ignored.',
    };
  }
  return { address };
}

/** The client's address (`resolveClientAddress`): `'unknown'` when there is no source for it. */
export function getClientIp(headers: Headers): string {
  return resolveClientAddress(headers).address;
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

/** CLIENT_IP_HEADER, read as TRUSTED_PROXY_HOPS is; anything but `x-real-ip` (the loader refuses other values at boot) is the default. */
function getClientIpHeader(): ClientIpHeader {
  return process.env.CLIENT_IP_HEADER?.trim().toLowerCase() === 'x-real-ip' ? 'x-real-ip' : 'x-forwarded-for';
}

/**
 * What an address counts as when it is used to tell clients apart: an IPv4
 * address is itself; an IPv6 address is its /64 (or the shorter `prefix`
 * given), the smallest block one customer is given (one host can use any of
 * its 2^64 addresses, so the full address would make every request a new
 * client); an IPv4 address written as IPv6 (`::ffff:203.0.113.5`) is the
 * IPv4 address. Every way of writing one address gives the same text.
 * Anything that is not an address is returned as it is.
 */
export function clientAddressBlock(address: string, prefix = 64): string {
  const text = address.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!text.includes(':')) {
    // Dotted IPv4 with leading zeros or not (`203.0.113.05`): one text.
    const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)?.slice(1).map(Number);
    return octets && octets.every((o) => o <= 255) ? octets.join('.') : text;
  }
  // An embedded IPv4 tail takes the place of the last two groups.
  const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  let groupsText = text;
  if (v4) {
    const bytes = v4.slice(2).map(Number);
    if (bytes.some((b) => b > 255)) return text;
    groupsText = `${v4[1]}${((bytes[0]! << 8) | bytes[1]!).toString(16)}:${((bytes[2]! << 8) | bytes[3]!).toString(16)}`;
  }
  const halves = groupsText.split('::');
  if (halves.length > 2) return text;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return text;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return text;
  const n = groups.map((g) => parseInt(g, 16));
  // ::ffff:a.b.c.d, an IPv4 address in IPv6 clothing.
  if (n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff) {
    return `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`;
  }
  const bits = Math.min(64, Math.max(0, Math.floor(prefix)));
  const network = n.slice(0, 4).map((g, i) => {
    const keep = Math.min(16, Math.max(0, bits - i * 16));
    return keep === 0 ? 0 : g & (0xffff << (16 - keep)) & 0xffff;
  });
  return `${network.map((g) => g.toString(16)).join(':')}::/${bits}`;
}

/** The shortest IPv6 prefix CLIENT_IPV6_PREFIX may set: a /32 is a whole provider's allocation. */
export const CLIENT_IPV6_PREFIX_MIN = 32;

/**
 * CLIENT_IPV6_PREFIX, read as TRUSTED_PROXY_HOPS is: how many leading bits of
 * an IPv6 address name one client for the per-client limits. 64 by default
 * (one customer's block); a shorter prefix (down to /32, as for providers that
 * give each customer a /56 or a /48) puts more of the address space in one
 * client. Anything else, or unset: 64.
 */
export function getClientIpv6Prefix(): number {
  const raw = Number(process.env.CLIENT_IPV6_PREFIX?.trim() || '64');
  return Number.isInteger(raw) && raw >= CLIENT_IPV6_PREFIX_MIN && raw <= 64 ? raw : 64;
}

/**
 * The key under which a client's address is counted by the per-client rate
 * limits (`ip:` keys of checkRateLimit): its block (`clientAddressBlock`,
 * CLIENT_IPV6_PREFIX for IPv6), so one host cannot have a fresh bucket for
 * each of its addresses. The full address is still what audit events and
 * session rows store.
 */
export function clientLimitKey(address: string): string {
  return `ip:${clientAddressBlock(address, getClientIpv6Prefix())}`;
}
