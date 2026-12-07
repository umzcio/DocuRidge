import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The test transform compiles JSX with the classic runtime, which the components expect in scope.
(globalThis as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  folders: [] as Array<{ id: string; name: string; parentId: string | null }>,
  folderFindMany: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
  usePathname: () => '/dashboard',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => ({ user: { id: 'u1', name: 'Ada', email: 'ada@example.com' }, orgId: 'org1', role: 'ADMIN' }),
}));
vi.mock('@/app/(auth)/logout/actions', () => ({ logoutAction: vi.fn() }));
vi.mock('@/app/dashboard/folders/actions', () => ({ createFolderAction: vi.fn() }));
vi.mock('@/components/dashboard/topbar', () => ({ TopBar: () => null }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findUnique: async () => null, findMany: async () => [] },
    envelope: { groupBy: async () => [] },
    recipient: { count: async () => 0 },
    auditEvent: { findMany: async () => [] },
    folder: { findMany: mocks.folderFindMany },
  },
}));

import DashboardLayout from './layout';
import { FOLDER_LIST_MAX } from '@/lib/folders/limits';

/** findMany over `mocks.folders` as Postgres would answer the layout's query: top-level, by name, `take` rows. */
function serveFolders({ where, take }: { where: { parentId?: null }; take?: number }) {
  const rows = mocks.folders
    .filter((f) => (where.parentId === null ? f.parentId === null : true))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, take ?? Infinity)
    .map((f) => ({ id: f.id, name: f.name, _count: { envelopes: 0 } }));
  return Promise.resolve(rows);
}

async function render(): Promise<string> {
  return renderToStaticMarkup(await DashboardLayout({ children: <p>page</p> }));
}

function folderLinks(html: string): number {
  return html.match(/href="\/dashboard\/folders\/[^"]+"/g)?.length ?? 0;
}

beforeEach(() => {
  mocks.folderFindMany.mockReset();
  mocks.folderFindMany.mockImplementation(serveFolders);
});

describe('dashboard layout: the sidebar\'s folders', () => {
  it('reads and renders a fixed number of folders for an org with far more, and links to the rest', async () => {
    mocks.folders = Array.from({ length: 5000 }, (_, i) => ({ id: `f${i}`, name: `Folder ${String(i).padStart(4, '0')}`, parentId: null }));
    const html = await render();
    expect(mocks.folderFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.folderFindMany.mock.calls[0]![0].take).toBe(FOLDER_LIST_MAX + 1);
    expect(folderLinks(html)).toBe(FOLDER_LIST_MAX);
    expect(html).toContain('Folder 0000');
    expect(html).not.toContain(`Folder ${String(FOLDER_LIST_MAX).padStart(4, '0')}`);
    expect(html).toContain('href="/dashboard/folders"');
    expect(html).toContain('All folders…');
  });

  it('lists every folder, with no link to the rest, when the org has no more than the bound', async () => {
    mocks.folders = Array.from({ length: 3 }, (_, i) => ({ id: `f${i}`, name: `Folder ${i}`, parentId: null }));
    const html = await render();
    expect(folderLinks(html)).toBe(3);
    expect(html).not.toContain('All folders…');
  });
});
