import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The signing actions' text inputs are held to ceilings of their own before
 * anything reads them, and a submission's `fieldValues` is parsed only for a
 * caller whose link checks out, and only up to what that recipient's own
 * fields can carry. The signing page's path admits a large body on the shape
 * of its token alone, so none of this may depend on the body limit.
 */

const mocks = vi.hoisted(() => ({
  loadSigningSession: vi.fn(),
  completeRecipientSigning: vi.fn(),
  declineEnvelope: vi.fn(),
  reassignRecipient: vi.fn(),
  recordConsent: vi.fn(),
  addComment: vi.fn(),
  stageRecipientAttachment: vi.fn(),
  ensureCanonicalDocument: vi.fn(),
  CanonicalRefusedError: class CanonicalRefusedError extends Error {},
  CanonicalUnavailableError: class CanonicalUnavailableError extends Error {},
  AttachmentValidationError: class AttachmentValidationError extends Error {},
}));

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'user-agent': 'vitest' }),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('@/lib/envelopes/lifecycle', () => ({
  loadSigningSession: mocks.loadSigningSession,
  recordConsent: mocks.recordConsent,
  recordAccessCodeUnlock: vi.fn(),
  completeRecipientSigning: mocks.completeRecipientSigning,
  attachRecipientFile: vi.fn(),
  declineEnvelope: mocks.declineEnvelope,
  reassignRecipient: mocks.reassignRecipient,
  RecipientChangedError: class RecipientChangedError extends Error {},
}));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: () => ({ ipAddress: '203.0.113.9', userAgent: 'vitest' }),
  getSession: async () => null,
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: async () => ({ allowed: true, count: 1 }) }));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/storage', () => ({
  stageRecipientAttachment: mocks.stageRecipientAttachment,
  AttachmentValidationError: mocks.AttachmentValidationError,
  CanonicalUnavailableError: mocks.CanonicalUnavailableError,
  CanonicalIntegrityError: class extends mocks.CanonicalUnavailableError {},
  readCanonicalPdf: vi.fn(),
}));
vi.mock('@/lib/pdf/canonical-source', () => ({
  ensureCanonicalDocument: mocks.ensureCanonicalDocument,
  CanonicalRefusedError: mocks.CanonicalRefusedError,
}));
vi.mock('@/lib/mail', () => ({ mayMailRecipient: () => true }));
vi.mock('@/lib/comments/service', () => ({ addComment: mocks.addComment }));

import {
  addCommentRecipientAction,
  consentAction,
  declineAction,
  reassignAction,
  submitSigningAction,
  uploadAttachmentAction,
  verifyRecipientAccessCodeAction,
} from './actions';
import { fieldValuesAbsoluteMaxLength, fieldValuesMaxLength, SIGNING_TOKEN_MAX_LENGTH } from '@/lib/signing/form-input';

function form(values: Record<string, string | File | undefined>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) if (v !== undefined) fd.set(k, v);
  return fd;
}

const MiB = 1024 * 1024;
const ownFields = [
  { id: 'cmfieldtext000000000000001', type: 'TEXT', recipientId: 'r1' },
  { id: 'cmfielddraw000000000000001', type: 'DRAWING', recipientId: 'r1' },
];
const liveSession = {
  ok: true,
  envelope: { id: 'env1', orgId: 'org1', fields: ownFields, items: [{ id: 'i1', documentFileId: 'df1' }] },
  recipient: { id: 'r1', email: 'alice@example.com', name: 'Alice', consentGivenAt: new Date() },
  jti: 'j1',
};

/** The calls JSON.parse got with a string at least `min` long. */
let parseSpy: ReturnType<typeof vi.spyOn>;
const bigParses = (min: number) => parseSpy.mock.calls.filter((c) => typeof c[0] === 'string' && (c[0] as string).length >= min);

/** `n` entries of short keys and non-string values: the costliest shape per byte. */
function manyEntries(n: number): string {
  const parts = new Array<string>(n);
  for (let i = 0; i < n; i++) parts[i] = `"${i.toString(36)}":0`;
  return `{${parts.join(',')}}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadSigningSession.mockResolvedValue(liveSession);
  mocks.ensureCanonicalDocument.mockImplementation(async (id: string) => ({ documentFileId: id }));
  mocks.completeRecipientSigning.mockResolvedValue({ envelopeStatus: 'IN_PROGRESS' });
  parseSpy = vi.spyOn(JSON, 'parse');
});
afterEach(() => parseSpy.mockRestore());

describe('submitSigningAction: fieldValues', () => {
  const submit = (fieldValues: string, extra: Record<string, string> = {}) =>
    submitSigningAction({ ok: false }, form({ token: 't', fieldValues, typedSignature: 'Alice', ...extra }));

  it('answers a link that does not check out without parsing a multi-megabyte fieldValues', async () => {
    mocks.loadSigningSession.mockResolvedValue({ ok: false, reason: 'invalid' });
    const entries = manyEntries(400_000);
    expect(entries.length).toBeGreaterThan(3 * MiB);
    expect(await submit(entries)).toEqual({ ok: false, error: 'Signing session is no longer valid.' });
    // Nested as deep as the text allows: not parsed either.
    const deep = `${'['.repeat(2 * MiB)}${']'.repeat(2 * MiB)}`;
    expect(await submit(deep)).toEqual({ ok: false, error: 'Signing session is no longer valid.' });
    expect(bigParses(MiB)).toHaveLength(0);
    expect(mocks.completeRecipientSigning).not.toHaveBeenCalled();
  });

  it('does the same work for an invalid link whatever the number of entries or the depth', async () => {
    mocks.loadSigningSession.mockResolvedValue({ ok: false, reason: 'invalid' });
    for (const body of [manyEntries(10), manyEntries(300_000), '['.repeat(MiB)]) {
      expect(await submit(body)).toEqual({ ok: false, error: 'Signing session is no longer valid.' });
    }
    // The session was asked once per request, and the posted text never parsed.
    expect(mocks.loadSigningSession).toHaveBeenCalledTimes(3);
    expect(bigParses(64)).toHaveLength(0);
  });

  it('refuses fieldValues over the absolute ceiling before the link is even checked', async () => {
    const over = 'x'.repeat(fieldValuesAbsoluteMaxLength() + 1);
    expect(await submit(over)).toEqual({
      ok: false,
      error: 'Your signature and drawings are too large to submit together. Clear the largest drawings and draw them again, smaller, then submit again.',
    });
    expect(mocks.loadSigningSession).not.toHaveBeenCalled();
    expect(bigParses(MiB)).toHaveLength(0);
  });

  it("refuses, unparsed, more than the recipient's own fields can carry", async () => {
    const cap = fieldValuesMaxLength(ownFields);
    // Well under the absolute ceiling, well over this recipient's.
    const entries = manyEntries(Math.ceil(cap / 6));
    expect(entries.length).toBeGreaterThan(cap);
    const res = await submit(entries);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/too large|larger than/i);
    expect(bigParses(cap)).toHaveLength(0);
    expect(mocks.completeRecipientSigning).not.toHaveBeenCalled();
  });

  it('refuses a value that is not text, and a record that is not an object', async () => {
    for (const body of [`{"${ownFields[0]!.id}":0}`, '[]', 'null', '"x"', '{']) {
      expect(await submit(body)).toEqual({ ok: false, error: 'Invalid submission.' });
    }
    expect(mocks.completeRecipientSigning).not.toHaveBeenCalled();
  });

  it('accepts the longest text value a field takes, written as JSON', async () => {
    const value = 'é\n'.repeat(5_000);
    const res = await submit(JSON.stringify({ [ownFields[0]!.id]: value }));
    expect(res).toMatchObject({ ok: true });
    expect(mocks.completeRecipientSigning).toHaveBeenCalledWith(
      expect.objectContaining({ fieldValues: { [ownFields[0]!.id]: value } }),
    );
  });
});

describe('every signing action holds its text inputs to a ceiling before reading them', () => {
  const huge = 'a'.repeat(8 * MiB);
  const longToken = 'e'.repeat(SIGNING_TOKEN_MAX_LENGTH + 1);

  it('submitSigningAction: each scalar field', async () => {
    const base = { token: 't', fieldValues: '{}', typedSignature: 'Alice' };
    for (const extra of [
      { token: longToken },
      { typedSignature: huge },
      { typedInitials: huge },
      { signatureFont: huge },
      { initialsFont: huge },
      { timeZone: huge },
      { signatureImagePngBase64: 'A'.repeat(4 * MiB) },
      { initialsImagePngBase64: 'A'.repeat(4 * MiB) },
    ]) {
      expect(await submitSigningAction({ ok: false }, form({ ...base, ...extra }))).toEqual({ ok: false, error: 'Invalid submission.' });
    }
    expect(mocks.loadSigningSession).not.toHaveBeenCalled();
  });

  it('consent, decline, comment, access code, upload and reassign', async () => {
    expect((await consentAction({ ok: false }, form({ token: longToken }))).ok).toBe(false);
    expect((await declineAction({ ok: false }, form({ token: 't', reason: huge }))).ok).toBe(false);
    expect((await declineAction({ ok: false }, form({ token: longToken }))).ok).toBe(false);
    expect((await addCommentRecipientAction({ ok: false }, form({ token: 't', body: huge }))).ok).toBe(false);
    expect((await verifyRecipientAccessCodeAction({ ok: false }, form({ token: 't', code: huge }))).ok).toBe(false);
    expect((await verifyRecipientAccessCodeAction({ ok: false }, form({ token: longToken, code: 'K7P2QX' }))).ok).toBe(false);
    const file = new File([new Uint8Array([1])], 'a.pdf', { type: 'application/pdf' });
    expect((await uploadAttachmentAction({ ok: false }, form({ token: 't', fieldId: huge, file }))).ok).toBe(false);
    expect((await uploadAttachmentAction({ ok: false }, form({ token: longToken, fieldId: 'f', file }))).ok).toBe(false);
    for (const extra of [{ newName: huge }, { reason: huge }, { token: longToken }]) {
      const res = await reassignAction({ ok: false }, form({ token: 't', newEmail: 'bob@example.com', newName: 'Bob', ...extra }));
      expect(res.ok).toBe(false);
    }
    expect(mocks.loadSigningSession).not.toHaveBeenCalled();
    expect(mocks.declineEnvelope).not.toHaveBeenCalled();
    expect(mocks.addComment).not.toHaveBeenCalled();
    expect(mocks.reassignRecipient).not.toHaveBeenCalled();
  });

  it('still takes ordinary input', async () => {
    expect(await consentAction({ ok: false }, form({ token: 't' }))).toMatchObject({ ok: false });
    expect(mocks.loadSigningSession).toHaveBeenCalledTimes(1);
    mocks.recordConsent.mockResolvedValue(true);
    expect(await consentAction({ ok: false }, form({ token: 't' }))).toMatchObject({ ok: true });
    expect(await declineAction({ ok: false }, form({ token: 't', reason: 'Not mine' }))).toMatchObject({ ok: true });
    expect(await addCommentRecipientAction({ ok: false }, form({ token: 't', body: 'A question' }))).toMatchObject({ ok: true });
  });
});
