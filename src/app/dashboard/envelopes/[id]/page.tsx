import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { can } from '@/lib/authz/can';
import { prisma } from '@/lib/prisma';
import { pickerFolders } from '@/lib/folders/service';
import { getOrgKeyOnVolume } from '@/lib/crypto/org-key';
import { getOrgPqKeyOnVolume } from '@/lib/crypto/org-pq-key';
import { labelledFingerprint } from '@/lib/crypto/ml-dsa';
import { getEnvelopeForOwner } from '@/lib/envelopes/service';
import { expireEnvelope } from '@/lib/envelopes/lifecycle';
import { Banner } from '@/components/ui/banner';
import { SlowPatternWarnings } from '@/components/dashboard/slow-pattern-warnings';
import { storedPatternWarnings } from '@/lib/envelopes/pattern-warnings';
import { VoidEnvelopeButton } from './void-button';
import { CorrectButton } from './correct-button';
import { CertificateButton } from './certificate-button';
import { canCorrectEnvelope, needsSealRetry, sealRecovery } from './correction';
import { RetrySealButton } from './retry-seal-button';
import { SaveAsTemplateButton } from './save-template-button';
import { SendReminderButton } from './send-reminder-button';
import { ResendLinksButton } from './resend-links-button';
import { loadLastResend } from '@/lib/envelopes/resend-links';
import { ACTIVITY_PAGE_SIZE, activityCursor, activityPage, findLastSealFailure, latestEventHash } from './audit-reads';
import { SignNowButton } from '../sign-now-button';
import { CloneButton } from './clone-button';
import { ForwardButton } from './forward-button';
import { FolderPicker } from './folder-picker';
import { CommentsPanel } from './comments-panel';
import { DocumentPreview } from './document-preview';
import { LocalTime } from '@/components/ui/local-time';
import { FORWARDS_MAX } from '@/lib/audit/chain-budget';
import { mayRevokeShare } from '@/lib/share/revoke';
import { RevokeShareButton } from './revoke-share-button';

export const dynamic = 'force-dynamic';

type Tab = 'document' | 'activity' | 'audit';

export default async function EnvelopeDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; before?: string }>;
}) {
  const session = await getSession();
  if (!session) redirect('/login');
  const { id } = await params;
  const sp = await searchParams;
  const activeTab: Tab =
    sp.tab === 'audit' ? 'audit' : sp.tab === 'activity' ? 'activity' : 'document';
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  const loaded = await getEnvelopeForOwner(ctx, id);
  if (!loaded) notFound();
  const awaitingPastDeadline = (loaded.status === 'SENT' || loaded.status === 'IN_PROGRESS')
    && !!loaded.expiresAt && loaded.expiresAt.getTime() <= Date.now();
  if (awaitingPastDeadline) await expireEnvelope(loaded.id);
  const env = awaitingPastDeadline ? (await getEnvelopeForOwner(ctx, id)) ?? loaded : loaded;

  // While it can still be signed or sent: the fields whose stored format
  // rule is slow to check, for the sender to act on. This is where the
  // builder, a clone and a template all bring the sender after sending.
  const slowPatternWarnings =
    env.status === 'DRAFT' || env.status === 'SENT' || env.status === 'IN_PROGRESS'
      ? await storedPatternWarnings({ envelopeId: env.id, orgId: env.orgId, context: env.status === 'DRAFT' ? 'draft' : 'sent' })
      : [];

  // The chain is never read whole here (audit-reads.ts): the activity tab
  // reads one page of it, the certificate tab one hash, each banner its one event.
  const [activity, sealed, createdBy, pickable, comments] = await Promise.all([
    activeTab === 'activity' ? activityPage(env.id, activityCursor(sp.before)) : null,
    prisma.sealedDocument.findUnique({
      where: { envelopeId: env.id },
      include: { documentFile: true },
    }),
    prisma.user.findUnique({
      where: { id: env.createdById },
      select: { name: true, email: true },
    }),
    // A fixed number of folders, with the envelope's own, whatever the org holds; the picker searches for the rest.
    pickerFolders(session.orgId, { currentFolderId: env.folderId }),
    prisma.envelopeComment.findMany({
      where: { envelopeId: env.id },
      orderBy: { createdAt: 'asc' },
      select: { id: true, authorName: true, authorUserId: true, body: true, createdAt: true },
    }),
  ]);
  // From the key volume, never the table's word alone: relying parties pin what this panel prints.
  const orgKey = sealed ? await getOrgKeyOnVolume(env.orgId, sealed.signedByKeyId) : null;
  const pqKey = sealed ? await getOrgPqKeyOnVolume(env.orgId, sealed.signedByPqKeyId) : null;

  // Resolve actor user names so the activity log doesn't show "System" for
  // every event the sender triggered.
  const actorUserIds = Array.from(
    new Set((activity?.events ?? []).map((e) => e.actorUserId).filter((v): v is string => !!v)),
  );
  const actorUsers = actorUserIds.length
    ? await prisma.user.findMany({
        where: { id: { in: actorUserIds } },
        select: { id: true, name: true, email: true },
      })
    : [];
  const actorUserMap = new Map(actorUsers.map((u) => [u.id, u]));

  const ownerScope = { orgId: env.orgId, createdById: env.createdById };
  const canVoid =
    env.type === 'DOCUMENT' &&
    (env.status === 'DRAFT' || env.status === 'SENT' || env.status === 'IN_PROGRESS') &&
    can(ctx, 'envelope:void', ownerScope);
  const canSaveTemplate =
    env.type === 'DOCUMENT' &&
    (env.status === 'COMPLETED' || env.status === 'IN_PROGRESS' || env.status === 'SENT');
  const canCorrect =
    env.type === 'DOCUMENT' && canCorrectEnvelope(env.status) && can(ctx, 'envelope:correct', ownerScope);

  const totalPages = env.items.reduce((sum, it) => sum + (it.pageCount ?? 0), 0);
  const firstItemTitle = env.items[0]?.title ?? null;
  const reminders = parseReminderSettings(env.meta?.reminderSettings);
  const failedDeliveries = env.recipients.filter((r) =>
    r.signingStatus === 'NOT_SIGNED' && (r.sendStatus === 'FAILED' || r.sendStatus === 'BOUNCED'),
  );

  // Every signer is done but no sealed document exists: the seal could not be
  // built or claimed (the envelope stays open), or it was not stored after
  // completion, with or without an envelope.seal_failed event. The sender can retry.
  const sealMissing = needsSealRetry({
    type: env.type,
    status: env.status,
    hasSealedDocument: !!sealed,
    recipients: env.recipients,
  });
  const lastSealFailure = sealMissing ? await findLastSealFailure(env.id) : undefined;
  const sealFailureDetail = (() => {
    const data = lastSealFailure?.data as { message?: unknown } | null | undefined;
    return typeof data?.message === 'string' ? data.message : null;
  })();
  // Retry is offered only for a failure that sealing again can get past.
  const recovery = sealRecovery(env.status, lastSealFailure?.data, ctx.role === 'ADMIN');
  const canRetrySeal = sealMissing && recovery.retry && can(ctx, 'envelope:correct', ownerScope);

  // Show "Sign now" if the current user is a pending signer on this document
  // and (in sequential mode) it's their turn.
  const myEmail = session.user.email.toLowerCase();
  const myRecipient = env.recipients.find(
    (r) => r.email.toLowerCase() === myEmail && r.recipientRole === 'SIGNER',
  );
  const earlierPending = myRecipient && env.routingMode === 'SEQUENTIAL'
    ? env.recipients
        .filter((r) => r.recipientRole === 'SIGNER' && r.signingOrder < myRecipient.signingOrder)
        .some((r) => r.signingStatus === 'NOT_SIGNED')
    : false;
  // Who "Resend signing links" would mail: every unsigned signer when the
  // envelope went to all at once, the one whose turn it is otherwise.
  const signersPending = env.recipients.filter(
    (r) => ['SIGNER', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER'].includes(r.recipientRole) && r.signingStatus === 'NOT_SIGNED',
  ).length;
  const signersDue = env.routingMode === 'PARALLEL' ? signersPending : Math.min(signersPending, 1);
  // The same check the action makes, so the button is not offered to someone it would refuse.
  const mayResendLinks = can(ctx, 'envelope:resend_links', ownerScope);
  // Likewise for a reminder, which replaces one signer's link: the creator or an ADMIN.
  const mayRemind = can(ctx, 'envelope:remind', ownerScope);

  // The envelope's share links (forwards of the sealed PDF), so that one sent
  // to the wrong person can be turned off. Only a COMPLETED envelope is
  // forwarded; FORWARDS_MAX bounds how many it has. A link, and the outside
  // addresses it went to, is shown only to whoever may revoke it: an ADMIN,
  // the envelope's sender, or the SENDER who forwarded it. A VIEWER, who can
  // neither forward nor revoke, is not even asked about.
  const shares = env.status === 'COMPLETED' && can(ctx, 'envelope:send', { orgId: env.orgId })
    ? await prisma.envelopeShare.findMany({
        where: { envelopeId: env.id },
        orderBy: { createdAt: 'desc' },
        take: FORWARDS_MAX,
        select: {
          id: true, recipientEmails: true, createdAt: true, expiresAt: true, revokedAt: true,
          lastViewedAt: true, viewCount: true, createdById: true,
          createdBy: { select: { name: true, email: true } },
        },
      })
    : [];
  const shareRows = shares
    .filter((s) => mayRevokeShare(ctx, s, env))
    .map((s) => ({
      ...s,
      state: s.revokedAt ? 'revoked' as const : s.expiresAt.getTime() <= Date.now() ? 'expired' as const : 'active' as const,
    }));
  // The outcome of the last "Resend signing links", from the audit trail: it
  // is here after a reload even when the request that ran it timed out.
  const resent = env.status === 'SENT' || env.status === 'IN_PROGRESS' ? await loadLastResend(env.id) : null;
  // The certificate tab of an envelope not sealed yet shows the chain's latest hash.
  const chainHead = activeTab === 'audit' && !sealed ? await latestEventHash(env.id) : null;
  const recipientLabel = (id: string) => {
    const r = env.recipients.find((x) => x.id === id);
    return r ? r.name || r.email : 'a former recipient';
  };
  const canSignNow =
    !!myRecipient &&
    myRecipient.signingStatus === 'NOT_SIGNED' &&
    (env.status === 'SENT' || env.status === 'IN_PROGRESS') &&
    !earlierPending;

  return (
    <main id="detail-main" className="px-6 lg:px-8 py-6 lg:py-8 max-w-[1280px] mx-auto">
      <Link
        href="/dashboard/envelopes"
        className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground hover:text-foreground mb-4"
      >
        <ChevronLeft /> All documents
      </Link>

      {/* Header */}
      <div className="rounded-lg border border-border bg-card px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-[18px] font-semibold tracking-[-0.012em] text-foreground truncate">{env.title}</h1>
            <FriendlyStatus status={env.status} />
          </div>
          <p className="mt-1 text-[12.5px] text-faint">
            {firstItemTitle ?? env.title}
            {firstItemTitle && !firstItemTitle.endsWith('.pdf') && '.pdf'}
            <span className="mx-1.5">·</span>
            Created {fmtDate(env.createdAt)}
            <span className="mx-1.5">·</span>
            {env.recipients.length} recipient{env.recipients.length === 1 ? '' : 's'}
            {totalPages > 0 && (
              <>
                <span className="mx-1.5">·</span>
                {totalPages} page{totalPages === 1 ? '' : 's'}
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canSignNow && <SignNowButton envelopeId={env.id} />}
          {(env.status === 'SENT' || env.status === 'IN_PROGRESS') && mayRemind && (!canSignNow || failedDeliveries.length > 0) && (
            <SendReminderButton envelopeId={env.id} />
          )}
          {(env.status === 'SENT' || env.status === 'IN_PROGRESS') && signersDue > 0 && mayResendLinks && (
            <ResendLinksButton envelopeId={env.id} pendingSigners={signersDue} />
          )}
          {env.status === 'COMPLETED' && <ForwardButton envelopeId={env.id} />}
          <FolderPicker
            envelopeId={env.id}
            currentFolderId={env.folderId}
            folders={pickable.folders}
            moreFolders={pickable.more}
          />
          <CloneButton envelopeId={env.id} />
          {sealed ? (
            <>
              <Link
                href={`/dashboard/envelopes/${env.id}/sealed`}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-canvas px-3.5 text-[13px] font-medium text-white border border-canvas hover:bg-canvas-edge transition-colors"
              >
                <DownloadIcon /> Download
              </Link>
              <CertificateButton envelopeId={env.id} />
            </>
          ) : (
            <Link
              href={`/dashboard/envelopes/${env.id}/audit.json`}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-[13px] font-medium text-foreground hover:bg-muted/60 transition-colors"
            >
              <DownloadIcon /> Audit JSON
            </Link>
          )}
        </div>
      </div>

      <SlowPatternWarnings warnings={slowPatternWarnings} className="mt-3" />

      {resent && (env.status === 'SENT' || env.status === 'IN_PROGRESS') && (
        <Banner tone={resent.undelivered.length > 0 ? 'error' : 'info'} role="status" className="mt-3">
          <div>
            <p className="font-medium">Signing links were resent on {fmtDate(resent.at)}.</p>
            {resent.delivered.length > 0 && (
              <p>The latest email to {resent.delivered.map(recipientLabel).join(', ')} was delivered.</p>
            )}
            {resent.undelivered.length > 0 && (
              <p>
                The latest email to {resent.undelivered.map(recipientLabel).join(', ')} was not delivered: no new link has
                reached them. Use Send reminder to mail each of them one.
              </p>
            )}
          </div>
        </Banner>
      )}

      {failedDeliveries.length > 0 && (env.status === 'SENT' || env.status === 'IN_PROGRESS') && (
        <Banner tone="error" role="alert" className="mt-3">
          <div>
            <p className="font-medium">Your document is saved, but an invitation email was not delivered.</p>
            <p>
              {failedDeliveries.map((r) => r.name || r.email).join(', ')}:{' '}
              {mayRemind
                ? 'use Send reminder to retry delivery. If it fails again, contact your administrator.'
                : 'Ask the sender or an administrator to send a reminder.'}
            </p>
          </div>
        </Banner>
      )}

      {sealMissing && (
        <Banner tone="error" role="alert" className="mt-3">
          <div>
            <p className="font-medium">
              {env.status === 'COMPLETED'
                ? 'Everyone has signed, but the sealed document has not been stored yet.'
                : lastSealFailure
                  ? 'Everyone has signed, but the final document could not be sealed, so this envelope is not complete yet.'
                  : 'Everyone has signed, but the final document has not been sealed yet. If this does not change when you reload, it was interrupted.'}
            </p>
            {sealFailureDetail && <p>{sealFailureDetail}.</p>}
            <p>
              {recovery.advice
                ? recovery.advice
                : canRetrySeal
                  ? 'Retry sealing to finish it; completion emails go out once the sealed document is stored.'
                  : 'Ask the sender or an administrator to retry sealing.'}
            </p>
            {canRetrySeal && <RetrySealButton envelopeId={env.id} />}
          </div>
        </Banner>
      )}

      {env.voidReason && (
        <div className="mt-3">
          <Banner tone="warning">
            Voided: <span className="italic">{env.voidReason}</span>
          </Banner>
        </div>
      )}

      {/* Tabs */}
      <nav className="mt-4 flex items-center gap-1 border-b border-border" aria-label="Detail sections">
        <TabLink href={`/dashboard/envelopes/${env.id}`} active={activeTab === 'document'}>
          <DocIconSm /> Document
        </TabLink>
        <TabLink href={`/dashboard/envelopes/${env.id}?tab=activity`} active={activeTab === 'activity'}>
          <ActivityIcon /> Activity
        </TabLink>
        <TabLink href={`/dashboard/envelopes/${env.id}?tab=audit`} active={activeTab === 'audit'}>
          <ShieldCheck /> Audit certificate
        </TabLink>
      </nav>

      {/* Body — two columns */}
      <div className="mt-4 grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4 items-start">
        <section className="rounded-lg border border-border bg-card min-h-[520px]">
          {activeTab === 'document' && (
            <DocumentPane firstFileName={firstItemTitle} sealed={!!sealed} envelopeId={env.id} />
          )}
          {activeTab === 'activity' && (
            <ActivityPane
              envelopeId={env.id}
              newest={!activityCursor(sp.before)}
              olderBefore={activity?.olderBefore ?? null}
              events={(activity?.events ?? []).map((e) => ({
                ...e,
                actorName:
                  e.actorName ??
                  (e.actorUserId ? actorUserMap.get(e.actorUserId)?.name ?? null : null),
                actorEmail:
                  e.actorEmail ??
                  (e.actorUserId ? actorUserMap.get(e.actorUserId)?.email ?? null : null),
              }))}
            />
          )}
          {activeTab === 'audit' && (
            <AuditCertificatePane
              env={env}
              latestEventHash={chainHead}
              sealed={sealed}
              orgKey={orgKey}
              pqKey={pqKey}
              senderName={createdBy?.name ?? '—'}
              senderEmail={createdBy?.email ?? null}
            />
          )}
        </section>

        {/* Right rail */}
        <aside className="flex flex-col gap-3">
          {/* Recipients */}
          <div className="rounded-lg border border-border bg-card">
            <div className="px-4 py-3 border-b border-border flex items-center justify-between">
              <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-faint">Recipients</h2>
              <span className="text-[11px] text-faint tabular-nums">
                {env.recipients.filter((r) => r.signingStatus === 'SIGNED').length} of {env.recipients.length} signed
              </span>
            </div>
            <ol className="px-4 py-3 flex flex-col gap-3">
              {env.recipients.map((r, i) => (
                <li key={r.id} className="flex items-start gap-3">
                  <RecipientAvatar name={r.name} index={i} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline gap-1.5">
                      <p className="text-[13px] font-medium text-foreground truncate">{r.name}</p>
                      <span className="font-mono text-[10px] text-faint tabular-nums">#{i + 1}</span>
                    </div>
                    <p className="text-[11.5px] text-faint truncate">{r.email}</p>
                    <div className="mt-1.5">
                      <RecipientPill recipient={r} />
                    </div>
                    {r.signedAt && (
                      <p className="mt-0.5 font-mono text-[10.5px] text-faint">
                        signed <LocalTime iso={r.signedAt.toISOString()} withSeconds />
                      </p>
                    )}
                    {r.declineReason && (
                      <p className="mt-0.5 italic text-[11px] text-destructive">&ldquo;{r.declineReason}&rdquo;</p>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          </div>

          {/* Details */}
          <div className="rounded-lg border border-border bg-card">
            <div className="px-4 py-3 border-b border-border flex items-center gap-2">
              <SettingsIcon />
              <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-faint">Details</h2>
            </div>
            <dl className="px-4 py-3 grid grid-cols-2 gap-y-2.5 gap-x-3 text-[12.5px]">
              <DetailRow label="Created" value={fmtDate(env.createdAt)} />
              <DetailRow label="Sent" value={env.sentAt ? fmtDate(env.sentAt) : '—'} />
              <DetailRow label="Expires" value={env.expiresAt ? fmtDate(env.expiresAt) : '—'} />
              <DetailRow label="Signing order" value={env.routingMode === 'PARALLEL' ? 'Parallel' : 'Sequential'} />
              <DetailRow label="Auto reminders" value={reminders.enabled ? 'On' : 'Off'} />
              <DetailRow label="Owner" value={createdBy?.name ?? '—'} />
            </dl>
          </div>

          {/* Actions */}
          {(canSaveTemplate || canVoid || canCorrect) && (
            <div className="rounded-lg border border-border bg-card">
              <div className="px-4 py-3 border-b border-border">
                <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-faint">Actions</h2>
              </div>
              <div className="px-4 py-3 flex flex-col gap-2">
                {canCorrect && (
                  <CorrectButton
                    envelopeId={env.id}
                    recipients={env.recipients.map((r) => ({
                      id: r.id,
                      name: r.name,
                      email: r.email,
                      recipientRole: r.recipientRole,
                      signingStatus: r.signingStatus,
                    }))}
                    message={env.message}
                    expiresAt={env.expiresAt ? env.expiresAt.toISOString() : null}
                  />
                )}
                {canSaveTemplate && (
                  <SaveAsTemplateButton envelopeId={env.id} suggestedTitle={`${env.title} template`} />
                )}
                {canVoid && <VoidEnvelopeButton envelopeId={env.id} />}
              </div>
            </div>
          )}

          {/* Share links */}
          {shareRows.length > 0 && (
            <div className="rounded-lg border border-border bg-card">
              <div className="px-4 py-3 border-b border-border flex items-center justify-between">
                <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-faint">Share links</h2>
                <span className="text-[11px] text-faint tabular-nums">
                  {shareRows.filter((s) => s.state === 'active').length} active
                </span>
              </div>
              <ul className="px-4 py-3 flex flex-col gap-3.5">
                {shareRows.map((s) => (
                  <li key={s.id} className="flex flex-col gap-1 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-foreground font-medium truncate">
                        Forwarded by {s.createdBy.name || s.createdBy.email}
                      </p>
                      <ShareStatePill state={s.state} />
                    </div>
                    <p className="text-faint break-all">To {s.recipientEmails}</p>
                    <p className="text-faint">
                      Sent {fmtDate(s.createdAt)}
                      <span className="mx-1.5">·</span>
                      {s.state === 'revoked' && s.revokedAt
                        ? <>Revoked {fmtDate(s.revokedAt)}</>
                        : <>{s.state === 'expired' ? 'Expired' : 'Expires'} {fmtDate(s.expiresAt)}</>}
                    </p>
                    <p className="text-faint">
                      {s.lastViewedAt
                        ? <>Last used {fmtDate(s.lastViewedAt)} · {s.viewCount} use{s.viewCount === 1 ? '' : 's'}</>
                        : 'Not opened yet'}
                    </p>
                    {s.state === 'active' && (
                      <div className="mt-1">
                        <RevokeShareButton envelopeId={env.id} shareId={s.id} />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Email content */}
          {(env.message || env.meta?.emailSubject) && (
            <div className="rounded-lg border border-border bg-card">
              <div className="px-4 py-3 border-b border-border flex items-center gap-2">
                <MailIcon />
                <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-faint">Email content</h2>
              </div>
              <div className="px-4 py-3">
                <p className="text-[10px] font-semibold uppercase tracking-[0.06em] text-faint">Subject</p>
                <p className="mt-1 text-[12.5px] text-foreground leading-snug">
                  {env.meta?.emailSubject || `${createdBy?.name ?? 'A DocuRidge sender'} needs your signature: ${env.title}`}
                </p>
                {env.message && (
                  <>
                    <p className="mt-3 text-[10px] font-semibold uppercase tracking-[0.06em] text-faint">Message</p>
                    <p className="mt-1 text-[12.5px] text-muted-foreground leading-relaxed whitespace-pre-wrap">{env.message}</p>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Discussion thread — sender + recipient back-channel. */}
          <CommentsPanel
            envelopeId={env.id}
            currentUserId={session.user.id}
            canPost={can(ctx, 'envelope:send', ownerScope)}
            comments={comments.map((c) => ({
              id: c.id,
              authorName: c.authorName,
              isOwnPost: c.authorUserId === session.user.id,
              isSender: !!c.authorUserId,
              body: c.body,
              createdAt: c.createdAt.toISOString(),
            }))}
          />
        </aside>
      </div>
    </main>
  );
}

/* ─── Document tab ────────────────────────────────────────────── */
function DocumentPane({
  firstFileName,
  sealed,
  envelopeId,
}: {
  firstFileName: string | null;
  sealed: boolean;
  envelopeId: string;
}) {
  return (
    <div className="px-5 py-5">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
        <p className="text-[13px] font-medium text-foreground truncate">
          {firstFileName ?? 'No document attached'}
        </p>
        {sealed && (
          <Link
            href={`/dashboard/envelopes/${envelopeId}/sealed`}
            className="text-[12.5px] text-primary font-medium hover:text-primary-deep"
          >
            Open sealed PDF →
          </Link>
        )}
      </div>
      <DocumentPreview envelopeId={envelopeId} title={firstFileName ?? 'document'} />
    </div>
  );
}

/* ─── Activity tab ─────────────────────────────────────────────── */
function ActivityPane({
  envelopeId,
  events,
  newest,
  olderBefore,
}: {
  envelopeId: string;
  /** Newest first, at most ACTIVITY_PAGE_SIZE (audit-reads.ts). */
  events: Array<{
    id: string;
    seq: number;
    type: string;
    actorName: string | null;
    actorEmail: string | null;
    ipAddress: string | null;
    createdAt: Date;
  }>;
  /** This is the page of the latest events. */
  newest: boolean;
  /** Where the next older page starts; null when this page reaches the first event. */
  olderBefore: number | null;
}) {
  const paging = (!newest || olderBefore !== null) && (
    <nav className="mt-4 flex items-center justify-between gap-3 text-[12.5px]" aria-label="Activity pages">
      {newest ? <span /> : (
        <Link href={`/dashboard/envelopes/${envelopeId}?tab=activity`} className="text-primary font-medium hover:text-primary-deep">
          ← Latest events
        </Link>
      )}
      {olderBefore !== null && (
        <Link href={`/dashboard/envelopes/${envelopeId}?tab=activity&before=${olderBefore}`} className="text-primary font-medium hover:text-primary-deep">
          Older events →
        </Link>
      )}
    </nav>
  );
  if (events.length === 0) {
    return (
      <div className="p-12 text-center text-[13px] text-faint">
        {newest ? 'No activity yet.' : 'No older activity.'}
        {paging}
      </div>
    );
  }
  return (
    <div className="px-5 py-5">
      <h2 className="text-[14px] font-semibold text-foreground">Activity log</h2>
      <p className="mt-0.5 text-[12.5px] text-faint">
        Events related to this document, latest first, {ACTIVITY_PAGE_SIZE} to a page. The audit JSON download has them all.
      </p>
      <ol className="mt-4 space-y-2.5">
        {events.map((e) => {
          const meta = activityMeta(e.type);
          const actor = e.actorName ?? e.actorEmail ?? 'System';
          const ipLine = e.ipAddress ? ` · IP ${e.ipAddress}` : '';
          return (
            <li key={e.id} className="flex items-start gap-3 rounded-md px-3 py-2.5 hover:bg-muted/40 transition-colors">
              <span className={`mt-0.5 inline-flex h-7 w-7 items-center justify-center rounded-full flex-shrink-0 ${meta.tone}`}>
                {meta.icon}
              </span>
              <div className="flex-1 min-w-0">
                <p className="text-[13px] text-foreground leading-tight">
                  <span className="font-medium">{actor}</span>{' '}
                  <span className="text-muted-foreground">{meta.verb}</span>
                  {meta.objectHint && (
                    <span className="text-muted-foreground"> {meta.objectHint}</span>
                  )}
                </p>
                <p className="mt-1 font-mono text-[11px] text-faint tabular-nums">
                  <LocalTime iso={e.createdAt.toISOString()} withSeconds />{ipLine} · §{String(e.seq).padStart(2, '0')}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {paging}
    </div>
  );
}

/* ─── Audit certificate tab ───────────────────────────────────── */
function AuditCertificatePane({
  env,
  latestEventHash,
  sealed,
  orgKey,
  pqKey,
  senderName,
  senderEmail,
}: {
  env: {
    id: string;
    title: string;
    status: string;
    routingMode: string;
    items: Array<{ pageCount: number }>;
    recipients: Array<{
      id: string;
      name: string;
      email: string;
      signingOrder: number;
      signingStatus: string;
      sendStatus: string;
      sentAt: Date | null;
      openedAt: Date | null;
      signedAt: Date | null;
      declinedAt: Date | null;
      ipAddress: string | null;
    }>;
  };
  /** The hash of the chain's latest event, read when there is no seal to show instead. */
  latestEventHash: string | null;
  sealed: { chainHeadHash: string; signedByKeyId?: string; signedByPqKeyId?: string; documentFile: { sha256: string } } | null;
  orgKey: { fingerprint: string } | null;
  pqKey: { fingerprint: string } | null;
  senderName: string;
  senderEmail: string | null;
}) {
  const totalPages = env.items.reduce((s, it) => s + (it.pageCount ?? 0), 0);
  return (
    <div className="px-5 sm:px-6 py-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="text-success" />
            <h2 className="text-[15px] font-semibold text-foreground">Certificate of completion</h2>
          </div>
          <p className="mt-0.5 text-[12px] text-faint">
            Tamper-evident audit trail for legal admissibility.
          </p>
        </div>
        <Link
          href={`/dashboard/envelopes/${env.id}/audit.json`}
          className="text-[12.5px] text-primary font-medium hover:text-primary-deep inline-flex items-center gap-1"
        >
          <DownloadIcon /> Download JSON
        </Link>
      </div>

      <div className="mt-5 rounded-md border border-border bg-muted/30 p-5 sm:p-6">
        {/* Envelope metadata grid */}
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3.5 font-mono text-[11.5px] uppercase tracking-[0.04em]">
          <CertRow label="Envelope ID" value={env.id} mono />
          <CertRow label="Status" value={env.status.replace(/_/g, ' ')} />
          <CertRow label="Subject" value={env.title} className="sm:col-span-2" wrap />
          <CertRow label="Document pages" value={String(totalPages)} />
          <CertRow label="Sender" value={senderEmail ? `${senderName} <${senderEmail}>` : senderName} />
          <CertRow label="Signing order" value={env.routingMode} />
        </dl>

        {/* Recipient events table */}
        <div className="mt-6 pt-6 border-t border-border">
          <h3 className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-faint">
            Recipient events
          </h3>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full font-mono text-[11px] tabular-nums">
              <thead>
                <tr className="text-left text-faint uppercase tracking-[0.06em]">
                  <th className="py-1.5 pr-3 font-semibold">Recipient</th>
                  <th className="py-1.5 px-3 font-semibold">Status</th>
                  <th className="py-1.5 px-3 font-semibold">Timestamp</th>
                  <th className="py-1.5 px-3 font-semibold">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {env.recipients.map((r) => {
                  const meta = recipientCertStatus(r);
                  return (
                    <tr key={r.id} className="text-muted-foreground">
                      <td className="py-1.5 pr-3 text-foreground">{r.email}</td>
                      <td className="py-1.5 px-3">{meta.status}</td>
                      <td className="py-1.5 px-3">{meta.timestamp ? <LocalTime iso={meta.timestamp.toISOString()} withSeconds /> : '—'}</td>
                      <td className="py-1.5 px-3">{r.ipAddress ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Hash + version */}
        <div className="mt-6 pt-6 border-t border-border space-y-2 font-mono text-[11px]">
          {sealed && (
            <>
              <p className="text-faint uppercase tracking-[0.06em] text-[10.5px]">Document hash (sha-256)</p>
              <p className="text-muted-foreground break-all leading-snug">{sealed.documentFile.sha256}</p>
              <p className="mt-3 text-faint uppercase tracking-[0.06em] text-[10.5px]">Audit chain head</p>
              <p className="text-muted-foreground break-all leading-snug">{sealed.chainHeadHash}</p>
            </>
          )}
          {!sealed && latestEventHash && (
            <>
              <p className="text-faint uppercase tracking-[0.06em] text-[10.5px]">Latest event hash</p>
              <p className="text-muted-foreground break-all leading-snug">
                {latestEventHash}
              </p>
            </>
          )}
          <p className="mt-3 text-faint uppercase tracking-[0.06em] text-[10.5px]">
            Certificate version · ed25519
          </p>
          <p className="text-muted-foreground leading-snug">
            {orgKey ? orgKey.fingerprint : sealed?.signedByKeyId ? 'unavailable · the signing key is not on the key volume' : 'unsigned · pre-Phase-4 envelope'}
          </p>
          {sealed && (
            <>
              <p className="mt-3 text-faint uppercase tracking-[0.06em] text-[10.5px]">Post-quantum key · ml-dsa-65</p>
              <p className="text-muted-foreground break-all leading-snug">
                {pqKey
                  ? labelledFingerprint(pqKey.fingerprint)
                  : sealed.signedByPqKeyId
                    ? 'unavailable · the signing key is not on the key volume'
                    : 'none recorded · signed with ed25519 only'}
              </p>
            </>
          )}
        </div>

        <p className="mt-6 pt-4 border-t border-border text-[11.5px] text-faint leading-relaxed">
          This certificate provides evidence of the actions taken on this envelope. Each signer&rsquo;s identity is
          verified through email confirmation, and timestamps are recorded with an immutable audit trail.
        </p>
      </div>
    </div>
  );
}

/* ─── Right-rail recipient pill ────────────────────────────────── */
function RecipientPill({
  recipient,
}: {
  recipient: { signingStatus: string; readStatus: string; sendStatus: string; sentAt: Date | null };
}) {
  if (recipient.signingStatus === 'SIGNED') {
    return <Pill tone="completed"><Check /> Signed</Pill>;
  }
  if (recipient.signingStatus === 'DECLINED') {
    return <Pill tone="declined"><X /> Declined</Pill>;
  }
  if (recipient.signingStatus === 'SKIPPED') {
    return <Pill tone="muted"><MinusIcon /> Skipped</Pill>;
  }
  if (recipient.readStatus === 'OPENED' || recipient.signingStatus === 'OPENED') {
    return <Pill tone="progress"><EyeIcon /> Opened</Pill>;
  }
  if (recipient.sendStatus === 'BOUNCED' || recipient.sendStatus === 'FAILED') {
    return <Pill tone="declined"><AlertIcon /> Email failed</Pill>;
  }
  if (recipient.sentAt || recipient.sendStatus === 'SENT') {
    return <Pill tone="sent"><SendIconSm /> Sent</Pill>;
  }
  return <Pill tone="muted"><ClockIcon /> Pending</Pill>;
}

function ShareStatePill({ state }: { state: 'active' | 'expired' | 'revoked' }) {
  if (state === 'revoked') return <Pill tone="declined"><X /> Revoked</Pill>;
  if (state === 'expired') return <Pill tone="muted"><ClockIcon /> Expired</Pill>;
  return <Pill tone="completed"><Check /> Active</Pill>;
}

function Pill({ tone, children }: { tone: 'completed' | 'sent' | 'progress' | 'declined' | 'muted'; children: React.ReactNode }) {
  const klass = {
    completed: 'bg-success-bg text-success border-success-border',
    sent: 'bg-status-sent-bg text-status-sent border-status-sent-border',
    progress: 'bg-status-progress-bg text-status-progress border-status-progress-border',
    declined: 'bg-destructive-bg text-destructive border-destructive-border',
    muted: 'bg-muted text-muted-foreground border-border',
  }[tone];
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10.5px] font-medium tracking-[0.02em] ${klass}`}>
      {children}
    </span>
  );
}

/* ─── Header status ───────────────────────────────────────────── */
function FriendlyStatus({ status }: { status: string }) {
  const map: Record<string, { tone: 'sent' | 'completed' | 'progress' | 'declined' | 'muted'; label: string }> = {
    DRAFT:       { tone: 'muted',     label: 'Draft' },
    SENT:        { tone: 'sent',      label: 'Sent' },
    IN_PROGRESS: { tone: 'progress',  label: 'In progress' },
    COMPLETED:   { tone: 'completed', label: 'Completed' },
    DECLINED:    { tone: 'declined',  label: 'Declined' },
    VOIDED:      { tone: 'muted',     label: 'Voided' },
    EXPIRED:     { tone: 'muted',     label: 'Expired' },
  };
  const v = map[status] ?? { tone: 'muted' as const, label: status };
  return <Pill tone={v.tone}>{v.label}</Pill>;
}

/* ─── Tab link ────────────────────────────────────────────────── */
function TabLink({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={`inline-flex items-center gap-1.5 px-4 h-9 -mb-px rounded-t-md text-[13px] font-medium transition-colors border-b-2 ${
        active
          ? 'text-foreground border-primary'
          : 'text-muted-foreground border-transparent hover:text-foreground hover:bg-muted/40'
      }`}
    >
      {children}
    </Link>
  );
}

/* ─── Recipient avatar (initials, color cycled) ──────────────── */
function RecipientAvatar({ name, index }: { name: string; index: number }) {
  const initials = name.trim().split(/\s+/).filter(Boolean).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  const palette = [
    { bg: '#DBEAFE', fg: '#1E40AF' },
    { bg: '#FED7AA', fg: '#92400E' },
    { bg: '#D1FAE5', fg: '#065F46' },
    { bg: '#FECDD3', fg: '#9F1239' },
    { bg: '#EDE9FE', fg: '#5B21B6' },
  ];
  const c = palette[index % palette.length]!;
  return (
    <span
      className="mt-0.5 inline-flex h-8 w-8 items-center justify-center rounded-full text-[11px] font-semibold flex-shrink-0"
      style={{ background: c.bg, color: c.fg }}
      aria-label={name}
    >
      {initials || '?'}
    </span>
  );
}

/* ─── Detail row (right rail) ────────────────────────────────── */
function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-[11px] font-medium uppercase tracking-[0.06em] text-faint">{label}</dt>
      <dd className="text-[12.5px] text-foreground truncate">{value}</dd>
    </>
  );
}

/* ─── Audit certificate row ──────────────────────────────────── */
function CertRow({
  label, value, mono = false, wrap = false, className = '',
}: { label: string; value: string; mono?: boolean; wrap?: boolean; className?: string }) {
  return (
    <div className={className}>
      <dt className="text-faint text-[10px] uppercase tracking-[0.08em]">{label}</dt>
      <dd className={`mt-0.5 text-foreground ${mono ? 'font-mono' : 'normal-case'} ${wrap ? 'break-words leading-snug whitespace-normal text-[12px] tracking-normal' : 'text-[12px] tracking-normal normal-case'}`}>
        {value}
      </dd>
    </div>
  );
}

/* ─── Audit-event sub-cells ──────────────────────────────────── */
function ActorFromEvent({ event }: { event: { actorName?: string | null; actorEmail?: string | null; data?: unknown } }) {
  return <>{event.actorName ?? event.actorEmail ?? extractRecipientFromData(event.data) ?? '—'}</>;
}
function IpFromEvent({ event }: { event: { ipAddress?: string | null } }) {
  return <>{event.ipAddress ?? '—'}</>;
}
function extractRecipientFromData(data: unknown): string | null {
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    if (typeof d.recipientEmail === 'string') return d.recipientEmail;
    if (typeof d.recipientName === 'string') return d.recipientName;
  }
  return null;
}

/* ─── Activity verb + icon mapping ──────────────────────────── */
function activityMeta(type: string): { verb: string; icon: React.ReactNode; tone: string; objectHint?: string } {
  const i = (cls: string, svg: React.ReactNode) => <span className={cls}>{svg}</span>;
  switch (type) {
    case 'envelope.created':           return { verb: 'created the envelope', icon: <FilePlusIcon />, tone: 'bg-status-sent-bg text-status-sent', objectHint: '' };
    case 'envelope.sent':              return { verb: 'sent the envelope to recipients', icon: <SendIconSm />, tone: 'bg-status-sent-bg text-status-sent' };
    case 'envelope.viewed_by_sender':  return { verb: 'opened the envelope', icon: <EyeIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'envelope.advanced':          return { verb: 'advanced to the next signer', icon: <ArrowRightIcon />, tone: 'bg-status-sent-bg text-status-sent' };
    case 'envelope.corrected':         return { verb: 'corrected the envelope', icon: <PenIcon />, tone: 'bg-status-progress-bg text-status-progress' };
    case 'envelope.cloned':            return { verb: 'cloned this envelope', icon: <CopyIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'envelope.forwarded':         return { verb: 'forwarded the sealed PDF', icon: <SendIconSm />, tone: 'bg-status-sent-bg text-status-sent' };
    case 'envelope.share_viewed':      return { verb: 'opened the forwarded link', icon: <EyeIcon />, tone: 'bg-status-progress-bg text-status-progress' };
    case 'envelope.share_downloaded':  return { verb: 'downloaded the sealed PDF through the forwarded link', icon: <EyeIcon />, tone: 'bg-status-progress-bg text-status-progress' };
    case 'envelope.share_revoked':     return { verb: 'revoked a forwarded link', icon: <X />, tone: 'bg-destructive-bg text-destructive' };
    case 'recipient.reassigned':       return { verb: 'reassigned to a new recipient', icon: <ArrowRightIcon />, tone: 'bg-status-sent-bg text-status-sent' };
    case 'envelope.completed':         return { verb: 'document completed', icon: <Check />, tone: 'bg-success-bg text-success' };
    case 'envelope.voided_by_sender':  return { verb: 'voided the document', icon: <X />, tone: 'bg-destructive-bg text-destructive' };
    case 'envelope.expired':           return { verb: 'envelope expired', icon: <ClockIcon />, tone: 'bg-muted text-faint' };
    case 'envelope.sealed':            return { verb: 'sealed the document', icon: <ShieldCheck />, tone: 'bg-success-bg text-success' };
    case 'envelope.seal_failed':       return { verb: 'could not seal the document', icon: <AlertIcon />, tone: 'bg-destructive-bg text-destructive' };
    case 'envelope.downloaded':        return { verb: 'downloaded the sealed PDF', icon: <DownloadIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'envelope.download_not_served': return { verb: 'asked for a download that could not be served', icon: <DownloadIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'envelope.verified':          return { verb: 'verified the audit chain', icon: <ShieldCheck />, tone: 'bg-success-bg text-success' };
    case 'envelope.field_added':       return { verb: 'placed a field', icon: <PenIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'envelope.field_removed':     return { verb: 'removed a field', icon: <X />, tone: 'bg-muted text-faint' };
    case 'envelope.field_updated':     return { verb: 'updated a field', icon: <PenIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'envelope.recipient_added':   return { verb: 'added a recipient', icon: <UserPlusIcon />, tone: 'bg-status-sent-bg text-status-sent' };
    case 'envelope.recipient_removed': return { verb: 'removed a recipient', icon: <X />, tone: 'bg-muted text-faint' };
    case 'envelope.recipient_updated': return { verb: 'updated a recipient', icon: <UserPlusIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'recipient.opened':           return { verb: 'viewed the document', icon: <EyeIcon />, tone: 'bg-status-progress-bg text-status-progress' };
    case 'recipient.skipped_by_condition': return { verb: 'was skipped by routing rule', icon: <MinusIcon />, tone: 'bg-status-voided-bg text-status-voided' };
    case 'recipient.consent_given':    return { verb: 'accepted the e-sign consent', icon: <Check />, tone: 'bg-success-bg text-success' };
    case 'recipient.access_code_unlocked': return { verb: 'unlocked the document with an access code', icon: <LockIcon />, tone: 'bg-status-sent-bg text-status-sent' };
    case 'recipient.access_code_locked': return { verb: 'was locked out after repeated wrong access codes', icon: <LockIcon />, tone: 'bg-destructive-bg text-destructive' };
    case 'recipient.field_filled':     return { verb: 'filled a field', icon: <PenIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'recipient.attachment_uploaded': return { verb: 'uploaded an attachment', icon: <FilePlusIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'recipient.signed':           return { verb: 'signed the document', icon: <Check />, tone: 'bg-success-bg text-success' };
    case 'recipient.declined':         return { verb: 'declined to sign', icon: <X />, tone: 'bg-destructive-bg text-destructive' };
    case 'email.sent':                 return { verb: 'received the signing email', icon: <MailIcon />, tone: 'bg-muted text-muted-foreground' };
    case 'email.failed':               return { verb: 'email delivery failed', icon: <AlertIcon />, tone: 'bg-destructive-bg text-destructive' };
    default:                           return { verb: type.replace(/[._]/g, ' '), icon: <DotIcon />, tone: 'bg-muted text-faint' };
  }
}

function recipientCertStatus(r: {
  signingStatus: string;
  sendStatus: string;
  sentAt: Date | null;
  openedAt: Date | null;
  signedAt: Date | null;
  declinedAt: Date | null;
}): { status: string; timestamp: Date | null } {
  if (r.signingStatus === 'SIGNED') return { status: 'SIGNED', timestamp: r.signedAt };
  if (r.signingStatus === 'DECLINED') return { status: 'DECLINED', timestamp: r.declinedAt };
  if (r.signingStatus === 'SKIPPED') return { status: 'SKIPPED', timestamp: null };
  if (r.openedAt) return { status: 'OPENED', timestamp: r.openedAt };
  if (r.sendStatus === 'BOUNCED' || r.sendStatus === 'FAILED') return { status: 'EMAIL FAILED', timestamp: r.sentAt };
  if (r.sentAt || r.sendStatus === 'SENT') return { status: 'SENT', timestamp: r.sentAt };
  return { status: 'PENDING', timestamp: null };
}

function certEventLabel(type: string): string {
  switch (type) {
    case 'recipient.opened':        return 'OPENED';
    case 'recipient.signed':        return 'SIGNED';
    case 'recipient.declined':      return 'DECLINED';
    case 'recipient.consent_given': return 'CONSENT';
    case 'recipient.field_filled':  return 'FILLED';
    case 'recipient.attachment_uploaded': return 'ATTACHED';
    case 'envelope.advanced':       return 'ADVANCED';
    case 'envelope.cloned':         return 'CLONED';
    case 'envelope.forwarded':      return 'FORWARDED';
    case 'envelope.share_viewed':   return 'SHARE OPENED';
    case 'envelope.share_downloaded': return 'SHARE DOWNLOADED';
    case 'envelope.share_revoked':  return 'SHARE REVOKED';
    case 'recipient.reassigned':    return 'REASSIGNED';
    case 'recipient.skipped_by_condition': return 'SKIPPED';
    default:                        return type.replace(/[._]/g, ' ').toUpperCase();
  }
}

/* ─── Helpers ─────────────────────────────────────────────────── */
function fmtDate(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
function fmtTimestamp(d: Date): string {
  return d.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function parseReminderSettings(raw: unknown): { enabled: boolean } {
  if (!raw || typeof raw !== 'object') return { enabled: false };
  const r = raw as Record<string, unknown>;
  const max = typeof r.maxReminders === 'number' ? r.maxReminders : 0;
  return { enabled: max > 0 };
}

/* ─── Icons ───────────────────────────────────────────────────── */
function ChevronLeft() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>); }
function DocIconSm() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></svg>); }
function ActivityIcon() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12" /></svg>); }
function FileIcon() { return (<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></svg>); }
function BellIcon() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></svg>); }
function DownloadIcon() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></svg>); }
function MailIcon() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" /><polyline points="22,6 12,13 2,6" /></svg>); }
function ShieldCheck({ className = '' }: { className?: string }) { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><polyline points="9 12 11 14 15 10" /></svg>); }
function SettingsIcon() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>); }
function Check() { return (<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>); }
function X() { return (<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>); }
function EyeIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>); }
function LockIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>); }
function MinusIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12" /></svg>); }
function CopyIcon() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>); }
function ClockIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>); }
function SendIconSm() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13" /><polygon points="22 2 15 22 11 13 2 9 22 2" /></svg>); }
function AlertIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></svg>); }
function ArrowRightIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12" /><polyline points="12 5 19 12 12 19" /></svg>); }
function FilePlusIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="12" y1="11" x2="12" y2="17" /><line x1="9" y1="14" x2="15" y2="14" /></svg>); }
function PenIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19l7-7 3 3-7 7-3-3z" /><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" /></svg>); }
function UserPlusIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="8.5" cy="7" r="4" /><line x1="20" y1="8" x2="20" y2="14" /><line x1="23" y1="11" x2="17" y2="11" /></svg>); }
function DotIcon() { return (<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="3" /></svg>); }
