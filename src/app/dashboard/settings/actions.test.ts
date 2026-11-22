import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makePng } from '@/lib/signing/__fixtures__/images';

/**
 * Saving a default signature or initials from settings: the image is checked
 * as one posted at signing is (a worker job), so the action is held to a
 * per-user and per-org limit before anything is read from the image, and the
 * image to what a signature pad makes, from its header. The real image check
 * runs (its job in this process); the session, the limiter and the user
 * table are stand-ins.
 */
const mocks = vi.hoisted(() => ({
  session: { user: { id: 'u1' }, orgId: 'org_1', role: 'SENDER' } as { user: { id: string }; orgId: string; role: string } | null,
  counts: new Map<string, number>(),
  limits: { default_signature: 10, default_signature_org: 60 } as Record<string, number>,
  update: vi.fn(async () => ({})),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { update: mocks.update } } }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    const count = (mocks.counts.get(`${action}|${key}`) ?? 0) + 1;
    mocks.counts.set(`${action}|${key}`, count);
    return { allowed: count <= (mocks.limits[action] ?? Infinity), count, limit: mocks.limits[action], retryAfterSeconds: 30 };
  },
}));
vi.mock('@/lib/pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('@/lib/pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});
vi.mock('@/lib/signing/image-set', async (orig) => {
  const actual = await orig<typeof import('@/lib/signing/image-set')>();
  return { ...actual, checkImageSet: vi.fn(actual.checkImageSet) };
});

const { saveDefaultSignatureAction } = await import('./actions');
const { checkImageSet, forgetImageVerdicts, SAVED_SIGNATURE_MAX_PIXELS, IMAGE_SET_SMALL_PIXELS } = await import('@/lib/signing/image-set');
const { runPdfJob } = await import('@/lib/pdf-worker/runner');

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}
const save = (pngBase64: string, kind = 'SIGNATURE') => saveDefaultSignatureAction({ ok: false }, form({ kind, pngBase64, typed: '' }));
/** A distinct image each time, as a client posting new bytes on every save would send. */
let n = 0;
const signature = () => makePng({ width: 600, height: 200, tag: `s${n++}` }).toString('base64');

beforeEach(() => {
  mocks.session = { user: { id: 'u1' }, orgId: 'org_1', role: 'SENDER' };
  mocks.counts.clear();
  mocks.update.mockClear();
  vi.mocked(checkImageSet).mockClear();
  vi.mocked(runPdfJob).mockClear();
  forgetImageVerdicts();
});

describe('saveDefaultSignatureAction', () => {
  it('saves a drawn signature, checked as its caller in its organisation', async () => {
    expect(await save(signature())).toMatchObject({ ok: true });
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(checkImageSet).mock.calls[0]![2]).toEqual({ key: 'user:u1', org: 'org_1' });
  });

  it('SECURITY: refuses repeated saves by one user at its limit, before the image is checked', async () => {
    for (let i = 0; i < 10; i++) expect(await save(signature())).toMatchObject({ ok: true });
    expect(checkImageSet).toHaveBeenCalledTimes(10);
    expect(await save(signature())).toEqual({ ok: false, error: 'Too many requests. Try again shortly.' });
    expect(checkImageSet).toHaveBeenCalledTimes(10);
    // Another user of the organisation is not held to the first one's limit.
    mocks.session = { user: { id: 'u2' }, orgId: 'org_1', role: 'SENDER' };
    expect(await save(signature())).toMatchObject({ ok: true });
  });

  it('SECURITY: holds all the users of one organisation to a limit together', async () => {
    mocks.limits.default_signature_org = 3;
    try {
      for (let i = 0; i < 3; i++) {
        mocks.session = { user: { id: `u${i}` }, orgId: 'org_1', role: 'SENDER' };
        expect(await save(signature())).toMatchObject({ ok: true });
      }
      mocks.session = { user: { id: 'u9' }, orgId: 'org_1', role: 'SENDER' };
      expect(await save(signature())).toEqual({ ok: false, error: 'Too many requests. Try again shortly.' });
      expect(checkImageSet).toHaveBeenCalledTimes(3);
      // Another organisation's user is not.
      mocks.session = { user: { id: 'u9' }, orgId: 'org_2', role: 'SENDER' };
      expect(await save(signature())).toMatchObject({ ok: true });
    } finally {
      mocks.limits.default_signature_org = 60;
    }
  });

  it('SECURITY: refuses an image declaring more than a signature pad makes, from its header, so no job enters the lane for long ones', async () => {
    expect(SAVED_SIGNATURE_MAX_PIXELS).toBeLessThanOrEqual(IMAGE_SET_SMALL_PIXELS);
    const declared = makePng({ width: 2000, height: 1000 }).toString('base64');
    expect(await save(declared)).toEqual({ ok: false, error: 'Signature image too large.' });
    expect(runPdfJob).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    // A phone-sized pad posted unscaled is still accepted (and stored scaled to the box), in the short lane.
    expect(await save(makePng({ width: 1536, height: 540 }).toString('base64'))).toMatchObject({ ok: true });
    expect(vi.mocked(runPdfJob).mock.calls[0]![2]).toMatchObject({ lane: 'images', caller: 'user:u1', party: 'org_1' });
  });

  it('clearing a default, or saving a typed one, starts no job and counts against no limit', async () => {
    expect(await saveDefaultSignatureAction({ ok: false }, form({ kind: 'INITIALS', pngBase64: '', typed: 'AB' }))).toMatchObject({ ok: true });
    expect(checkImageSet).not.toHaveBeenCalled();
    expect(mocks.counts.size).toBe(0);
  });
});
