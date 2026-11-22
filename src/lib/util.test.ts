import { cutOnCodePoint } from './storable-text';
import { describe, it, expect, beforeEach, afterAll, afterEach } from 'vitest';
import {
  USER_AGENT_MAX_LENGTH,
  clientAddressBlock,
  clientLimitKey,
  getClientIp,
  getUserAgent,
  resolveClientAddress,
  timingSafeEqual,
  randomBase64Url,
  sha256Hex,
} from './util';


/**
 * What reaches `getClientIp`, for each way a deployment can be wired and
 * each thing a client can add. The client is at CLIENT, nginx at PROXY, and
 * (for two hops) a CDN at CDN in front of nginx; FORGED is what a client
 * writes into a header of its own. Next fills a missing X-Forwarded-For
 * with the address of whoever connected to it (base-server.js:
 * `req.headers['x-forwarded-for'] ??= socket.remoteAddress`).
 */
const CLIENT = '203.0.113.5';
const PROXY = '172.20.0.3';
const CDN = '198.51.100.20';
const FORGED = '6.6.6.6';
type ProxySets = 'both' | 'xff' | 'xri' | 'none';
type ClientAdds = 'nothing' | 'xff' | 'xri';

function arriving(proxySets: ProxySets, clientAdds: ClientAdds, hops: 0 | 1 | 2): Headers {
  // What the client sent.
  let xff: string[] = clientAdds === 'xff' ? [FORGED] : [];
  let xri: string | null = clientAdds === 'xri' ? FORGED : null;
  let peer = CLIENT; // who the next hop sees connecting
  if (hops === 2) {
    // The CDN appends the address it saw and passes the rest through.
    xff = [...xff, peer];
    peer = CDN;
  }
  if (hops >= 1) {
    if (proxySets === 'both' || proxySets === 'xff') xff = [...xff, peer];
    if (proxySets === 'both' || proxySets === 'xri') xri = peer;
    peer = PROXY;
  }
  // Next, for a request that still has no X-Forwarded-For.
  if (xff.length === 0) xff = [peer];
  const headers = new Headers({ 'x-forwarded-for': xff.join(', ') });
  if (xri) headers.set('x-real-ip', xri);
  return headers;
}

describe('getClientIp: one source per configuration', () => {
  const settings = ['TRUSTED_PROXY_HOPS', 'CLIENT_IP_HEADER'] as const;
  const original = Object.fromEntries(settings.map((name) => [name, process.env[name]]));
  beforeEach(() => {
    for (const name of settings) delete process.env[name];
  });
  afterAll(() => {
    for (const name of settings) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  });
  const address = (proxySets: ProxySets, clientAdds: ClientAdds, hops: 0 | 1 | 2, header?: string) => {
    process.env.TRUSTED_PROXY_HOPS = String(hops);
    if (header) process.env.CLIENT_IP_HEADER = header;
    else delete process.env.CLIENT_IP_HEADER;
    return getClientIp(arriving(proxySets, clientAdds, hops));
  };

  /**
   * The decision table, default CLIENT_IP_HEADER (x-forwarded-for). Rows: what
   * the proxy sets; columns: what the client adds (nothing, X-Forwarded-For,
   * X-Real-IP). SHARED is the proxy's own address: every client the same.
   */
  const SHARED = PROXY;
  const TABLE: Record<0 | 1 | 2, Record<ProxySets, [string, string, string]>> = {
    // No proxy declared: nothing is believed, whatever arrives.
    0: {
      both: ['unknown', 'unknown', 'unknown'],
      xff: ['unknown', 'unknown', 'unknown'],
      xri: ['unknown', 'unknown', 'unknown'],
      none: ['unknown', 'unknown', 'unknown'],
    },
    // One nginx. It must append to X-Forwarded-For; then nothing a client adds matters.
    1: {
      both: [CLIENT, CLIENT, CLIENT],
      xff: [CLIENT, CLIENT, CLIENT],
      // Misconfigured for this setting (CLIENT_IP_HEADER=x-real-ip is the one for it): the proxy's
      // address for everyone, or whatever X-Forwarded-For a client sends. A warning says so.
      xri: [SHARED, FORGED, SHARED],
      none: [SHARED, FORGED, SHARED],
    },
    // A CDN in front of nginx; both append.
    2: {
      both: [CLIENT, CLIENT, CLIENT],
      xff: [CLIENT, CLIENT, CLIENT],
      // nginx does not append: the list is one short, so the entry two from the right is the client's own.
      xri: [CLIENT, FORGED, CLIENT],
      none: [CLIENT, FORGED, CLIENT],
    },
  };
  const adds: ClientAdds[] = ['nothing', 'xff', 'xri'];

  for (const hops of [0, 1, 2] as const) {
    for (const proxySets of ['both', 'xff', 'xri', 'none'] as const) {
      it(`TRUSTED_PROXY_HOPS=${hops}, proxy sets ${proxySets}: ${TABLE[hops][proxySets].join(' / ')}`, () => {
        expect(adds.map((clientAdds) => address(proxySets, clientAdds, hops))).toEqual(TABLE[hops][proxySets]);
      });
    }
  }

  it('SECURITY: in every supported wiring, nothing a client adds changes the address, and it is the client\'s own', () => {
    const supported: Array<[ProxySets, 1 | 2, string | undefined]> = [
      ['both', 1, undefined], ['xff', 1, undefined], ['both', 2, undefined], ['xff', 2, undefined],
      // A proxy that sets X-Real-IP only, with the setting for it.
      ['xri', 1, 'x-real-ip'], ['both', 1, 'x-real-ip'],
    ];
    for (const [proxySets, hops, header] of supported) {
      for (const clientAdds of adds) {
        expect(address(proxySets, clientAdds, hops, header), `${proxySets} ${hops} ${header} ${clientAdds}`).toBe(CLIENT);
      }
    }
  });

  it('SECURITY: a proxy that sets only X-Real-IP never makes every client "unknown" (the reviewer\'s trace)', () => {
    process.env.TRUSTED_PROXY_HOPS = '1';
    // As Next delivers it: X-Forwarded-For filled with the nginx container's address.
    const headers = new Headers({ 'x-real-ip': CLIENT, 'x-forwarded-for': PROXY });
    expect(getClientIp(headers)).toBe(PROXY);
    expect(getClientIp(new Headers({ 'x-real-ip': CLIENT, 'x-forwarded-for': `::ffff:${PROXY}` }))).toBe(`::ffff:${PROXY}`);
    // The log line that tells the operator which setting it is.
    expect(resolveClientAddress(headers).hint).toMatch(/set CLIENT_IP_HEADER=x-real-ip, or have the proxy set X-Forwarded-For/);
    // With it, each client is itself again.
    process.env.CLIENT_IP_HEADER = 'x-real-ip';
    expect(resolveClientAddress(headers)).toEqual({ address: CLIENT });
  });

  it('SECURITY: a client cannot opt out of its address by sending X-Real-IP behind a proxy that sets X-Forwarded-For', () => {
    expect(getClientIp(new Headers({ 'x-real-ip': '1.1.1.1', 'x-forwarded-for': CLIENT }))).toBe(CLIENT);
    expect(getClientIp(new Headers({ 'x-forwarded-for': CLIENT }))).toBe(CLIENT);
  });

  it('gives no hint when the headers agree, and none for a wiring with nothing to compare', () => {
    expect(resolveClientAddress(new Headers({ 'x-real-ip': CLIENT, 'x-forwarded-for': `evil, ${CLIENT}` }))).toEqual({ address: CLIENT });
    expect(resolveClientAddress(new Headers({ 'x-forwarded-for': CLIENT }))).toEqual({ address: CLIENT });
    process.env.TRUSTED_PROXY_HOPS = '2';
    expect(resolveClientAddress(new Headers({ 'x-real-ip': CDN, 'x-forwarded-for': `${CLIENT}, ${CDN}` }))).toEqual({ address: CLIENT });
  });

  it('answers "unknown", with a hint, only when the believed header is not there at all', () => {
    expect(resolveClientAddress(new Headers({}))).toMatchObject({ address: 'unknown', hint: expect.stringMatching(/without X-Forwarded-For/) });
    expect(getClientIp(new Headers({ 'x-forwarded-for': ' , , ' }))).toBe('unknown');
    process.env.CLIENT_IP_HEADER = 'x-real-ip';
    expect(resolveClientAddress(new Headers({ 'x-forwarded-for': CLIENT }))).toMatchObject({ address: 'unknown', hint: expect.stringMatching(/without X-Real-IP/) });
  });

  it('reads the list as it is written: spaces, IPv6, one entry', () => {
    expect(getClientIp(new Headers({ 'x-forwarded-for': '  1.2.3.4  ,   203.0.113.9   ' }))).toBe('203.0.113.9');
    expect(getClientIp(new Headers({ 'x-forwarded-for': '2001:db8::1' }))).toBe('2001:db8::1');
    expect(getClientIp(new Headers({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '   ' }))).toBe('203.0.113.9');
  });

  it('falls back to the defaults for settings it cannot read (the env loader refuses them at boot)', () => {
    for (const hops of ['not-a-number', '-1', '']) {
      process.env.TRUSTED_PROXY_HOPS = hops;
      expect(getClientIp(new Headers({ 'x-forwarded-for': `1.2.3.4, ${CLIENT}` }))).toBe(CLIENT);
    }
    process.env.CLIENT_IP_HEADER = 'X-Real-IP';
    expect(getClientIp(new Headers({ 'x-real-ip': CLIENT, 'x-forwarded-for': PROXY }))).toBe(CLIENT);
    process.env.CLIENT_IP_HEADER = 'forwarded';
    expect(getClientIp(new Headers({ 'x-real-ip': CLIENT, 'x-forwarded-for': PROXY }))).toBe(PROXY);
  });
});

describe('clientAddressBlock', () => {
  it('counts an IPv6 address as its /64, however it is written', () => {
    const block = '2001:db8:0:1::/64';
    for (const address of ['2001:db8:0:1::1', '2001:0db8:0000:0001:ffff:ffff:ffff:ffff', '2001:DB8:0:1:a:b:c:d', '[2001:db8:0:1::2]', '2001:db8:0:1::2%eth0', '2001:db8::1:0:0:0:1']) {
      expect(clientAddressBlock(address), address).toBe(block);
    }
    expect(clientAddressBlock('2001:db8:0:2::1')).toBe('2001:db8:0:2::/64');
    expect(clientAddressBlock('::1')).toBe('0:0:0:0::/64');
    expect(clientAddressBlock('fe80::1')).toBe('fe80:0:0:0::/64');
  });

  it('counts an IPv4 address as itself, also when it is written as IPv6', () => {
    expect(clientAddressBlock('203.0.113.5')).toBe('203.0.113.5');
    expect(clientAddressBlock(' 203.0.113.5 ')).toBe('203.0.113.5');
    expect(clientAddressBlock('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(clientAddressBlock('::FFFF:cb00:7105')).toBe('203.0.113.5');
    expect(clientAddressBlock('0:0:0:0:0:ffff:203.0.113.5')).toBe('203.0.113.5');
  });

  it('gives every address of one IPv6 /64 one rate-limit key, and other /64s and IPv4 addresses their own', () => {
    const key = clientLimitKey('2001:db8:7:8::1');
    for (const address of ['2001:db8:7:8::2', '2001:DB8:7:8:ffff:ffff:ffff:ffff', '2001:0db8:0007:0008:0:0:0:abcd']) {
      expect(clientLimitKey(address)).toBe(key);
    }
    expect(key).toBe('ip:2001:db8:7:8::/64');
    expect(clientLimitKey('2001:db8:7:9::1')).not.toBe(key);
    expect(clientLimitKey('203.0.113.5')).toBe('ip:203.0.113.5');
    expect(clientLimitKey('203.0.113.6')).not.toBe(clientLimitKey('203.0.113.5'));
    expect(clientLimitKey('::ffff:203.0.113.5')).toBe('ip:203.0.113.5');
    expect(clientLimitKey('unknown')).toBe('ip:unknown');
  });

  describe('with CLIENT_IPV6_PREFIX', () => {
    afterEach(() => {
      delete process.env.CLIENT_IPV6_PREFIX;
    });
    it('keys by that prefix, never wider than a /32 and never narrower than a /64', () => {
      process.env.CLIENT_IPV6_PREFIX = '56';
      expect(clientLimitKey('2001:db8:7:8::1')).toBe(clientLimitKey('2001:db8:7:ff::1'));
      expect(clientLimitKey('2001:db8:7:8::1')).toBe('ip:2001:db8:7:0::/56');
      for (const ignored of ['16', '96', 'x']) {
        process.env.CLIENT_IPV6_PREFIX = ignored;
        expect(clientLimitKey('2001:db8:7:8::1')).toBe('ip:2001:db8:7:8::/64');
      }
    });
  });

  it('writes an IPv4 address one way, with or without leading zeros', () => {
    expect(clientAddressBlock('203.000.113.005')).toBe('203.0.113.5');
    expect(clientAddressBlock('203.0.113.256')).toBe('203.0.113.256');
  });

  it('counts an IPv6 address by a shorter prefix when asked', () => {
    expect(clientAddressBlock('2001:db8:12:34ff::1', 56)).toBe('2001:db8:12:3400::/56');
    expect(clientAddressBlock('2001:db8:12:3401::1', 56)).toBe('2001:db8:12:3400::/56');
    expect(clientAddressBlock('2001:db8:12:34ff::1', 48)).toBe('2001:db8:12:0::/48');
    expect(clientAddressBlock('2001:db8:12:34ff::1', 128)).toBe('2001:db8:12:34ff::/64');
  });

  it('returns what is not an address as it is', () => {
    for (const text of ['unknown', '', 'not:an:address', '1::2::3', '2001:db8:0:1:1:1:1:1:1', '::ffff:999.1.1.1', 'gggg::1']) {
      expect(clientAddressBlock(text), text).toBe(text.toLowerCase());
    }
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
