import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * SECURITY: a stamp image is read only for the recipient's own STAMP field,
 * after the recipient's `document_read` limit is counted, holding a read
 * slot until its last byte has been handed on. HEAD reads nothing.
 */

const mocks = vi.hoisted(() => ({
  loadGatedSigningSession: vi.fn(),
  documentReadLimit: vi.fn(),
  admitDocumentRead: vi.fn(),
  readSigningStamp: vi.fn(),
  isOthersStampShown: vi.fn(),
}));

vi.mock('@/lib/signing/session-gate', () => ({ loadGatedSigningSession: mocks.loadGatedSigningSession }));
vi.mock('@/lib/documents/serve', () => ({
  CANONICAL_RETRY_AFTER_SECONDS: 30,
  documentReadLimit: mocks.documentReadLimit,
  documentRefusalResponse: (r: { status: number }) => new Response('refused', { status: r.status }),
}));
vi.mock('@/lib/documents/read-gate', () => {
  class DocumentReadBusyError extends Error {}
  class DocumentReadAbortedError extends Error {}
  return { DocumentReadBusyError, DocumentReadAbortedError, admitDocumentRead: mocks.admitDocumentRead };
});
vi.mock('@/lib/signing/field-meta', () => ({ readSigningStamp: mocks.readSigningStamp }));
vi.mock('@/lib/signing/others-content', () => ({ isOthersStampShown: mocks.isOthersStampShown }));

import { GET, HEAD } from './route';
import { DocumentReadBusyError } from '@/lib/documents/read-gate';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200_000, 7)]);
const DIGEST = 'd'.repeat(64);

function slot() {
  const fns: Array<() => void> = [];
  const s = {
    released: false,
    releases: 0,
    onRelease(fn: () => void) { fns.push(fn); },
    release() {
      s.releases++;
      if (s.released) return;
      s.released = true;
      for (const fn of fns) fn();
    },
  };
  return s;
}

const req = (query: string, method = 'GET') => new NextRequest(`https://docs.example.edu/DocuRidge/sign/tok/stamp${query}`, { method });
const ctx = { params: Promise.resolve({ token: 'tok' }) };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadGatedSigningSession.mockResolvedValue({
    ok: true,
    envelope: {
      id: 'env1', orgId: 'org1',
      fields: [
        { id: 'stamp', type: 'STAMP', recipientId: 'r1' },
        { id: 'text', type: 'TEXT', recipientId: 'r1' },
      ],
    },
    recipient: { id: 'r1' },
    jti: 'j1',
  });
  mocks.documentReadLimit.mockResolvedValue(null);
  mocks.isOthersStampShown.mockResolvedValue(false);
  mocks.readSigningStamp.mockResolvedValue({ stamp: PNG.toString('base64'), digest: DIGEST });
});

describe('GET /sign/[token]/stamp', () => {
  it('serves the image, holding its read slot until the last byte is handed on', async () => {
    const s = slot();
    mocks.admitDocumentRead.mockResolvedValue(s);
    const res = await GET(req(`?field=stamp&v=${DIGEST}`), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toMatch(/max-age/);
    expect(mocks.documentReadLimit).toHaveBeenCalledWith({ key: 'sign:r1', org: 'org1' });
    expect(mocks.admitDocumentRead).toHaveBeenCalledWith('sign:r1', 'org1', expect.anything());
    expect(mocks.readSigningStamp).toHaveBeenCalledWith('env1', 'stamp');
    expect(s.released).toBe(false);
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    expect(s.released).toBe(true);
  });

  it('is not kept by the browser when the URL names another image', async () => {
    mocks.admitDocumentRead.mockResolvedValue(slot());
    const res = await GET(req('?field=stamp&v=old'), ctx);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('gives the slot back when the response is cancelled', async () => {
    const s = slot();
    mocks.admitDocumentRead.mockResolvedValue(s);
    const res = await GET(req(`?field=stamp&v=${DIGEST}`), ctx);
    await res.body!.cancel();
    expect(s.released).toBe(true);
  });

  it('past the limit, answers without reading the image or taking a slot', async () => {
    mocks.documentReadLimit.mockResolvedValue({ ok: false, status: 429, retryAfterSeconds: 10 });
    const res = await GET(req('?field=stamp'), ctx);
    expect(res.status).toBe(429);
    expect(mocks.admitDocumentRead).not.toHaveBeenCalled();
    expect(mocks.readSigningStamp).not.toHaveBeenCalled();
  });

  it('with no slot free, answers busy without reading the image', async () => {
    mocks.admitDocumentRead.mockRejectedValue(new DocumentReadBusyError());
    expect((await GET(req('?field=stamp'), ctx)).status).toBe(503);
    expect(mocks.readSigningStamp).not.toHaveBeenCalled();
  });

  it("serves a stamp the sender placed for another signer, which the page shows this one", async () => {
    mocks.admitDocumentRead.mockResolvedValue(slot());
    mocks.isOthersStampShown.mockImplementation(async (_e: string, _r: string, id: string) => id === 'theirs');
    expect((await GET(req(`?field=theirs&v=${DIGEST}`), ctx)).status).toBe(200);
    expect(mocks.isOthersStampShown).toHaveBeenCalledWith('env1', 'r1', 'theirs');
    expect(mocks.readSigningStamp).toHaveBeenCalledWith('env1', 'theirs');
  });

  it("reads nothing for a field that is not a STAMP the page shows, or a link that does not check out", async () => {
    for (const q of ['?field=text', '?field=other', '']) {
      expect((await GET(req(q), ctx)).status).toBe(404);
    }
    mocks.loadGatedSigningSession.mockResolvedValue({ ok: false, reason: 'invalid' });
    expect((await GET(req('?field=stamp'), ctx)).status).toBe(403);
    expect(mocks.documentReadLimit).not.toHaveBeenCalled();
    expect(mocks.readSigningStamp).not.toHaveBeenCalled();
  });

  it('gives the slot back when the stored value is no image', async () => {
    const s = slot();
    mocks.admitDocumentRead.mockResolvedValue(s);
    mocks.readSigningStamp.mockResolvedValue({ stamp: 'not an image', digest: DIGEST });
    expect((await GET(req('?field=stamp'), ctx)).status).toBe(404);
    expect(s.released).toBe(true);
  });
});

describe('HEAD /sign/[token]/stamp', () => {
  it('checks the link and the field, and reads nothing', async () => {
    expect((await HEAD(req('?field=stamp', 'HEAD'), ctx)).status).toBe(200);
    expect((await HEAD(req('?field=text', 'HEAD'), ctx)).status).toBe(404);
    expect(mocks.documentReadLimit).not.toHaveBeenCalled();
    expect(mocks.admitDocumentRead).not.toHaveBeenCalled();
    expect(mocks.readSigningStamp).not.toHaveBeenCalled();
  });
});
