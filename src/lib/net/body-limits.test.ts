import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import {
  BUILDER_BODY_LIMIT,
  BULK_SEND_BODY_LIMIT,
  DEFAULT_BODY_LIMIT,
  FIELD_SUGGESTIONS_BODY_LIMIT,
  bodyLimitFor,
  bodyRefusal,
  signingBodyLimit,
} from './body-limits';

const MiB = 1024 * 1024;
/** Shaped like a signing token (a compact JWS with an HS256 signature); it verifies as nothing. */
const TOKEN =
  'eyJhbGciOiJIUzI1NiJ9.eyJlbnZlbG9wZUlkIjoiZTEiLCJyZWNpcGllbnRJZCI6InIxIiwianRpIjoiajEiLCJpYXQiOjEsImV4cCI6Mn0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

afterEach(() => {
  delete process.env.SEAL_MAX_IMAGE_BYTES;
  delete process.env.MAX_ATTACHMENT_BYTES;
});

describe('bodyLimitFor', () => {
  it('gives the large limits only to the paths that take large bodies', () => {
    expect(bodyLimitFor('/dashboard/envelopes/new', true)).toBe(BUILDER_BODY_LIMIT);
    expect(bodyLimitFor('/dashboard/bulk-send', true)).toBe(BULK_SEND_BODY_LIMIT);
    expect(bodyLimitFor('/dashboard/bulk-send/abc', true)).toBe(BULK_SEND_BODY_LIMIT);
    expect(bodyLimitFor('/api/ai/field-suggestions', true)).toBe(FIELD_SUGGESTIONS_BODY_LIMIT);
    expect(bodyLimitFor(`/sign/${TOKEN}`, false)).toBe(36 * MiB);
    expect(BUILDER_BODY_LIMIT).toBe(50 * MiB);
    expect(DEFAULT_BODY_LIMIT).toBe(MiB);
  });

  it.each([
    '/', '/login', '/register', '/reset', '/setup', '/form/token', '/share/token', '/verify',
    '/dashboard', '/dashboard/settings', '/dashboard/admin', '/dashboard/templates/t1', '/dashboard/envelopes/e1',
    '/dashboard/envelopes', '/dashboard/envelopes/new/extra', '/dashboard/envelopes/newer',
    '/api/v1/envelopes', '/api/v1/envelopes/e1', '/api/auth/sso/callback', '/healthz', '/anything/else', '/signature', '/sign',
  ])('holds %s to the small limit, signed in or not', (pathname) => {
    expect(bodyLimitFor(pathname, true)).toBe(DEFAULT_BODY_LIMIT);
    expect(bodyLimitFor(pathname, false)).toBe(DEFAULT_BODY_LIMIT);
  });

  it('gives the signing limit only to the signing page of something shaped like a token', async () => {
    const { isSigningPagePath } = await import('./body-limits');
    // A token as it is minted has the shape.
    const { SignJWT } = await import('jose');
    const minted = await new SignJWT({ envelopeId: 'cm4x9y2k10000abcd1234efgh', recipientId: 'cm4x9y2k10001abcd1234efgh', jti: crypto.randomUUID() })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setIssuer('docuridge')
      .setAudience('envelope-signing')
      .setExpirationTime('14d')
      .sign(new TextEncoder().encode('k'.repeat(32)));
    expect(isSigningPagePath(`/sign/${minted}`)).toBe(true);
    expect(bodyLimitFor(`/sign/${minted}`, false)).toBe(36 * MiB);
    // Anything else under /sign/ took 36 MiB from anyone; now it takes the small limit.
    for (const pathname of [
      '/sign/anything',
      '/sign/tok',
      '/sign/a.b.c',
      `/sign/${TOKEN}/document`,
      `/sign/${TOKEN}/`,
      `/sign/${TOKEN.slice(0, -1)}`,
      `/sign/${TOKEN}A`,
      `/sign/x${TOKEN}`,
      `/sign/${TOKEN.replace('.', '')}`,
      `/sign/${'a'.repeat(5000)}`,
      '/sign/',
    ]) {
      expect(isSigningPagePath(pathname), pathname).toBe(false);
      expect(bodyLimitFor(pathname, true), pathname).toBe(DEFAULT_BODY_LIMIT);
    }
  });

  it("holds a sender's upload paths to the small limit without a session cookie", () => {
    for (const pathname of ['/dashboard/envelopes/new', '/dashboard/bulk-send', '/api/ai/field-suggestions']) {
      expect(bodyLimitFor(pathname, false)).toBe(DEFAULT_BODY_LIMIT);
    }
  });

  it("follows the configured image and attachment budgets for the signing page, never past the actions' own limit", () => {
    process.env.SEAL_MAX_IMAGE_BYTES = String(8 * MiB);
    expect(signingBodyLimit()).toBe(14 * MiB);
    process.env.MAX_ATTACHMENT_BYTES = String(20 * MiB);
    expect(signingBodyLimit()).toBe(24 * MiB);
    process.env.SEAL_MAX_IMAGE_BYTES = String(200 * MiB);
    expect(signingBodyLimit()).toBe(BUILDER_BODY_LIMIT);
  });
});

describe('bodyRefusal', () => {
  const at = (pathname: string, contentLength: string | null, over: Partial<Parameters<typeof bodyRefusal>[0]> = {}) =>
    bodyRefusal({ method: 'POST', pathname, contentLength, transferEncoding: null, hasSessionCookie: false, ...over });

  it('refuses a declared length over the limit, and takes one at it', () => {
    expect(at('/login', String(DEFAULT_BODY_LIMIT))).toBeNull();
    expect(at('/login', String(DEFAULT_BODY_LIMIT + 1))).toEqual({ status: 413, message: 'Request body too large' });
    expect(at('/dashboard/envelopes/new', String(50 * MiB), { hasSessionCookie: true })).toBeNull();
    expect(at('/dashboard/envelopes/new', String(50 * MiB + 1), { hasSessionCookie: true })?.status).toBe(413);
    expect(at('/dashboard/envelopes/new', String(2 * MiB))?.status).toBe(413);
  });

  it('refuses a body without a length, and a length that is not a number', () => {
    expect(at('/login', null, { transferEncoding: 'chunked' })).toEqual({ status: 411, message: 'Length Required' });
    expect(at('/login', null)).toBeNull();
    for (const bad of ['-1', '1e9', '0x10', '12 34', 'many', '', '9'.repeat(16)]) expect(at('/login', bad)?.status, bad).toBe(400);
    expect(at('/login', '0')).toBeNull();
  });
});

describe('the middleware', () => {
  const request = (path: string, init: { method?: string; length?: number | null; chunked?: boolean; session?: boolean } = {}) => {
    const headers = new Headers({ origin: 'http://localhost:3737' });
    if (init.length !== null && init.length !== undefined) headers.set('content-length', String(init.length));
    if (init.chunked) headers.set('transfer-encoding', 'chunked');
    if (init.session) headers.set('cookie', `${SESSION_COOKIE_NAME}=abc`);
    return new NextRequest(`http://localhost:3737/DocuRidge${path}`, {
      method: init.method ?? 'POST',
      headers,
      nextConfig: { basePath: '/DocuRidge' },
    });
  };

  it('refuses a 50 MB body sent anywhere but where one is expected, unread, with 413', () => {
    for (const [path, session] of [
      ['/login', false], ['/register', false], ['/form/abc', false], ['/share/abc', false], ['/api/v1/envelopes', false],
      ['/dashboard/settings', true], ['/dashboard/envelopes/e1', true], ['/dashboard/envelopes/new', false], ['/nowhere', false],
    ] as const) {
      const res = middleware(request(path, { length: 50 * MiB, session }));
      expect(res.status, path).toBe(413);
      expect(res.headers.get('x-request-id'), path).toBeTruthy();
    }
  });

  it('lets each upload path take a body up to its own limit', () => {
    expect(middleware(request('/dashboard/envelopes/new', { length: 50 * MiB, session: true })).status).toBe(200);
    expect(middleware(request(`/sign/${TOKEN}`, { length: 36 * MiB })).status).toBe(200);
    expect(middleware(request(`/sign/${TOKEN}`, { length: 36 * MiB + 1 })).status).toBe(413);
    expect(middleware(request('/dashboard/bulk-send', { length: 2 * MiB, session: true })).status).toBe(200);
    expect(middleware(request('/dashboard/bulk-send', { length: 2 * MiB + 1, session: true })).status).toBe(413);
    expect(middleware(request('/api/ai/field-suggestions', { length: 6 * MiB, session: true })).status).toBe(200);
  });

  it('lets ordinary requests through: small bodies, and no body at all', () => {
    expect(middleware(request('/login', { length: 300 })).status).toBe(200);
    expect(middleware(request('/api/v1/envelopes', { length: 20_000 })).status).toBe(200);
    expect(middleware(request('/dashboard', { method: 'GET', length: null })).status).toBe(200);
    expect(middleware(request('/dashboard/settings', { length: 280_000, session: true })).status).toBe(200);
  });

  it('refuses a body with no declared length, whatever the method', () => {
    expect(middleware(request('/login', { length: null, chunked: true })).status).toBe(411);
    expect(middleware(request(`/sign/${TOKEN}`, { length: null, chunked: true })).status).toBe(411);
    expect(middleware(request('/dashboard', { method: 'GET', length: 2 * MiB })).status).toBe(413);
  });

  it('still refuses a foreign origin on a state-changing request', () => {
    const req = request('/login', { length: 10 });
    req.headers.set('origin', 'https://evil.example');
    expect(middleware(req).status).toBe(403);
  });
});
