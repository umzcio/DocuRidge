import Link from 'next/link';
import { headers } from 'next/headers';
import { recordRecipientOpened } from '@/lib/envelopes/lifecycle';
import { inheritedAttachmentFields } from '@/lib/envelopes/attachment-holder';
import { loadGatedSigningSession } from '@/lib/signing/session-gate';
import { captureClientContext, getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { accountDefaultsForRecipient } from '@/lib/signing/account-defaults';
import { loadOutsideSources } from '@/lib/envelopes/field-sources';
import { checkRateLimit } from '@/lib/ratelimit';
import {
  FieldReadBusyError,
  loadFieldMetaByIdsForPage,
  loadSigningFieldMetaForPage,
  type SigningFieldMeta,
} from '@/lib/signing/field-meta';
import { fieldDefault, fieldReadOnly } from '@/lib/fields/defaults';
import { noteLinesAsSealed } from '@/lib/signing/note-lines';
import { othersSenderContent, type OtherSenderContent } from '@/lib/signing/others-content';
import { SigningCeremony } from './ceremony';
import { AccessCodeGate } from './access-code-gate';

export const dynamic = 'force-dynamic';

export default async function SignPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);

  const session = await loadGatedSigningSession(token);
  if (!session.ok) {
    // A code-protected recipient without a valid unlock proof gets the code
    // form and nothing else: no title, sender, message, comments or fields
    // reach the RSC payload until the code is proven server-side.
    if (session.reason === 'access_code_required') return <AccessCodeGate token={token} />;
    return <ErrorState reason={session.reason} />;
  }

  // Per recipient, before anything is recorded or read for the page: each
  // load works out what this recipient's conditions and formulas read from
  // other recipients' fields, and a GET with the link is all it takes.
  const rl = await checkRateLimit(`sign:${session.recipient.id}`, 'signing_page');
  if (!rl.allowed) return <ErrorState reason="rate_limited" />;

  // The fields' meta, which the session does not load: without their stamp
  // images, which the page shows by URL (./stamp), one per distinct image.
  // Postgres still reads each stored meta whole, so when they are large
  // (stamps) this holds a slot of the limit on reads in flight, shared out
  // per organisation (field-meta.ts).
  let fieldMeta: Map<string, SigningFieldMeta>;
  try {
    fieldMeta = await loadSigningFieldMetaForPage(
      { key: `sign:${session.recipient.id}`, org: session.envelope.orgId },
      session.envelope.id,
      session.recipient.id,
    );
  } catch (err) {
    if (err instanceof FieldReadBusyError) return <ErrorState reason="busy" />;
    throw err;
  }

  // Mark opened. Refused when the link was superseded (reassigned, replaced,
  // re-sent) after loadSigningSession checked it: treat it as used.
  const opened = await recordRecipientOpened({
    envelopeId: session.envelope.id,
    recipientId: session.recipient.id,
    jti: session.jti,
    ipAddress,
    userAgent,
  });
  if (!opened) return <ErrorState reason="consumed" />;

  const sender = await prisma.user.findUnique({
    where: { id: session.envelope.createdById },
  });
  const dashSession = await getSession();
  const comments = await prisma.envelopeComment.findMany({
    where: { envelopeId: session.envelope.id },
    orderBy: { createdAt: 'asc' },
    select: { id: true, authorName: true, authorUserId: true, body: true, createdAt: true },
  });
  // When the recipient is signed in as themselves, pre-fill JOB_TITLE /
  // PHONE / ADDRESS / COMPANY and their saved marks. The recipient can still
  // edit any of these before signing.
  const accountDefaults = accountDefaultsForRecipient(dashSession, session.recipient.email);
  const recipientFields = session.envelope.fields
    .filter((f) => f.recipientId === session.recipient.id)
    .map((f) => ({ ...f, meta: fieldMeta.get(f.id)?.meta ?? null }));
  // One URL per distinct stamp image (the first field that shows it), so the
  // browser fetches each once however many fields show it.
  const stampUrlByDigest = new Map<string, string>();
  for (const f of recipientFields) {
    const digest = fieldMeta.get(f.id)?.stampDigest;
    if (!digest || stampUrlByDigest.has(digest)) continue;
    stampUrlByDigest.set(digest, stampUrl(token, f.id, digest));
  }
  // Conditions and formulas naming other recipients' fields: worked out here,
  // as the submission works them out (field-sources.ts). The page is handed
  // whether each such condition is met and the values its formulas read.
  const outsideSources = await loadOutsideSources({
    envelopeId: session.envelope.id,
    recipient: session.recipient,
    ownFields: recipientFields,
    recipients: session.envelope.recipients,
    routingMode: session.envelope.routingMode,
  });
  // A file this row's previous holder attached is not shown as this
  // holder's upload: the signing commit counts it as missing too.
  const inherited = await inheritedAttachmentFields(
    prisma,
    session.envelope.id,
    session.recipient.id,
    recipientFields.flatMap((f) => (f.attachment ? [{ fieldId: f.id, sha256: f.attachment.sha256 }] : [])),
  );

  const stampUrlFor = (fieldId: string): string | undefined => {
    const digest = fieldMeta.get(fieldId)?.stampDigest;
    return digest ? stampUrlByDigest.get(digest) : undefined;
  };

  // Each NOTE as the seal will draw it, line for line (signing/note-lines.ts):
  // the page shows the signer exactly the text that is sealed.
  const noteLines = new Map<string, string[]>();
  for (const f of recipientFields) {
    if (f.type !== 'NOTE') continue;
    const meta = f.meta && typeof f.meta === 'object' ? (f.meta as { noteText?: unknown }) : {};
    noteLines.set(f.id, await noteLinesAsSealed(meta.noteText));
  }

  // The sender's content placed for the other recipients who sign (notes,
  // stamps, lines, locked text): the seal draws it on the pages this
  // recipient signs, so they are shown it too (fields/sender-content.ts).
  // Their meta is read as this recipient's own is, without stamp images
  // (holding a read slot when it is large), and their stamps are shown by
  // URL like this recipient's, one URL per distinct image.
  let othersContent: OtherSenderContent[];
  try {
    othersContent = await othersSenderContent(session.envelope.id, session.recipient.id, {
      readMeta: (ids) => loadFieldMetaByIdsForPage(
        { key: `sign:${session.recipient.id}`, org: session.envelope.orgId },
        session.envelope.id,
        ids,
      ),
      stampUrl: (fieldId, digest) => {
        if (!stampUrlByDigest.has(digest)) stampUrlByDigest.set(digest, stampUrl(token, fieldId, digest));
        return stampUrlByDigest.get(digest)!;
      },
    });
  } catch (err) {
    if (err instanceof FieldReadBusyError) return <ErrorState reason="busy" />;
    throw err;
  }

  return (
    <div className="min-h-screen bg-background">
      <SigningCeremony
        token={token}
        envelopeTitle={session.envelope.title}
        senderName={sender?.name ?? 'A DocuRidge sender'}
        senderEmail={sender?.email ?? ''}
        message={session.envelope.message}
        recipient={{
          id: session.recipient.id,
          name: session.recipient.name,
          email: session.recipient.email,
          role: session.recipient.recipientRole,
          jobTitle: accountDefaults?.jobTitle ?? null,
          phone: accountDefaults?.phone ?? null,
          address: accountDefaults?.address ?? null,
          company: accountDefaults?.company ?? null,
        }}
        defaultSignature={accountDefaults?.signature ?? null}
        defaultInitials={accountDefaults?.initials ?? null}
        documents={session.envelope.items.map((i) => ({ id: i.id, title: i.title }))}
        fields={recipientFields.map((f) => {
          const m = (f.meta && typeof f.meta === 'object' ? f.meta : {}) as {
            readOnly?: boolean; charLimit?: number; pattern?: string;
            patternMessage?: string; min?: number; max?: number;
            options?: string[];
            formula?: string;
            condition?: { whenFieldId: string; equals: string };
          };
          return {
            id: f.id,
            type: f.type,
            itemId: f.envelopeItemId,
            page: f.page,
            required: f.required,
            // A default and the read-only flag as the signing commit reads
            // them (fields/defaults.ts): none where the page would not show
            // the value as the text it submits.
            defaultValue: fieldDefault(f.type, f.defaultValue) ?? null,
            x: Number(f.x),
            y: Number(f.y),
            w: Number(f.w),
            h: Number(f.h),
            readOnly: fieldReadOnly(f.type, f.meta, f.defaultValue),
            charLimit: m.charLimit,
            pattern: m.pattern,
            patternMessage: m.patternMessage,
            min: m.min,
            max: m.max,
            options: Array.isArray(m.options) ? m.options : undefined,
            formula: m.formula,
            noteLines: noteLines.get(f.id),
            // What the signer is shown is the stored value read by the one
            // reader of image values, the bytes the seal will draw: served
            // by ./stamp, by URL, never inline.
            stampSrc: stampUrlFor(f.id),
            condition: m.condition,
            attachment: f.attachment && !inherited.has(f.id)
              ? { filename: f.attachment.filename, sizeBytes: f.attachment.sizeBytes, sha256: f.attachment.sha256 }
              : null,
          };
        })}
        outsideSources={outsideSources}
        othersContent={othersContent}
        consentAlreadyGiven={!!session.recipient.consentGivenAt}
        isSignedIn={!!dashSession}
        comments={comments.map((c) => ({
          id: c.id,
          authorName: c.authorName,
          isSender: !!c.authorUserId,
          isOwnPost: !c.authorUserId,
          body: c.body,
          createdAt: c.createdAt.toISOString(),
        }))}
      />
    </div>
  );
}

/** Where the signing page shows a stamp image from: the stamp route (./stamp), by the first field that shows it. */
function stampUrl(token: string, fieldId: string, digest: string): string {
  return `/DocuRidge/sign/${encodeURIComponent(token)}/stamp?field=${encodeURIComponent(fieldId)}&v=${digest}`;
}

async function ErrorState({ reason }: { reason: string }) {
  const messages: Record<string, string> = {
    invalid: 'This signing link is invalid.',
    consumed: 'This signing link has already been used.',
    expired: 'This signing link has expired. Please contact the sender for a new one.',
    envelope_closed: 'This document is no longer awaiting your signature.',
    recipient_done: 'You have already signed or declined this document.',
    wrong_turn: 'It is not yet your turn to sign. You will be notified when the prior signers complete.',
    rate_limited: 'This signing link has been opened too many times in a short period. Try again in a minute.',
    busy: 'DocuRidge is busy right now. Try again in a minute.',
  };
  const message = messages[reason] ?? 'This signing link cannot be used.';
  // If the visitor is signed into the dashboard, give them a way back to
  // their queue / dashboard. Otherwise just show the message.
  const session = await getSession();
  const isSignedIn = !!session;
  const isReused = reason === 'consumed' || reason === 'recipient_done';
  return (
    <div className="min-h-screen flex items-center justify-center px-4 bg-background">
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 text-center shadow-[0_4px_16px_rgba(15,17,21,0.06)]">
        <span className={`inline-flex h-10 w-10 items-center justify-center rounded-full ${isReused ? 'bg-success-bg text-success' : 'bg-status-progress-bg text-status-progress'}`}>
          {isReused ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
          )}
        </span>
        <h1 className="mt-4 text-[18px] font-semibold tracking-[-0.012em] text-foreground">
          {isReused ? 'Already signed' : 'Signing unavailable'}
        </h1>
        <p className="mt-2 text-[13.5px] text-muted-foreground">{message}</p>

        <div className="mt-6 flex flex-col gap-2">
          {isSignedIn ? (
            <>
              <Link
                href="/dashboard/inbox"
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-primary px-4 text-[13px] font-medium text-white border border-primary-deep hover:bg-primary-deep transition-colors"
              >
                Go to my inbox
              </Link>
              <Link
                href="/dashboard"
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md border border-border bg-card px-4 text-[13px] font-medium text-foreground hover:bg-muted/60 transition-colors"
              >
                Back to dashboard
              </Link>
            </>
          ) : (
            <Link
              href="/login"
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-primary px-4 text-[13px] font-medium text-white border border-primary-deep hover:bg-primary-deep transition-colors"
            >
              Sign in to DocuRidge
            </Link>
          )}
          <p className="text-[12px] text-faint mt-1">
            Need help? Contact the sender of this document.
          </p>
        </div>
      </div>
    </div>
  );
}
