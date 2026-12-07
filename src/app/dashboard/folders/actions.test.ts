import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  allowed: true,
  rateKeys: [] as Array<[string, string]>,
  create: vi.fn(),
  picker: vi.fn(),
  role: 'SENDER',
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => ({ user: { id: 'u1' }, orgId: 'org1', role: mocks.role }) }));
vi.mock('@/lib/prisma', () => ({ prisma: { folder: { findFirst: async () => ({ id: 'parent' }) } } }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    mocks.rateKeys.push([key, action]);
    return { allowed: mocks.allowed, count: 21, limit: 20, retryAfterSeconds: 30 };
  },
}));
vi.mock('@/lib/folders/service', () => ({ createFolderWithinLimit: mocks.create, pickerFolders: mocks.picker }));

import { createFolderAction, searchFoldersAction } from './actions';

function named(name: string): FormData {
  const fd = new FormData();
  fd.set('name', name);
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.allowed = true;
  mocks.rateKeys = [];
  mocks.role = 'SENDER';
  delete process.env.FOLDER_MAX_PER_ORG;
  mocks.create.mockResolvedValue({ id: 'f1', name: 'Leases' });
});

describe('createFolderAction', () => {
  it('creates through the per-org cap, counted against the user\'s folder_create limit', async () => {
    const state = await createFolderAction({ ok: false }, named('Leases'));
    expect(state).toEqual({ ok: true, folderId: 'f1', success: '"Leases" created.' });
    expect(mocks.rateKeys).toEqual([['folder:org1:u1', 'folder_create']]);
    expect(mocks.create).toHaveBeenCalledWith({ orgId: 'org1', parentId: null, name: 'Leases', createdById: 'u1' });
  });

  it('is refused at the org\'s cap, and says what to do', async () => {
    process.env.FOLDER_MAX_PER_ORG = '500';
    mocks.create.mockResolvedValue(null);
    const state = await createFolderAction({ ok: false }, named('One more'));
    expect(state).toEqual({
      ok: false,
      error: 'Your organisation has 500 folders, as many as it can have. Delete one you no longer use, then try again.',
    });
  });

  it('past the user\'s rate limit, is refused before anything is read or written', async () => {
    mocks.allowed = false;
    const state = await createFolderAction({ ok: false }, named('Leases'));
    expect(state).toEqual({ ok: false, error: 'Too many folders created in a short time. Wait a minute, then try again.' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('a VIEWER is refused before the rate limit is counted', async () => {
    mocks.role = 'VIEWER';
    const state = await createFolderAction({ ok: false }, named('Leases'));
    expect(state.ok).toBe(false);
    expect(mocks.rateKeys).toEqual([]);
  });
});

describe('searchFoldersAction', () => {
  it('searches the caller\'s org only', async () => {
    mocks.picker.mockResolvedValue({ folders: [{ id: 'f9', name: 'Leases 2026' }], more: false });
    expect(await searchFoldersAction('lease')).toEqual({ folders: [{ id: 'f9', name: 'Leases 2026' }], more: false });
    expect(mocks.picker).toHaveBeenCalledWith('org1', { search: 'lease' });
  });
});
