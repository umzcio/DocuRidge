import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The test transform compiles JSX with the classic runtime, which the page expects in scope.
(globalThis as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({ findFields: vi.fn() }));

vi.mock('next/navigation', () => ({ notFound: vi.fn(), redirect: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => ({ user: { id: 'u1' }, orgId: 'org1', role: 'ADMIN' }) }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async () => ({ id: 'tpl1', title: 'Lease template', recipients: [{ id: 'r1', recipientRole: 'SIGNER' }] }),
    },
    field: { findMany: mocks.findFields },
    envelopeItem: { findMany: async () => [{ id: 'item1', title: 'Lease' }] },
  },
}));
vi.mock('./launcher', () => ({ BulkLauncherForm: () => null }));

import { _resetFieldPatternLimits } from '@/lib/fields/pattern-server';
import BulkSendLauncherPage from './page';

const P = String.raw;
const render = async () => renderToStaticMarkup(await BulkSendLauncherPage({ params: Promise.resolve({ id: 'tpl1' }) }));

beforeEach(() => {
  vi.clearAllMocks();
  _resetFieldPatternLimits();
});

describe('bulk send page: fields whose stored format rule is slow to check', () => {
  it('tells the sender once for the job, where the job is started, not once for each row', async () => {
    mocks.findFields.mockResolvedValue([
      { type: 'PHONE', page: 2, envelopeItemId: 'item1', meta: { pattern: P`^\d+[ -]?\d+[ -]?\d+[ -]?\d+$` } },
    ]);
    const html = await render();
    expect(html.match(/The format rule on the PHONE field on page 2 of &quot;Lease&quot;/g)).toHaveLength(1);
    expect(html).toContain('so a signer who enters a long value there may be refused.');
    expect(html).toContain(P`bound the rule&#x27;s repeats in the template, for example \d{1,4} in place of \d+.`);
    expect(mocks.findFields).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ envelopeId: 'tpl1', envelope: { orgId: 'org1' } }),
    }));
  });

  it('shows nothing for a template with no slow rule', async () => {
    mocks.findFields.mockResolvedValue([{ type: 'TEXT', page: 1, envelopeItemId: 'item1', meta: { pattern: P`^\d{5}$` } }]);
    expect(await render()).not.toContain('slow to check');
  });
});
