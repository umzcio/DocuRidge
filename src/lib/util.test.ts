import { cutOnCodePoint } from './storable-text';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { USER_AGENT_MAX_LENGTH, getClientIp, getUserAgent, timingSafeEqual, randomBase64Url, sha256Hex } from './util';

function makeHeaders(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

const ORIGINAL_TRUSTED_PROXY_HOPS = process.env.TRUSTED_PROXY_HOPS;

describe('getClientIp', () => {
  beforeEach(() => {
    delete process.env.TRUSTED_PROXY_HOPS;
  });

  afterAll(() => {
    if (ORIGINAL_TRUSTED_PROXY_HOPS === undefined) {
      delete process.env.TRUSTED_PROXY_HOPS;
    } else {
      process.env.TRUSTED_PROXY_HOPS = ORIGINAL_TRUSTED_PROXY_HOPS;
    }
  });

  it('blocks the XFF-spoofing forgery: returns the right-most entry, not the client-supplied left-most one', () => {
    const headers = makeHeaders({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });

  it('believes x-real-ip and the right-most x-forwarded-for entry when they agree, as the shipped nginx sets them', () => {
    const headers = makeHeaders({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9', 'x-real-ip': '203.0.113.9' });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });

  it('SECURITY: believes neither header when they differ: one of them came from the client', () => {
    // A proxy that sets only X-Forwarded-For passes a client's X-Real-IP through...
    expect(getClientIp(makeHeaders({ 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '203.0.113.9' }))).toBe('unknown');
    // ...and one that sets only X-Real-IP passes a client's X-Forwarded-For through.
    expect(getClientIp(makeHeaders({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '198.51.100.7' }))).toBe('unknown');
    // So nobody is recorded at, or rate-limited as, an address of their choosing.
  });

  it('returns x-real-ip when there is no x-forwarded-for header at all', () => {
    const headers = makeHeaders({ 'x-real-ip': '203.0.113.9' });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });

  it('falls through to x-forwarded-for when x-real-ip is whitespace-only', () => {
    const headers = makeHeaders({
      'x-forwarded-for': '1.2.3.4, 203.0.113.9',
      'x-real-ip': '   ',
    });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });

  it('returns a single-entry x-forwarded-for as-is', () => {
    const headers = makeHeaders({ 'x-forwarded-for': '203.0.113.9' });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });

  it('with TRUSTED_PROXY_HOPS=2 returns the second entry from the right', () => {
    process.env.TRUSTED_PROXY_HOPS = '2';
    const headers = makeHeaders({
      'x-forwarded-for': '1.2.3.4, 198.51.100.7, 203.0.113.9',
    });
    expect(getClientIp(headers)).toBe('198.51.100.7');
  });

  it('with TRUSTED_PROXY_HOPS=2, does not believe a list that did not come through both proxies', () => {
    process.env.TRUSTED_PROXY_HOPS = '2';
    const headers = makeHeaders({ 'x-forwarded-for': '203.0.113.9' });
    expect(getClientIp(headers)).toBe('unknown');
  });

  it('with TRUSTED_PROXY_HOPS=2, ignores x-real-ip, which is the address of the proxy in front of nginx', () => {
    process.env.TRUSTED_PROXY_HOPS = '2';
    const headers = makeHeaders({ 'x-forwarded-for': '1.2.3.4, 198.51.100.7, 203.0.113.9', 'x-real-ip': '203.0.113.9' });
    expect(getClientIp(headers)).toBe('198.51.100.7');
    expect(getClientIp(makeHeaders({ 'x-real-ip': '203.0.113.9' }))).toBe('unknown');
  });

  it('returns "unknown" when no headers are present', () => {
    expect(getClientIp(makeHeaders({}))).toBe('unknown');
  });

  it('returns "unknown" for an empty x-forwarded-for header', () => {
    const headers = makeHeaders({ 'x-forwarded-for': '' });
    expect(getClientIp(headers)).toBe('unknown');
  });

  it('returns "unknown" for an x-forwarded-for header of only commas and whitespace', () => {
    const headers = makeHeaders({ 'x-forwarded-for': ' , , ' });
    expect(getClientIp(headers)).toBe('unknown');
  });

  it('trims whitespace around entries', () => {
    const headers = makeHeaders({ 'x-forwarded-for': '  1.2.3.4  ,   203.0.113.9   ' });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });

  it('returns an IPv6 entry unmodified', () => {
    const headers = makeHeaders({ 'x-forwarded-for': '2001:db8::1' });
    expect(getClientIp(headers)).toBe('2001:db8::1');
  });

  it('falls back to 1-hop behavior when TRUSTED_PROXY_HOPS is non-numeric', () => {
    process.env.TRUSTED_PROXY_HOPS = 'not-a-number';
    const headers = makeHeaders({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });

  it('SECURITY: with TRUSTED_PROXY_HOPS=0 (no proxy) believes no header at all', () => {
    process.env.TRUSTED_PROXY_HOPS = '0';
    expect(getClientIp(makeHeaders({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }))).toBe('unknown');
    expect(getClientIp(makeHeaders({ 'x-real-ip': '203.0.113.9' }))).toBe('unknown');
    expect(getClientIp(makeHeaders({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9' }))).toBe('unknown');
  });

  it('reads an empty TRUSTED_PROXY_HOPS as unset', () => {
    process.env.TRUSTED_PROXY_HOPS = '';
    expect(getClientIp(makeHeaders({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }))).toBe('203.0.113.9');
  });

  it('falls back to 1-hop behavior when TRUSTED_PROXY_HOPS is negative', () => {
    process.env.TRUSTED_PROXY_HOPS = '-1';
    const headers = makeHeaders({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' });
    expect(getClientIp(headers)).toBe('203.0.113.9');
  });
});

describe('timingSafeEqual', () => {
  it('returns true for equal strings', () => {
    expect(timingSafeEqual('secret-value', 'secret-value')).toBe(true);
  });

  it('returns false for different same-length strings', () => {
    expect(timingSafeEqual('secret-value', 'secret-valuf')).toBe(false);
  });

  it('returns false for different-length strings', () => {
    expect(timingSafeEqual('short', 'much-longer-string')).toBe(false);
  });

  it('returns true for two empty strings', () => {
    expect(timingSafeEqual('', '')).toBe(true);
  });
});

describe('randomBase64Url', () => {
  it('returns a string', () => {
    expect(typeof randomBase64Url(32)).toBe('string');
  });

  it('returns different values across calls', () => {
    expect(randomBase64Url(32)).not.toBe(randomBase64Url(32));
  });

  it('decodes to the requested byte length', () => {
    const value = randomBase64Url(32);
    expect(Buffer.from(value, 'base64url').length).toBe(32);
  });
});

describe('sha256Hex', () => {
  it('matches the known SHA-256 digest of the empty string', async () => {
    expect(await sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
});

describe('getUserAgent', () => {
  it('returns an ordinary User-Agent as sent, and "unknown" for none', () => {
    const ua = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0';
    expect(getUserAgent(new Headers({ 'user-agent': ua }))).toBe(ua);
    expect(getUserAgent(new Headers())).toBe('unknown');
  });

  it('cuts a header-sized User-Agent to a fixed length: it is stored on rows and in audit events', () => {
    const got = getUserAgent(new Headers({ 'user-agent': 'A'.repeat(16 * 1024) }));
    expect(got).toBe('A'.repeat(USER_AGENT_MAX_LENGTH));
  });
});

describe('cutOnCodePoint', () => {
  it('cuts to a length without ever ending on half a surrogate pair', () => {
    expect(cutOnCodePoint('a\uD83D\uDE00b', 2)).toBe('a');
    expect(cutOnCodePoint('a\uD83D\uDE00b', 3)).toBe('a\uD83D\uDE00');
    expect(cutOnCodePoint('\uD83D\uDE00', 1)).toBe('');
    expect(cutOnCodePoint('plain', 3)).toBe('pla');
    expect(cutOnCodePoint('short', 10)).toBe('short');
    expect(cutOnCodePoint('anything', 0)).toBe('');
    for (let max = 0; max <= 12; max++) {
      const cut = cutOnCodePoint('\uD83D\uDE00x\uD83D\uDE00\uD83D\uDE00yz\uD83D\uDE00', max);
      expect(cut.length).toBeLessThanOrEqual(max);
      expect(/[\uD800-\uDBFF]$/.test(cut), `at ${max}`).toBe(false);
    }
  });
});
