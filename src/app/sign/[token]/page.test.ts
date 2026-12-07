import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The signing page must not put anything about the envelope into the RSC
 * payload until the access code is proven server-side: no title, sender,
 * message, comments or field definitions (note text, defaults, stamp images).
 */

const mocks = vi.hoisted(() => ({
  loadSigningSession: vi.fn(),
  recordRecipientOpened: vi.fn(),
  findUser: vi.fn(),
  findComments: vi.fn(),
  checkRateLimit: vi.fn(),
  loadOutsideSources: vi.fn(),
  loadSigningFieldMeta: vi.fn(),
  fieldReadBusy: false,
  findFields: vi.fn(),
  cookieJar: new Map<string, string>(),
}));

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'user-agent': 'vitest' }),
  cookies: async () => ({
    get: (name: string) => (mocks.cookieJar.has(name) ? { name, value: mocks.cookieJar.get(name)! } : undefined),
    set: () => undefined,
  }),
}));
vi.mock('@/lib/envelopes/lifecycle', () => ({
  loadSigningSession: mocks.loadSigningSession,
  recordRecipientOpened: mocks.recordRecipientOpened,
  recordAccessCodeUnlock: vi.fn(),
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ JWS_SIGNING_TOKEN_SECRET: 'x'.repeat(48) }),
}));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: () => ({ ipAddress: '203.0.113.9', userAgent: 'vitest' }),
  getSession: async () => null,
}));
vi.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique: mocks.findUser }, envelopeComment: { findMany: mocks.findComments }, field: { findMany: mocks.findFields } },
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/envelopes/field-sources', () => ({ loadOutsideSources: mocks.loadOutsideSources }));
vi.mock('@/lib/signing/field-meta', () => {
  class FieldReadBusyError extends Error {}
  return {
    FieldReadBusyError,
    loadSigningFieldMetaForPage: async (_caller: unknown, envelopeId: string, recipientId: string) => {
      if (mocks.fieldReadBusy) throw new FieldReadBusyError();
      return mocks.loadSigningFieldMeta(envelopeId, recipientId);
    },
    // Other recipients' fields: their meta as the prisma fixture's rows carry it, without stamps.
    loadFieldMetaByIdsForPage: async (_caller: unknown, _envelopeId: string, ids: string[]) => {
      const rows = ((await mocks.findFields.mock.results.at(-1)?.value) ?? []) as Array<{ id: string; meta?: unknown; stampDigest?: string }>;
      return new Map(rows.filter((r) => ids.includes(r.id)).map((r) => [r.id, { meta: r.meta ?? null, stampDigest: r.stampDigest ?? null }]));
    },
  };
});
vi.mock('./ceremony', () => ({ SigningCeremony: function SigningCeremony() { return null; } }));
vi.mock('./access-code-gate', () => ({ AccessCodeGate: function AccessCodeGate() { return null; } }));

import * as React from 'react';
import SignPage from './page';
import { mintAccessProof } from '@/lib/signing/access-proof';
import { hashAccessCode } from '@/lib/access-code-server';
import { accessCodeCookieName } from '@/lib/access-code';

// The page relies on Next's automatic JSX runtime; vitest compiles it with the
// classic one, which expects a global React.
vi.stubGlobal('React', React);

const codeHash = hashAccessCode('K7P2QX');

const SECRET_BITS = ['Confidential Merger Agreement', 'please sign by friday', 'field-secret-1', 'NOTE-TEXT-SECRET'];

function protectedSession() {
  return {
    ok: true as const,
    envelope: {
      id: 'env1',
      createdById: 'u1',
      title: SECRET_BITS[0],
      message: SECRET_BITS[1],
      fields: [{
        id: SECRET_BITS[2], recipientId: 'r1', type: 'NOTE', page: 1, required: false, defaultValue: null,
        x: 0, y: 0, w: 1, h: 1, meta: { noteText: SECRET_BITS[3] }, attachment: null,
      }],
      items: [],
    },
    recipient: {
      id: 'r1', email: 'alice@example.com', name: 'Alice', recipientRole: 'SIGNER',
      accessCodeHash: codeHash, consentGivenAt: null,
    },
    jti: 'jti-1',
  };
}

/** Serialise a React element tree (props only) so we can grep it like an RSC payload. */
function serialise(node: unknown): string {
  return JSON.stringify(node, (_k, v) => (typeof v === 'function' ? `fn:${v.name}` : v)) ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cookieJar.clear();
  mocks.loadSigningSession.mockResolvedValue(protectedSession());
  mocks.findUser.mockResolvedValue({ name: 'Sender Person', email: 'sender@example.com' });
  mocks.findComments.mockResolvedValue([]);
  mocks.recordRecipientOpened.mockResolvedValue(true);
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 30, retryAfterSeconds: 60 });
  mocks.loadOutsideSources.mockResolvedValue({});
  mocks.fieldReadBusy = false;
  // Each field's meta as the session's fixture gives it, without stamps.
  mocks.loadSigningFieldMeta.mockImplementation(async () => {
    const s = await mocks.loadSigningSession.mock.results.at(-1)?.value;
    const fields = (s?.envelope?.fields ?? []) as Array<{ id: string; meta?: unknown; stampDigest?: string }>;
    return new Map(fields.map((f) => [f.id, { meta: f.meta ?? null, stampDigest: f.stampDigest ?? null }]));
  });
  mocks.findFields.mockResolvedValue([]);
});

describe('sign page with an access-code-protected recipient', () => {
  it('without a proof renders only the gate and leaks no envelope data', async () => {
    const tree = await SignPage({ params: Promise.resolve({ token: 'tok' }) });
    const out = serialise(tree);
    expect(out).toContain('fn:AccessCodeGate');
    expect(out).not.toContain('fn:SigningCeremony');
    for (const bit of SECRET_BITS) expect(out).not.toContain(bit);
    expect(out).not.toContain('sender@example.com');
    // Nothing else is read or recorded for an unproven visitor.
    expect(mocks.findUser).not.toHaveBeenCalled();
    expect(mocks.findComments).not.toHaveBeenCalled();
    expect(mocks.recordRecipientOpened).not.toHaveBeenCalled();
  });

  it('with a valid proof renders the ceremony', async () => {
    const { token } = await mintAccessProof({ envelopeId: 'env1', recipientId: 'r1', jti: 'jti-1', accessCodeHash: codeHash });
    mocks.cookieJar.set(accessCodeCookieName('r1'), token);
    const out = serialise(await SignPage({ params: Promise.resolve({ token: 'tok' }) }));
    expect(out).toContain('fn:SigningCeremony');
    expect(out).toContain(SECRET_BITS[0]);
    expect(mocks.recordRecipientOpened).toHaveBeenCalledOnce();
  });
});

describe('sign page with several documents', () => {
  it('hands the ceremony every document, and each field the document it sits on', async () => {
    const s = protectedSession();
    mocks.loadSigningSession.mockResolvedValue({
      ...s,
      envelope: {
        ...s.envelope,
        fields: [
          { ...s.envelope.fields[0], id: 'f-a', envelopeItemId: 'item-a' },
          { ...s.envelope.fields[0], id: 'f-b', envelopeItemId: 'item-b' },
        ],
        items: [
          { id: 'item-a', title: 'Offer letter.pdf' },
          { id: 'item-b', title: 'Non-compete.pdf' },
        ],
      },
      recipient: { ...s.recipient, accessCodeHash: null },
    });
    const tree = (await SignPage({ params: Promise.resolve({ token: 'tok' }) })) as React.ReactElement<{
      children: React.ReactElement<{ documents: unknown; fields: Array<{ id: string; itemId: string }> }>;
    }>;
    const ceremony = tree.props.children.props;
    expect(ceremony.documents).toEqual([
      { id: 'item-a', title: 'Offer letter.pdf' },
      { id: 'item-b', title: 'Non-compete.pdf' },
    ]);
    expect(ceremony.fields.map((f) => [f.id, f.itemId])).toEqual([['f-a', 'item-a'], ['f-b', 'item-b']]);
  });
});

describe('sign page loads, per recipient', () => {
  const openSession = () => {
    const s = protectedSession();
    return { ...s, recipient: { ...s.recipient, accessCodeHash: null } };
  };

  it('counts each load against the recipient and renders the ceremony while under the limit', async () => {
    mocks.loadSigningSession.mockResolvedValue(openSession());
    const out = serialise(await SignPage({ params: Promise.resolve({ token: 'tok' }) }));
    expect(out).toContain('fn:SigningCeremony');
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('sign:r1', 'signing_page');
    expect(mocks.loadOutsideSources).toHaveBeenCalledOnce();
  });

  it('SECURITY: past the limit, records nothing and works out no outside sources', async () => {
    mocks.loadSigningSession.mockResolvedValue(openSession());
    mocks.checkRateLimit.mockResolvedValue({ allowed: false, count: 31, limit: 30, retryAfterSeconds: 12 });
    const out = serialise(await SignPage({ params: Promise.resolve({ token: 'tok' }) }));
    expect(out).toContain('rate_limited');
    expect(out).not.toContain('fn:SigningCeremony');
    for (const bit of SECRET_BITS) expect(out).not.toContain(bit);
    expect(mocks.loadOutsideSources).not.toHaveBeenCalled();
    expect(mocks.recordRecipientOpened).not.toHaveBeenCalled();
    expect(mocks.findComments).not.toHaveBeenCalled();
  });

  it('does not count a link that is refused, or one still behind its access code', async () => {
    mocks.loadSigningSession.mockResolvedValue({ ok: false, reason: 'consumed' });
    await SignPage({ params: Promise.resolve({ token: 'tok' }) });
    mocks.loadSigningSession.mockResolvedValue(protectedSession());
    await SignPage({ params: Promise.resolve({ token: 'tok' }) });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });
});

describe('SECURITY: sign page and stamp images', () => {
  const sessionWithStamps = (digests: Array<string | undefined>) => {
    const s = protectedSession();
    return {
      ...s,
      envelope: {
        ...s.envelope,
        orgId: 'org1',
        fields: digests.map((d, i) => ({
          ...s.envelope.fields[0], id: `f${i}`, type: 'STAMP', meta: { charLimit: 7 }, stampDigest: d,
        })),
      },
      recipient: { ...s.recipient, accessCodeHash: null },
    };
  };
  type Ceremony = { fields: Array<{ id: string; stampSrc?: string; charLimit?: number }> };
  const ceremonyOf = (tree: unknown) =>
    (tree as React.ReactElement<{ children: React.ReactElement<Ceremony> }>).props.children.props;

  it('shows each distinct stamp by one URL, however many fields show it, with no image bytes in the page', async () => {
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    mocks.loadSigningSession.mockResolvedValue(sessionWithStamps([a, a, a, b, undefined]));
    const tree = await SignPage({ params: Promise.resolve({ token: 'tok' }) });
    const { fields } = ceremonyOf(tree);
    const urlA = `/DocuRidge/sign/tok/stamp?field=f0&v=${a}`;
    expect(fields.map((f) => f.stampSrc)).toEqual([urlA, urlA, urlA, `/DocuRidge/sign/tok/stamp?field=f3&v=${b}`, undefined]);
    // The rest of each field's meta still reaches the ceremony.
    expect(fields.every((f) => f.charLimit === 7)).toBe(true);
    expect(serialise(tree)).not.toContain('data:image');
    expect(mocks.loadSigningFieldMeta).toHaveBeenCalledWith('env1', 'r1');
  });

  it('past the per-recipient limit, reads no field meta', async () => {
    mocks.loadSigningSession.mockResolvedValue(sessionWithStamps(['a'.repeat(64)]));
    mocks.checkRateLimit.mockResolvedValue({ allowed: false, count: 31, limit: 30, retryAfterSeconds: 12 });
    await SignPage({ params: Promise.resolve({ token: 'tok' }) });
    expect(mocks.loadSigningFieldMeta).not.toHaveBeenCalled();
  });

  it('with no read slot free, says so and records nothing', async () => {
    mocks.loadSigningSession.mockResolvedValue(sessionWithStamps(['a'.repeat(64)]));
    mocks.fieldReadBusy = true;
    const out = serialise(await SignPage({ params: Promise.resolve({ token: 'tok' }) }));
    expect(out).toContain('busy');
    expect(out).not.toContain('fn:SigningCeremony');
    expect(mocks.recordRecipientOpened).not.toHaveBeenCalled();
  });

  it("shows other signers' stamps by the same URLs, never inline", async () => {
    const a = 'a'.repeat(64);
    const c = 'c'.repeat(64);
    mocks.loadSigningSession.mockResolvedValue(sessionWithStamps([a]));
    const box = { page: 1, envelopeItemId: 'item-a', x: 0.1, y: 0.2, w: 0.3, h: 0.04, defaultValue: null, recipient: { meta: null } };
    mocks.findFields.mockResolvedValue([
      { ...box, id: 'theirs-a', type: 'STAMP', meta: {}, stampDigest: a },
      { ...box, id: 'theirs-c', type: 'STAMP', meta: {}, stampDigest: c },
      { ...box, id: 'theirs-none', type: 'STAMP', meta: {} },
    ]);
    const tree = await SignPage({ params: Promise.resolve({ token: 'tok' }) });
    const { othersContent } = (tree as React.ReactElement<{ children: React.ReactElement<{ othersContent: Array<{ id: string; stampSrc?: string }> }> }>).props.children.props;
    expect(othersContent.map((o) => [o.id, o.stampSrc])).toEqual([
      // The same image as one of this signer's own: the same URL.
      ['theirs-a', `/DocuRidge/sign/tok/stamp?field=f0&v=${a}`],
      ['theirs-c', `/DocuRidge/sign/tok/stamp?field=theirs-c&v=${c}`],
      ['theirs-none', undefined],
    ]);
    expect(serialise(tree)).not.toContain('data:image');
    // Their meta is read without stamps: the prisma query asks for none.
    expect(mocks.findFields.mock.calls[0]![0].select.meta).toBeUndefined();
  });
});

describe('SECURITY: the signing page shows what the seal will draw on its pages', () => {
  const box = { page: 1, envelopeItemId: 'item-a', x: 0.1, y: 0.2, w: 0.3, h: 0.04 };
  const other = (o: Record<string, unknown>) => ({ ...box, defaultValue: null, meta: null, recipient: { meta: null }, ...o });

  it("hands the ceremony the sender's notes, stamps, lines and locked text placed for other signers, and its own notes line for line", async () => {
    const s = protectedSession();
    mocks.loadSigningSession.mockResolvedValue({
      ...s,
      envelope: { ...s.envelope, fields: [{ ...s.envelope.fields[0], meta: { noteText: 'Pay on time.\n\n  Or else.  ' } }] },
      recipient: { ...s.recipient, accessCodeHash: null },
    });
    mocks.findFields.mockResolvedValue([
      other({ id: 'n', type: 'NOTE', meta: { noteText: 'Clause 5 is void.\nNo refunds.' } }),
      other({ id: 'l', type: 'LINE' }),
      other({ id: 't', type: 'TEXT', defaultValue: 'Buyer owes USD 9,000,000', meta: { readOnly: true } }),
      other({ id: 'c', type: 'NOTE', meta: { noteText: 'Maybe', condition: { whenFieldId: 'x', equals: 'y' } } }),
      // Values a signer types are theirs, not the sender's content: not handed over.
      other({ id: 'typed', type: 'TEXT', defaultValue: 'suggested' }),
    ]);
    const tree = (await SignPage({ params: Promise.resolve({ token: 'tok' }) })) as React.ReactElement<{
      children: React.ReactElement<{ fields: Array<{ id: string; noteLines?: string[] }>; othersContent: Array<Record<string, unknown>> }>;
    }>;
    const ceremony = tree.props.children.props;
    expect(ceremony.fields[0]!.noteLines).toEqual(['Pay on time.', 'Or else.']);
    expect(ceremony.othersContent.map((c) => [c.id, c.lines, c.conditional])).toEqual([
      ['n', ['Clause 5 is void.', 'No refunds.'], false],
      ['l', undefined, false],
      ['t', ['Buyer owes USD 9,000,000'], false],
      ['c', ['Maybe'], true],
    ]);
    // Only other recipients who sign and were not skipped.
    const where = mocks.findFields.mock.calls[0]![0].where;
    expect(where.recipientId).toEqual({ not: 'r1' });
    expect(where.recipient.signingStatus).toEqual({ not: 'SKIPPED' });
    expect(where.recipient.recipientRole.in).not.toContain('CC');
  });
});
