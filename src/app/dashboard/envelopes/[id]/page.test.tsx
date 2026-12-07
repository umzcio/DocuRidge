import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The test transform compiles JSX with the classic runtime, which the page expects in scope.
(globalThis as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  envelope: null as unknown as Record<string, unknown>,
  findFields: vi.fn(),
  session: { user: { id: 'u1', email: 'sender@example.com' }, orgId: 'org1', role: 'ADMIN' as 'ADMIN' | 'SENDER' | 'VIEWER' },
}));

vi.mock('next/navigation', () => ({ notFound: vi.fn(), redirect: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/envelopes/service', () => ({ getEnvelopeForOwner: async () => mocks.envelope }));
vi.mock('@/lib/envelopes/lifecycle', () => ({ expireEnvelope: vi.fn() }));
vi.mock('@/lib/envelopes/resend-links', () => ({ lastResend: () => null }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    field: { findMany: mocks.findFields },
    envelopeItem: { findMany: async () => [{ id: 'item1', title: 'Lease' }] },
    auditEvent: { findMany: async () => [] },
    sealedDocument: { findUnique: async () => null },
    user: { findUnique: async () => ({ name: 'Sender', email: 'sender@example.com' }), findMany: async () => [] },
    folder: { findMany: async () => [] },
    envelopeComment: { findMany: async () => [] },
    orgSigningKey: { findFirst: async () => null },
  },
}));
// The page's buttons and panels are client components with server actions
// behind them; none is what this test is about.
vi.mock('./void-button', () => ({ VoidEnvelopeButton: () => null }));
vi.mock('./correct-button', () => ({ CorrectButton: () => null }));
vi.mock('./certificate-button', () => ({ CertificateButton: () => null }));
vi.mock('./correction', () => ({ canCorrectEnvelope: () => false, needsSealRetry: () => false, sealRecovery: () => null }));
vi.mock('./retry-seal-button', () => ({ RetrySealButton: () => null }));
vi.mock('./save-template-button', () => ({ SaveAsTemplateButton: () => null }));
vi.mock('./send-reminder-button', () => ({ SendReminderButton: () => <i>[send reminder]</i> }));
vi.mock('./resend-links-button', () => ({ ResendLinksButton: () => null }));
vi.mock('../sign-now-button', () => ({ SignNowButton: () => null }));
vi.mock('./clone-button', () => ({ CloneButton: () => null }));
vi.mock('./forward-button', () => ({ ForwardButton: () => null }));
vi.mock('./folder-picker', () => ({ FolderPicker: () => null }));
vi.mock('./comments-panel', () => ({ CommentsPanel: () => null }));
vi.mock('./document-preview', () => ({ DocumentPreview: () => null }));

import { _resetFieldPatternLimits } from '@/lib/fields/pattern-server';
import EnvelopeDetailPage from './page';

const P = String.raw;
const SLOW_PHONE = P`^\d+[ -]?\d+[ -]?\d+[ -]?\d+$`;

async function render(status: string, overrides: Record<string, unknown> = {}): Promise<string> {
  mocks.envelope = {
    id: 'env1', orgId: 'org1', createdById: 'u1', title: 'Lease', status, type: 'DOCUMENT',
    routingMode: 'PARALLEL', expiresAt: null, voidReason: null, folderId: null, message: null,
    createdAt: new Date('2026-01-02T00:00:00Z'), sentAt: new Date('2026-01-02T00:00:00Z'), completedAt: null,
    items: [{ id: 'item1', title: 'Lease', pageCount: 3, documentFile: { canonicalRefusal: null } }],
    recipients: [],
    meta: null,
    ...overrides,
  };
  return renderToStaticMarkup(
    await EnvelopeDetailPage({ params: Promise.resolve({ id: 'env1' }), searchParams: Promise.resolve({}) }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetFieldPatternLimits();
  mocks.session = { user: { id: 'u1', email: 'sender@example.com' }, orgId: 'org1', role: 'ADMIN' };
  mocks.findFields.mockResolvedValue([]);
});

// Where the builder's Save/Send, a clone and template use all bring the
// sender: the notice is worked out from the envelope's own fields, so it is
// there after each of them, with nothing passed along by the request.
describe('envelope page: fields whose stored format rule is slow to check', () => {
  it('tells the sender of a sent envelope which field, and to void and send again with the rule bounded', async () => {
    mocks.findFields.mockResolvedValue([
      { type: 'PHONE', page: 2, envelopeItemId: 'item1', meta: { pattern: SLOW_PHONE } },
      { type: 'TEXT', page: 1, envelopeItemId: 'item1', meta: { pattern: P`^\d{5}$` } },
    ]);
    const html = await render('IN_PROGRESS');
    expect(html).toContain('A format rule on this document is slow to check.');
    expect(html).toContain('The format rule on the PHONE field on page 2 of &quot;Lease&quot;');
    expect(html).toContain('so a signer who enters a long value there may be refused.');
    expect(html).toContain(P`void this envelope and send it again with the rule&#x27;s repeats bounded, for example \d{1,4} in place of \d+.`);
    expect(html.match(/The format rule on/g)).toHaveLength(1);
  });

  it('tells the sender of a draft (a clone, before it is sent) to fix the rule before sending', async () => {
    mocks.findFields.mockResolvedValue([{ type: 'PHONE', page: 2, envelopeItemId: 'item1', meta: { pattern: SLOW_PHONE } }]);
    expect(await render('DRAFT')).toContain(P`To fix it before sending, bound the rule&#x27;s repeats, for example \d{1,4} in place of \d+.`);
  });

  it('shows nothing when no rule is slow, or when the envelope can no longer be signed', async () => {
    mocks.findFields.mockResolvedValue([{ type: 'TEXT', page: 1, envelopeItemId: 'item1', meta: { pattern: P`^\d{5}$` } }]);
    expect(await render('SENT')).not.toContain('slow to check');
    mocks.findFields.mockClear();
    mocks.findFields.mockResolvedValue([{ type: 'PHONE', page: 2, envelopeItemId: 'item1', meta: { pattern: SLOW_PHONE } }]);
    expect(await render('COMPLETED')).not.toContain('slow to check');
    expect(await render('VOIDED')).not.toContain('slow to check');
    expect(mocks.findFields).not.toHaveBeenCalled();
  });
});

describe('envelope page: Send reminder is offered only to those the action allows', () => {
  const pendingSigner = {
    id: 'r1', name: 'Ada', email: 'ada@example.com', recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED',
    signingOrder: 1, sendStatus: 'SENT', signedAt: null, declineReason: null,
  };
  const asUser = (id: string, role: 'ADMIN' | 'SENDER' | 'VIEWER') => {
    mocks.session = { user: { id, email: `${id}@example.com` }, orgId: 'org1', role };
  };

  it('offers it to the envelope\'s creator and to an ADMIN of its org', async () => {
    asUser('u1', 'SENDER');
    expect(await render('IN_PROGRESS', { recipients: [pendingSigner] })).toContain('[send reminder]');
    asUser('u_admin', 'ADMIN');
    expect(await render('IN_PROGRESS', { recipients: [pendingSigner] })).toContain('[send reminder]');
  });

  it('SECURITY: does not offer it to a SENDER who did not create the envelope, or to a VIEWER', async () => {
    asUser('u_colleague', 'SENDER');
    const html = await render('IN_PROGRESS', { recipients: [{ ...pendingSigner, sendStatus: 'FAILED' }] });
    expect(html).not.toContain('[send reminder]');
    // Nor does the failed-delivery notice tell them to use it.
    expect(html).not.toContain('use Send reminder');
    expect(html).toContain('Ask the sender or an administrator to send a reminder.');
    asUser('u_viewer', 'VIEWER');
    expect(await render('IN_PROGRESS', { recipients: [pendingSigner] })).not.toContain('[send reminder]');
  });
});
