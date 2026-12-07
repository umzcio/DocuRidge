import { Prisma, type EnvelopeStatus } from '@prisma/client';
import { prisma } from '../prisma';
import { authorize, type AuthnContext } from '../authz/can';
import { mintSigningToken, verifySigningToken, type MintedSigningToken } from '../signing/token';
import {
  EnvelopeEventRepeatedError,
  commitWithEnvelopeEvents,
  lowerSealFence,
  publishEnvelopeEvents,
  raiseSealFence,
  recordEnvelopeEvent,
  type AppendedEnvelopeEvent,
  type RecordEnvelopeEventArgs,
} from '../audit/envelope';
import {
  AuditChainTooLargeError,
  SignerReserveError,
  assertReinviteAllowed,
  assertSignerReserve,
  getChainSealMax,
  assertChainSealable,
  assertChainSendable,
  chainTooLargeMessage,
  clampAuditText,
  AUDIT_ACTOR_TEXT_MAX_BYTES,
} from '../audit/chain-budget';
import { ENVELOPE_BINDING_VERSION, routingCondition, titleDigest } from '../audit/binding';
import {
  SEAL_BINDING_MESSAGE,
  SEALED_UNDER_EARLIER_FORMULA_READING_MESSAGE,
  SealBindingError,
  SealedUnderEarlierFormulaReadingError,
} from '../audit/seal-binding';
import {
  LayoutBindingError, assertNotASettledRuleInputInTx, assertRowsMatchLayoutInTx, assertSkipMatchesLayoutInTx,
  envelopeLayoutInTx, layoutAfterChange, recipientBindingInTx, type LayoutChange, type LayoutChecked,
} from './signing-binding';
import { inheritedAttachmentFields, lastChangeOfHands } from './attachment-holder';
import { FIELD_VISIBILITY_VERSION, conditionMet, isSigningRole, resolveFieldStates, type RuleField, type RuleRecipient } from '../fields/visibility';
import { assertFieldDefaultsAllowed, assertFieldRulesEnforceable, storedFieldRules } from '../fields/rules';
import { fieldDefault, fieldReadOnly } from '../fields/defaults';
import { SENDER_CONTENT_VERSION } from '../fields/sender-content';
import { fieldStatesFromStoredSources, loadOutsideSources, loadReferencedFields, withLegacySigners } from './field-sources';
import { sendMail } from '../mail';
import { envelopeSentTemplate, envelopeCompletedTemplate, envelopeReminderTemplate } from '../email/templates';
import { getEnv } from '../env';
import { childLogger } from '../logger';
import {
  buildSealedEnvelope,
  persistSealedEnvelope,
  type SealedBuild,
  type SealedRecipient,
  type SealPersistOutcome,
} from '../pdf/seal';
import { PdfComplexityError } from '../pdf/seal-limits';
import { PdfDecodeLimitError } from '../pdf/decode-limits';
import { SealedContentStructureError } from '../pdf/page-tree';
import { SEAL_IMAGE_UNREADABLE_MESSAGE, sealLimitMessage } from '../pdf/seal-limit-message';
import {
  COPY_FAULT_WORDS,
  CanonicalCheckDeferredError,
  CanonicalCopyFaultSealError,
  CanonicalSealSourceError,
  canonicalCheckDeferredMessage,
  canonicalSealSourceMessage,
  canonicalSealSourceUnavailableMessage,
} from '../pdf/seal-errors';
import { isCopyFault, type CopyFault } from '../pdf/copy-fault';
import {
  SIGNING_IMAGES_TOO_LARGE_MESSAGE,
  assertSealImageBudget,
  assertSealImageBytes,
  sealImageSet,
} from '../signing/signature-image';
import { PdfWorkerError, pdfSealJobTimeoutMs, pdfWorkerQueueMs } from '../pdf-worker/runner';
import { isBusySealFailure, scheduleBusySealRetry } from './seal-retry';
import { EnvelopeNotSealableError, assertEnvelopeItemsSealable } from '../pdf/envelope-seal-check';
import { StorageFullError, admitEnvelopeSend } from '../storage-quota';
import {
  FOREIGN_FIELD_VALUES_MESSAGE,
  FieldCapError,
  assertFieldCaps,
  assertPatternFieldCap,
  fieldMetaPattern,
  submittedKeysAreOwnFields,
} from './field-caps';
import {
  MAX_FIELD_VALUE_LENGTH,
  MAX_PATTERNED_VALUE_LENGTH,
  patternedValueTooLongMessage,
} from '../fields/pattern';
import { evaluateFieldPatterns, slowStoredPatternWarnings, type FieldPatternJob } from '../fields/pattern-server';
import { fieldPlace } from './pattern-warnings';
import { UNSUPPORTED_TEXT_MESSAGE, isSingleLineText, toDrawableText } from '../storable-text';
import { VOID_REASON_MAX, VOID_REASON_TOO_LONG_MESSAGE } from './void-reason';
import { EMAIL_ADDRESS_MAX, EMAIL_ADDRESS_TOO_LONG_MESSAGE } from '../email-address';
import { AttachmentValidationError, getAttachmentUploadCap, removeAttachmentFile } from '../storage';

const log = childLogger({ module: 'envelope-lifecycle' });

/** What sending an envelope has to say to the sender besides having sent it. */
export interface SendEnvelopeResult {
  /**
   * One sentence for each field whose validation pattern was timed as slow:
   * a pattern stored before patterns were timed when saved, carried in by a
   * template or a clone. The envelope is sent all the same.
   */
  warnings: string[];
}

/**
 * A recipient changed between a request's checks and its write: it signed,
 * declined, was reassigned or removed by a concurrent request. The losing
 * transaction is rolled back; the message is safe to show to the user.
 */
export class RecipientChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecipientChangedError';
  }
}

const RECIPIENT_CHANGED_MESSAGE =
  'This recipient has already signed or was changed by someone else. Reload to see the current state.';

const LINK_NO_LONGER_VALID_MESSAGE =
  'This signing link is no longer valid: the document was already signed, declined or reassigned. Reload the page to see its current status.';

const ENVELOPE_CLOSED_MESSAGE =
  'This document is no longer awaiting signature: it was completed, declined, voided or expired meanwhile. Reload the page to see its current status.';

const FIELDS_CHANGED_MESSAGE =
  'The sender changed another recipient of this document while you were signing, which changes the fields shown to you. Nothing was recorded. Reload the page, check your entries and sign again.';

/**
 * The only statuses in which a signature, decline or completion may commit.
 * Each of those transitions re-checks this inside its transaction with a
 * conditional write on the envelope row, so the row lock serialises them
 * with each other and with void and expiry: whichever commits first wins,
 * and the others match nothing and roll back.
 */
const AWAITING_SIGNATURE: EnvelopeStatus[] = ['SENT', 'IN_PROGRESS'];

/**
 * Run `onOver` (which throws) if the images the seal would embed for these
 * rows (`sealImageSet`, the set seal-render budgets) are stored in more bytes
 * together than `SEAL_MAX_IMAGE_BYTES`, or declare more pixels together than
 * `SEAL_MAX_IMAGE_PIXELS`. Sealing happens after the last signature, and every
 * full read of the envelope loads them all, so both budgets are enforced while
 * the images arrive: when the sender sends, and when each signer submits.
 */
function assertSealImagesFit(
  recipients: ReadonlyArray<{ signatures: ReadonlyArray<{ imagePngBase64: string | null }> }>,
  fields: ReadonlyArray<{ type: string; value: string | null; meta?: unknown }>,
  onOver: () => never,
): void {
  try {
    assertSealImageBudget(sealImageSet(recipients, fields));
  } catch (err) {
    if (isSealImageBudgetError(err)) onOver();
    throw err;
  }
}

/**
 * `admitEnvelopeSend` (storage-quota.ts), its refusal said as a send's: an
 * organisation at its budget is not retryable as it is; a volume short of
 * space is (503 to the API).
 */
async function admitSendStorage(orgId: string, envelopeId: string): Promise<() => void> {
  try {
    return await admitEnvelopeSend(orgId, envelopeId);
  } catch (err) {
    if (err instanceof StorageFullError) throw new EnvelopeNotSealableError(err.message, { retryable: err.reason === 'volume_low' });
    throw err;
  }
}

function isSealImageBudgetError(err: unknown): boolean {
  return err instanceof PdfComplexityError && (err.limit === 'seal_image_pixels' || err.limit === 'seal_image_bytes');
}

/** A signing submission whose images would take the envelope past the seal's image budget. */
export class SigningImagesTooLargeError extends Error {
  constructor() {
    super(SIGNING_IMAGES_TOO_LARGE_MESSAGE);
    this.name = 'SigningImagesTooLargeError';
  }
}

/**
 * Transition a draft envelope into SENT, mint signing tokens for each
 * recipient, and dispatch the "your turn" email to whoever is up first.
 *
 *   - SEQUENTIAL routing: only the recipient with the lowest signingOrder
 *     gets emailed initially. advanceEnvelope() handles handoff after each
 *     recipient signs.
 *   - PARALLEL routing: every SIGNER recipient is emailed at once.
 */
export async function sendEnvelope(args: {
  ctx: AuthnContext;
  envelopeId: string;
}): Promise<SendEnvelopeResult> {
  const env = await prisma.envelope.findFirst({
    where: { id: args.envelopeId, orgId: args.ctx.orgId, deletedAt: null },
    include: {
      recipients: { orderBy: { signingOrder: 'asc' }, include: { signatures: { select: { imagePngBase64: true } } } },
      fields: true,
      items: { orderBy: { order: 'asc' } },
      meta: true,
    },
  });
  if (!env) throw new Error('Envelope not found');
  authorize(args.ctx, 'envelope:send', { orgId: env.orgId, createdById: env.createdById });
  if (env.status !== 'DRAFT') {
    throw new Error('Envelope must be in DRAFT to send');
  }
  if (isPastDeadline(env.expiresAt)) throw new Error('Envelope has expired');
  if (env.items.length === 0) throw new Error('Envelope has no documents');
  if (env.recipients.length === 0) throw new Error('Envelope has no recipients');
  // SIGNERs, WITNESSes, and IN_PERSON_SIGNERs all fill signature fields.
  // APPROVERs gate routing without filling fields. Require at least one
  // actionable recipient and required fields when any field-filler exists.
  type ActionableRole = 'SIGNER' | 'APPROVER' | 'WITNESS' | 'IN_PERSON_SIGNER';
  const isActionable = (role: string): role is ActionableRole =>
    role === 'SIGNER' || role === 'APPROVER' || role === 'WITNESS' || role === 'IN_PERSON_SIGNER';
  const isFieldFiller = (role: string) =>
    role === 'SIGNER' || role === 'WITNESS' || role === 'IN_PERSON_SIGNER';
  const actionableRecipients = env.recipients.filter((r) => isActionable(r.recipientRole));
  if (actionableRecipients.length === 0) {
    throw new Error('Envelope has no signer, witness, or approver recipients');
  }
  const hasFieldFiller = env.recipients.some((r) => isFieldFiller(r.recipientRole));
  if (hasFieldFiller && env.fields.filter((f) => f.required).length === 0) {
    throw new Error('Envelope has no required fields');
  }
  for (const r of env.recipients.filter((rec) => isFieldFiller(rec.recipientRole))) {
    const has = env.fields.some((f) => f.recipientId === r.id);
    if (!has) throw new Error(`Recipient ${r.email} has no fields assigned`);
  }
  // Sealing runs after the last signature, so a document it could not
  // process must be refused now. Uploads were checked already, but items
  // reused from a template or public form, and documents stored before the
  // seal caps existed, were not.
  const canonical = await assertEnvelopeItemsSealable(env.items);
  // A field must be on a page its document has, counted on the canonical
  // copy (what signers are shown and the seal stamps). Fields arriving by
  // template, clone or API instance skip the builder's own check.
  const itemPages = new Map(env.items.map((item, i) => [item.id, { title: item.title, pages: canonical[i]!.pageCount }]));
  for (const field of env.fields) {
    const item = itemPages.get(field.envelopeItemId);
    if (item && (field.page < 1 || field.page > item.pages)) {
      throw new FieldCapError(`A field is on page ${field.page} of "${item.title}", which has ${item.pages} page(s).`);
    }
  }
  // The seal's image budget, over what is already on the envelope (STAMP
  // images and any stored signatures); signing checks it again per submission.
  assertSealImagesFit(env.recipients, env.fields, () => {
    throw new EnvelopeNotSealableError(
      'The stamp and signature images on this envelope are too large to seal together. Use fewer or smaller stamp images.',
    );
  });
  // Fields can also arrive by template or API instance, which skip `addField`.
  assertFieldCaps(env.fields.map((f) => ({ document: f.envelopeItemId, page: f.page })));
  assertPatternFieldCap(env.fields.map((f) => ({ recipient: f.recipientId, pattern: fieldMetaPattern(f.meta) })));
  // Conditions and formulas: only ones the server can enforce from values it
  // settles itself (fields/rules.ts). The builder refuses the rest when it
  // saves; clones, templates and API instances arrive here unchecked.
  assertFieldRulesEnforceable(storedFieldRules({ fields: env.fields, recipients: env.recipients, routingMode: env.routingMode }));
  // Defaults and the read-only flag only where the signing page shows the
  // value as the text it submits (fields/defaults.ts); likewise unchecked
  // when a clone, template or API instance arrives here.
  assertFieldDefaultsAllowed(env.fields);
  // Time the envelope's patterns now (off this thread, in the senders' lane),
  // so that its first signer does not wait for it. Nothing is refused here
  // for a slow one: a sender saving a pattern is told then, and these may be
  // a template's or a clone's, stored before patterns were timed, whose
  // public form or bulk send would stop working. Signing still runs a slow
  // one on each value, under a short limit. The sender is warned, by field.
  const warnings = await slowStoredPatternWarnings(
    env.fields.flatMap((f) => {
      const pattern = fieldMetaPattern(f.meta);
      if (pattern === undefined) return [];
      return [{ where: fieldPlace(f.type, f.page, itemPages.get(f.envelopeItemId)?.title), pattern }];
    }),
    { sender: env.orgId, context: 'sent' },
  );
  if (warnings.length > 0) {
    log.warn({ envelopeId: env.id, fields: warnings.length }, 'envelope sent with field patterns timed as slow');
  }
  // The seal copies the whole audit chain into its manifest and refuses one
  // over its ceiling. A draft edited so often that its chain is already most
  // of the way there is refused now, while nobody has signed anything; so is
  // one with more recipients, or more fields and recipients together, than
  // the chain keeps room to record the signing of (audit/chain-budget.ts).
  try {
    assertSignerReserve(env.fields.length, env.recipients.length);
    await assertChainSendable(env.id);
  } catch (err) {
    if (err instanceof SignerReserveError) throw new EnvelopeNotSealableError(err.message);
    if (!(err instanceof AuditChainTooLargeError)) throw err;
    throw new EnvelopeNotSealableError(
      'This envelope has been edited too many times to be sent: its audit trail would be too large to seal. Clone it and send the copy.',
    );
  }

  const initialRecipients =
    env.routingMode === 'PARALLEL'
      ? actionableRecipients
      : actionableRecipients.slice(0, 1);

  // The sender and the organisation as they are now: recorded with the send,
  // and what the sealed audit page prints.
  const shownSender = await prisma.user.findUnique({ where: { id: env.createdById }, select: { name: true, email: true } });
  const shownOrg = await prisma.organisation.findUnique({ where: { id: env.orgId }, select: { name: true } });

  // Its sealed file counts against the organisation's storage budget from
  // the send, and must fit now: refused before anyone signs, never at the seal.
  const releaseSendStorage = await admitSendStorage(env.orgId, env.id);
  await commitWithEnvelopeEvents(env.id, async (tx, record) => {
    // Two concurrent sends must not both dispatch invites.
    const { count } = await tx.envelope.updateMany({
      where: { id: env.id, status: 'DRAFT' },
      data: { status: 'SENT', sentAt: new Date() },
    });
    if (count === 0) throw new Error('Envelope must be in DRAFT to send');
    await record({
      envelopeId: env.id,
      type: 'envelope.sent',
      actorUserId: args.ctx.userId,
      data: {
        routingMode: env.routingMode,
        recipientCount: env.recipients.length,
        // What the signers will be shown, and the seal will copy: each
        // document's canonical copy, ensured by the check above.
        documents: env.items.map((item, i) => ({ itemId: item.id, canonicalSha256: canonical[i]!.sha256 })),
        // From this envelope on, every signing and skip commits to what the
        // seal will stamp for it (audit/binding.ts), and the seal and the
        // verifier hold a recipient listed as signed to such an event.
        binding: ENVELOPE_BINDING_VERSION,
        // And what no signing covers: who the recipients are, where every
        // field sits, what the fields of recipients who never sign hold, the
        // title, and the sender and organisation as the audit page prints
        // them. A recipient added, replaced or removed later records the
        // layout again with that change.
        layout: await envelopeLayoutInTx(tx, env.id),
        title: titleDigest(env.title),
        sender: shownSender ? { name: clampAuditText(shownSender.name, AUDIT_ACTOR_TEXT_MAX_BYTES), email: clampAuditText(shownSender.email, AUDIT_ACTOR_TEXT_MAX_BYTES) } : null,
        org: clampAuditText(shownOrg?.name ?? null, AUDIT_ACTOR_TEXT_MAX_BYTES),
      },
    });
  }).finally(releaseSendStorage);

  const sender = await prisma.user.findUnique({ where: { id: env.createdById } });
  const org = await prisma.organisation.findUnique({ where: { id: env.orgId } });
  // If the org sets a sender display name, use it; otherwise the user's name.
  const senderName = org?.senderEmailFromName?.trim() || sender?.name || 'A DocuRidge sender';

  const subjectOverride = env.meta?.emailSubject ?? undefined;
  for (const recipient of initialRecipients) {
    await dispatchSigningInvite({
      envelopeId: env.id,
      orgId: env.orgId,
      recipientId: recipient.id,
      recipientEmail: recipient.email,
      recipientName: recipient.name,
      senderName,
      documentTitle: env.title,
      message: env.message ?? undefined,
      expiresAt: env.expiresAt ?? undefined,
      emailSubjectOverride: subjectOverride,
      emailFooter: org?.emailFooter ?? undefined,
      brandColor: org?.brandColor ?? undefined,
    }, recipient.tokenJti);
  }

  // Move from SENT to IN_PROGRESS the moment we've dispatched at least one
  // invite, unless a decline, void or expiry already closed it meanwhile.
  await prisma.envelope.updateMany({
    where: { id: env.id, status: 'SENT' },
    data: { status: 'IN_PROGRESS' },
  });
  return { warnings };
}

/** A recipient sent a reminder more recently than this is not sent another. */
const REMINDER_THROTTLE_MS = 60_000;

/**
 * Re-dispatch the signing email to whoever is up next, with a new link that
 * turns off the one they hold. Owner-scoped like resending every link
 * (`envelope:remind`): the envelope's creator, or an ADMIN of its org.
 * Throttled to once per minute per recipient, and the throttle is claimed
 * with one conditional update before anything is minted or mailed, so
 * requests at the same moment cannot each pass it.
 */
export async function sendReminderToNextSigner(args: {
  ctx: AuthnContext;
  envelopeId: string;
}): Promise<{ recipientId: string; recipientName: string }> {
  const env = await prisma.envelope.findFirst({
    where: { id: args.envelopeId, orgId: args.ctx.orgId, deletedAt: null },
    include: {
      recipients: { orderBy: { signingOrder: 'asc' } },
      meta: true,
    },
  });
  if (!env) throw new Error('Envelope not found');
  // Before anything is read further, written or mailed: a SENDER who did not
  // create the envelope may not replace its signers' links, as for resend,
  // void and correct.
  authorize(args.ctx, 'envelope:remind', { orgId: env.orgId, createdById: env.createdById });

  if (env.status !== 'SENT' && env.status !== 'IN_PROGRESS') {
    throw new Error('Reminders are only available while the envelope is awaiting signature.');
  }
  if (isPastDeadline(env.expiresAt)) {
    await expireEnvelope(env.id);
    throw new Error('This envelope has expired, so no reminder was sent.');
  }

  // Find the next pending actionable recipient (SIGNER / WITNESS /
  // IN_PERSON_SIGNER / APPROVER). Sequential = lowest-ordered NOT_SIGNED.
  const pendingRecipients = env.recipients.filter(
    (r) => (r.recipientRole === 'SIGNER' || r.recipientRole === 'APPROVER'
            || r.recipientRole === 'WITNESS' || r.recipientRole === 'IN_PERSON_SIGNER')
      && r.signingStatus === 'NOT_SIGNED',
  );
  // A failed parallel invite must be retryable even while an earlier
  // recipient who received their email is still waiting to sign.
  const nextSigner = (env.routingMode === 'PARALLEL'
    ? pendingRecipients.find((r) => r.sendStatus === 'FAILED' || r.sendStatus === 'BOUNCED')
    : undefined) ?? pendingRecipients[0];
  if (!nextSigner) {
    throw new Error('No pending signer to remind.');
  }

  // The reminder's mail is recorded after it is sent (`email.sent`), so
  // whether the chain can record it is checked now: a reminder that could
  // not be recorded is not mailed. Past the chain's append ceiling each
  // signer has a few such mails in the room kept for signers, so one whose
  // invite failed or whose link expired can still be sent a new link.
  await assertReinviteAllowed(env.id, nextSigner.id);

  // The 1-minute throttle, claimed: one statement moves lastReminderSentAt
  // only if it is older than the throttle, so of requests at the same moment
  // exactly one goes on, and the rest are told a reminder was just sent.
  const pendingRow = { id: nextSigner.id, envelopeId: env.id, signingStatus: 'NOT_SIGNED' } as const;
  const claimedAt = new Date();
  const claim = await prisma.recipient.updateMany({
    where: {
      ...pendingRow,
      OR: [{ lastReminderSentAt: null }, { lastReminderSentAt: { lt: new Date(claimedAt.getTime() - REMINDER_THROTTLE_MS) } }],
    },
    data: { lastReminderSentAt: claimedAt },
  });
  if (claim.count === 0) {
    if (await prisma.recipient.findFirst({ where: pendingRow, select: { id: true } })) {
      throw new Error('A reminder was just sent. Try again in a minute.');
    }
    throw new RecipientChangedError(RECIPIENT_CHANGED_MESSAGE);
  }
  // Until a new link is pinned nothing has been mailed, so whatever stops the
  // reminder before then (a pin that does not apply, or anything that throws)
  // puts back the throttle this claim took, only on the row as the claim left
  // it: never over a later claim, nor onto a row that changed hands.
  let holderEmail: string | undefined;
  const giveBackClaim = () =>
    prisma.recipient.updateMany({
      where: { id: nextSigner.id, lastReminderSentAt: claimedAt, ...(holderEmail ? { email: holderEmail } : {}) },
      data: { lastReminderSentAt: nextSigner.lastReminderSentAt },
    });
  let pinnedReminder: { holder: { email: string; name: string }; minted: Awaited<ReturnType<typeof mintSigningToken>>; senderName: string };
  try {
    // Who the row is addressed to and which link it holds as of the claim:
    // the pin below is conditional on exactly these, so a replacement, a
    // reassignment or a resend in between makes it fail instead of being
    // overwritten. A row that changed hands since the claim is not found.
    const holder = await prisma.recipient.findFirst({
      where: { ...pendingRow, lastReminderSentAt: claimedAt },
      select: { email: true, name: true, tokenJti: true },
    });
    if (!holder) throw new RecipientChangedError(RECIPIENT_CHANGED_MESSAGE);
    holderEmail = holder.email;

    const sender = await prisma.user.findUnique({ where: { id: env.createdById } });
    const senderName = sender?.name ?? 'A DocuRidge sender';

    // Reminders use a distinct template that prefixes "Reminder:" and has body
    // copy explicitly explaining this is a follow-up. Mint a fresh signing URL.
    const minted = await mintSigningToken({
      envelopeId: env.id,
      recipientId: nextSigner.id,
      notAfter: env.expiresAt,
    });
    const pinned = await pinSigningToken({
      envelopeId: env.id,
      recipientId: nextSigner.id,
      expect: { email: holder.email, tokenJti: holder.tokenJti },
      minted,
    });
    if (!pinned) throw new RecipientChangedError(RECIPIENT_CHANGED_MESSAGE);
    pinnedReminder = { holder, minted, senderName };
  } catch (err) {
    await giveBackClaim().catch(() => undefined);
    throw err;
  }
  const { holder, minted, senderName } = pinnedReminder;

  const org = await prisma.organisation.findUnique({ where: { id: env.orgId } });
  const url = `${getEnv().PUBLIC_URL}/sign/${encodeURIComponent(minted.token)}`;
  const tmpl = envelopeReminderTemplate({
    recipientName: holder.name,
    senderName,
    documentTitle: env.title,
    signingUrl: url,
    customSubject: env.meta?.emailSubject ?? undefined,
    message: env.message ?? undefined,
    expiresAt: env.expiresAt ?? undefined,
    emailFooter: org?.emailFooter ?? undefined,
    brandColor: org?.brandColor ?? undefined,
  });
  const result = await sendMail({
    to: holder.email,
    subject: tmpl.subject,
    text: tmpl.text,
    html: tmpl.html,
    orgId: env.orgId,
    envelopeId: env.id,
    recipientId: nextSigner.id,
  });

  await prisma.recipient.update({
    where: { id: nextSigner.id },
    data: result.delivered
      ? { sendStatus: 'SENT', sentAt: new Date() }
      : { sendStatus: 'FAILED' },
  });

  await recordEnvelopeEvent({
    envelopeId: env.id,
    type: result.delivered ? 'email.sent' : 'email.failed',
    actorUserId: args.ctx.userId,
    actorRecipientId: nextSigner.id,
    actorEmail: holder.email,
    data: { reminder: true, messageId: result.messageId },
  });

  if (!result.delivered) {
    throw new Error(result.refusedByAllowlist
      ? 'The email was not delivered because the recipient is blocked by the email allowlist. Contact your administrator.'
      : 'The email was not delivered. Your document is saved; try Send reminder again in a minute.');
  }

  return { recipientId: nextSigner.id, recipientName: holder.name };
}

interface DispatchArgs {
  envelopeId: string;
  orgId: string;
  recipientId: string;
  recipientEmail: string;
  recipientName: string;
  senderName: string;
  documentTitle: string;
  message?: string;
  expiresAt?: Date;
  emailSubjectOverride?: string;
  emailFooter?: string;
  brandColor?: string | null;
}

/**
 * Exported for envelope correction (correctEnvelopeAction): adding or
 * replacing a recipient on a sent envelope dispatches the invite through
 * exactly the same mint + pin + template + mail path as the initial send.
 *
 * The pin is compare-and-set (see `pinSigningToken`): when the row is no
 * longer pending or no longer addressed to `recipientEmail` (or no longer
 * holds `expectedTokenJti`, when given), a concurrent request won and has
 * already dealt with the link, so nothing is pinned and no mail goes out.
 *
 * `audit` names the dashboard user who asked for this mail, when one did
 * (resending links, see ./resend-links): the mail's event then carries that
 * user and `audit.data`.
 */
export async function dispatchSigningInvite(
  args: DispatchArgs,
  expectedTokenJti?: string | null,
  audit?: InviteAudit,
): Promise<InviteOutcome> {
  const minted = await mintSigningToken({
    envelopeId: args.envelopeId,
    recipientId: args.recipientId,
    notAfter: args.expiresAt,
  });
  const pinned = await pinSigningToken({
    envelopeId: args.envelopeId,
    recipientId: args.recipientId,
    expect: { email: args.recipientEmail, tokenJti: expectedTokenJti },
    minted,
  });
  if (!pinned) {
    log.warn(
      { envelopeId: args.envelopeId, recipientId: args.recipientId },
      'recipient or envelope changed before its invite was pinned; invite not sent',
    );
    return { pinned: false, jti: null, previousJti: expectedTokenJti, mail: 'none', recorded: false };
  }
  return { ...(await deliverSigningInvite(args, minted, audit)), previousJti: expectedTokenJti };
}

export interface InviteAudit {
  actorUserId: string;
  data?: Record<string, unknown>;
}

/**
 * Exactly what one invite did, so that a caller never has to guess it from
 * the recipient row afterwards (which another request may have changed).
 */
export interface InviteOutcome {
  /** This call replaced the recipient's link. False: the row or the envelope had changed, and nothing was written or mailed. */
  pinned: boolean;
  /** The jti this call pinned; null when it pinned nothing. */
  jti: string | null;
  /** The jti the pin was conditional on, and so replaced. Undefined when the caller did not name one. */
  previousJti: string | null | undefined;
  /** What the mail backend did with the invite: took it, refused it, or failed; 'none' when no mail was attempted. */
  mail: 'accepted' | 'refused' | 'threw' | 'none';
  /** The mail's `email.sent` / `email.failed` event is in the audit chain. */
  recorded: boolean;
}

/** An envelope a signing link may be issued on: awaiting signature and not past its deadline. */
export function openEnvelopeFilter(now: Date = new Date()): Prisma.EnvelopeWhereInput {
  return { status: { in: ['SENT', 'IN_PROGRESS'] }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
}

/**
 * The one statement that puts a signing link on a recipient row, for every
 * path that issues one: the invite at send and advance, a reminder, a resend,
 * a correction's invite, a replacement or reassignment (`rebindRecipient`),
 * the in-app "Sign now" link. Compare-and-set: the write only applies while
 * the row is still pending on this envelope, still addressed to
 * `expect.email` (the person the caller is about to hand the link to) and,
 * unless `expect.tokenJti` is undefined, still holds the jti the caller read.
 * Returns false, having written nothing, when a concurrent sign, decline,
 * reassignment, correction or re-pin won, so a stale caller can neither undo
 * a newer pin nor hand out a live link to someone else's row.
 *
 * The same statement requires the envelope to be open: awaiting signature
 * and not past its deadline. Voiding, a decline by another signer and expiry
 * close the envelope without touching its other recipient rows, which stay
 * NOT_SIGNED; without this, a path that was already under way would still
 * pin a link, and mail "please sign", for a document that had just been
 * closed. Inside a transaction (`client`) the condition is evaluated in the
 * serialised section, after any void or decline that committed before it.
 *
 * `minted: null` clears the link (a replacement that sends no invite).
 */
export async function pinSigningToken(args: {
  client?: Prisma.TransactionClient;
  envelopeId: string;
  recipientId: string;
  expect: { email: string; tokenJti?: string | null };
  minted: Pick<MintedSigningToken, 'jti' | 'expiresAt'> | null;
  data?: Prisma.RecipientUpdateManyMutationInput;
}): Promise<boolean> {
  const { count } = await (args.client ?? prisma).recipient.updateMany({
    where: {
      id: args.recipientId,
      envelopeId: args.envelopeId,
      signingStatus: 'NOT_SIGNED',
      email: args.expect.email,
      ...(args.expect.tokenJti !== undefined ? { tokenJti: args.expect.tokenJti } : {}),
      envelope: openEnvelopeFilter(),
    },
    data: {
      ...args.data,
      tokenJti: args.minted?.jti ?? null,
      currentTokenExpiresAt: args.minted?.expiresAt ?? null,
    },
  });
  return count > 0;
}

/**
 * Mail an invite for a token that is already pinned on the recipient, and
 * say what happened. Never throws: once the mail backend has the message the
 * link is out, and a failure to note that on the row or in the chain must
 * not look like a failed mail to the caller.
 */
async function deliverSigningInvite(
  args: DispatchArgs,
  minted: MintedSigningToken,
  audit?: InviteAudit,
): Promise<Omit<InviteOutcome, 'previousJti'>> {
  const env = getEnv();
  const url = `${env.PUBLIC_URL}/sign/${encodeURIComponent(minted.token)}`;
  const tmpl = envelopeSentTemplate({
    recipientName: args.recipientName,
    senderName: args.senderName,
    documentTitle: args.documentTitle,
    signingUrl: url,
    message: args.message,
    expiresAt: args.expiresAt,
    emailFooter: args.emailFooter,
    brandColor: args.brandColor ?? undefined,
  });
  const subject = args.emailSubjectOverride?.trim() || tmpl.subject;
  let result: Awaited<ReturnType<typeof sendMail>> | null = null;
  try {
    result = await sendMail({
      to: args.recipientEmail,
      subject,
      text: tmpl.text,
      html: tmpl.html,
      orgId: args.orgId,
      envelopeId: args.envelopeId,
      recipientId: args.recipientId,
    });
  } catch (err) {
    log.error(
      { envelopeId: args.envelopeId, recipientId: args.recipientId, err: err instanceof Error ? err.message : String(err) },
      'signing invite could not be handed to the mail backend',
    );
  }
  const delivered = result?.delivered === true;

  // The signing link must be pinned before dispatch, but SENT describes the
  // mail result. Keep failed delivery on the existing envelope so retrying
  // from its detail page cannot create another envelope or duplicate invites.
  // Only while the row still holds this link: a newer pin's status is not ours to set.
  try {
    await prisma.recipient.updateMany({
      where: { id: args.recipientId, tokenJti: minted.jti },
      data: delivered ? { sendStatus: 'SENT', sentAt: new Date() } : { sendStatus: 'FAILED' },
    });
  } catch (err) {
    log.error(
      { envelopeId: args.envelopeId, recipientId: args.recipientId, err: err instanceof Error ? err.message : String(err) },
      'signing invite mailed, but its send status could not be saved',
    );
  }

  let recorded = false;
  try {
    await recordEnvelopeEvent({
      envelopeId: args.envelopeId,
      type: delivered ? 'email.sent' : 'email.failed',
      ...(audit ? { actorUserId: audit.actorUserId } : {}),
      actorRecipientId: args.recipientId,
      actorEmail: args.recipientEmail,
      data: { ...audit?.data, messageId: result?.messageId, refusedByAllowlist: result?.refusedByAllowlist },
    });
    recorded = true;
  } catch (err) {
    log.error(
      { envelopeId: args.envelopeId, recipientId: args.recipientId, delivered, err: err instanceof Error ? err.message : String(err) },
      'signing invite mail could not be recorded in the audit chain',
    );
  }
  return { pinned: true, jti: minted.jti, mail: delivered ? 'accepted' : result ? 'refused' : 'threw', recorded };
}

/**
 * Resolve a signing token to its envelope/recipient, with the data the
 * signing page needs. Validates: token sig, expiry, single-use jti
 * (returns 'consumed' if already used), envelope status, recipient status.
 *
 * The checks run on the envelope's status and recipient rows alone; the
 * documents and fields are loaded only for a link that passes them, and then
 * only this recipient's own fields. A used, superseded or closed link reads
 * nothing else. Another recipient's field values are read only where this
 * recipient's conditions and formulas name them (field-sources.ts), and the
 * page is handed only what those rules make of them.
 */
export type SigningEnvelope = NonNullable<Awaited<ReturnType<typeof loadSigningEnvelope>>>;

type SigningRefusal = 'invalid' | 'consumed' | 'expired' | 'envelope_closed' | 'recipient_done' | 'wrong_turn';

export async function loadSigningSession(token: string): Promise<
  | { ok: true; envelope: SigningEnvelope; recipient: SigningEnvelope['recipients'][number]; jti: string }
  | { ok: false; reason: SigningRefusal }
> {
  const claims = await verifySigningToken(token);
  if (!claims) return { ok: false, reason: 'invalid' };
  const state = await prisma.envelope.findUnique({
    where: { id: claims.envelopeId },
    select: { id: true, status: true, expiresAt: true, routingMode: true, recipients: true },
  });
  if (!state) return { ok: false, reason: 'invalid' };
  const refusal = await signingRefusal(state, claims);
  if (refusal) return { ok: false, reason: refusal };

  const envelope = await loadSigningEnvelope(claims.envelopeId, claims.recipientId);
  if (!envelope) return { ok: false, reason: 'invalid' };
  const recipient = envelope.recipients.find((r) => r.id === claims.recipientId);
  if (!recipient) return { ok: false, reason: 'invalid' };
  return { ok: true, envelope, recipient, jti: claims.jti };
}

/** Why a signing link may not be used now, from the envelope's status and recipients; null if it may. */
async function signingRefusal(
  envelope: {
    id: string;
    status: EnvelopeStatus;
    expiresAt: Date | null;
    routingMode: string;
    recipients: Array<{
      id: string; recipientRole: string; signingOrder: number; signingStatus: string;
      tokenJti: string | null; currentTokenExpiresAt: Date | null;
    }>;
  },
  claims: { recipientId: string; jti: string },
): Promise<SigningRefusal | null> {
  const recipient = envelope.recipients.find((r) => r.id === claims.recipientId);
  if (!recipient) return 'invalid';

  if (
    envelope.status !== 'SENT' &&
    envelope.status !== 'IN_PROGRESS'
  ) {
    return 'envelope_closed';
  }
  if (isPastDeadline(envelope.expiresAt)) {
    await expireEnvelope(envelope.id);
    return 'expired';
  }
  if (recipient.signingStatus === 'SIGNED') {
    return 'recipient_done';
  }
  if (recipient.signingStatus === 'DECLINED') {
    return 'recipient_done';
  }
  if (recipient.signingStatus === 'SKIPPED') {
    // Sender's routing rule excluded this recipient.
    return 'recipient_done';
  }
  // Single-use: once tokenJti is set on the recipient, only THAT jti is
  // valid. A NEW token with a different jti is rejected.
  //
  // Invariant this guard relies on: every mint site pins tokenJti to its
  // own newly minted jti (see dispatchSigningInvite, sendReminderToNextSigner,
  // mintFreshTokenForRecipient, and sign-now-actions.ts), so the newest
  // minted token is always the only valid one. A non-null mismatch here
  // therefore means the presented token was superseded by a later mint for
  // the same recipient, not that the recipient never opened anything. A null
  // tokenJti means no live link exists (e.g. a sender replacement that sent no
  // invite), so any token presented for that row is a superseded one.
  if (recipient.tokenJti !== claims.jti) {
    return 'consumed';
  }
  if (recipient.currentTokenExpiresAt && recipient.currentTokenExpiresAt.getTime() < Date.now()) {
    return 'expired';
  }

  // Sequential turn check. APPROVER / WITNESS / IN_PERSON_SIGNER all gate
  // routing identically to SIGNER — all four must complete (or be skipped
  // / declined) before a later recipient's turn arrives.
  if (envelope.routingMode === 'SEQUENTIAL') {
    const earlier = envelope.recipients.filter(
      (r) =>
        (r.recipientRole === 'SIGNER' || r.recipientRole === 'APPROVER'
         || r.recipientRole === 'WITNESS' || r.recipientRole === 'IN_PERSON_SIGNER') &&
        r.signingOrder < recipient.signingOrder &&
        r.signingStatus !== 'SIGNED' &&
        r.signingStatus !== 'SKIPPED',
    );
    if (earlier.length > 0) return 'wrong_turn';
  }
  return null;
}

function isPastDeadline(expiresAt: Date | null | undefined): boolean {
  return !!expiresAt && expiresAt.getTime() <= Date.now();
}

/**
 * Move an awaiting-signature envelope whose deadline has passed to EXPIRED
 * and record `envelope.expired`. Idempotent: the conditional update only
 * matches once, so concurrent callers record a single event. An envelope
 * with no pending routing recipient is left alone: everyone signed before
 * the deadline and only its seal is outstanding.
 */
export async function expireEnvelope(envelopeId: string): Promise<void> {
  await commitWithEnvelopeEvents(envelopeId, async (tx, record) => {
    const now = new Date();
    const { count } = await tx.envelope.updateMany({
      where: {
        id: envelopeId,
        status: { in: ['SENT', 'IN_PROGRESS'] },
        expiresAt: { lte: now },
        // Only while someone still has to act. An envelope whose signers are
        // all done is waiting on its seal (which failed, or is in flight);
        // expiring it would strand those signatures beyond retryEnvelopeSealing.
        recipients: { some: { recipientRole: { in: [...ACTIONABLE_ROLES] }, signingStatus: 'NOT_SIGNED' } },
      },
      data: { status: 'EXPIRED' },
    });
    if (count > 0) {
      await record({ envelopeId, type: 'envelope.expired', data: { expiredAt: now.toISOString() } });
    }
  });
}

/**
 * Where-clause for a write made by a request authenticated with a signing
 * token: it only matches while the row is still pending on this envelope and
 * still pinned to `jti`, the token the request presented. The session check
 * ran earlier, outside any transaction, so a reassignment, correction,
 * reminder or sign-now may have re-pinned the row since; such a request must
 * change nothing, and above all never write its superseded jti back.
 */
function heldBy(args: { envelopeId: string; recipientId: string; jti: string }) {
  return {
    id: args.recipientId,
    envelopeId: args.envelopeId,
    signingStatus: 'NOT_SIGNED' as const,
    tokenJti: args.jti,
  };
}

/**
 * Mark the recipient's link opened. Returns false, recording nothing, when
 * the row no longer holds `jti` (the link was superseded after the page
 * checked it); the caller then treats the link as used. Never writes
 * tokenJti: every mint site pins it, and the newest pin must win.
 *
 * The page calls this on every load, and loading it needs only the link, so
 * `recipient.opened` is one of the events the chain thins (`EVENT_POLICY`,
 * audit/chain-budget.ts): a holder's first view is always in the chain, and
 * a later one when their last recorded view is older than a window that
 * starts at an hour; a reload in between only moves the row's `openedAt`.
 * This still returns true for those.
 */
export async function recordRecipientOpened(args: {
  envelopeId: string;
  recipientId: string;
  jti: string;
  ipAddress: string;
  userAgent: string;
}): Promise<boolean> {
  return commitWithEnvelopeEvents(args.envelopeId, async (tx, record) => {
    const { count } = await tx.recipient.updateMany({
      where: heldBy(args),
      data: {
        readStatus: 'OPENED',
        openedAt: new Date(),
        ipAddress: args.ipAddress,
        userAgent: args.userAgent,
      },
    });
    if (count === 0) return false;
    // Read under the row lock just taken: the person this link belongs to.
    const opener = await tx.recipient.findUnique({
      where: { id: args.recipientId },
      select: { email: true, name: true },
    });
    await record({
      envelopeId: args.envelopeId,
      type: 'recipient.opened',
      actorRecipientId: args.recipientId,
      actorEmail: opener?.email,
      actorName: opener?.name,
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
    });
    return true;
  });
}

/**
 * Record e-sign consent for the holder of `jti`. Returns false, writing
 * nothing, when the row no longer holds that link: consent is per person, and
 * a superseded link must not consent for whoever replaced its holder.
 *
 * Consent is recorded once per holder: a repeat by a holder whose consent is
 * already on the row returns true and writes nothing, so replaying the
 * request neither appends `recipient.consent_given` again nor moves the time
 * the row says consent was given. (A reassignment or replacement clears the
 * row's consent, so the next holder's is recorded.)
 */
export async function recordConsent(args: {
  envelopeId: string;
  recipientId: string;
  jti: string;
  ipAddress: string;
  userAgent: string;
  disclosureVersion: string;
}): Promise<boolean> {
  return commitWithEnvelopeEvents(args.envelopeId, async (tx, record) => {
    const { count } = await tx.recipient.updateMany({
      where: { ...heldBy(args), consentGivenAt: null },
      data: {
        consentGivenAt: new Date(),
        consentDisclosureVersion: args.disclosureVersion,
        ipAddress: args.ipAddress,
        userAgent: args.userAgent,
      },
    });
    if (count === 0) {
      // Already consented (nothing to add), or no longer this link's row: a
      // no-op write under the same compare-and-set tells which.
      const held = await tx.recipient.updateMany({ where: heldBy(args), data: { signingStatus: 'NOT_SIGNED' } });
      return held.count > 0;
    }
    await record({
      envelopeId: args.envelopeId,
      type: 'recipient.consent_given',
      actorRecipientId: args.recipientId,
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
      data: { disclosureVersion: args.disclosureVersion },
    });
    return true;
  });
}

/** A recipient's uploaded file, staged in storage (see `stageRecipientAttachment`). */
export interface StagedRecipientFile {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string;
  filename: string;
  commit(): Promise<void>;
}

/**
 * Record `file` as the attachment for the holder of `jti` on ATTACHMENT field
 * `fieldId`, replacing any earlier upload. The upload ran after the session
 * check and can take a while, so the write is compare-and-set like every
 * other token-authorised write: it only applies while the recipient is still
 * pending and pinned to `jti` (`heldBy`), the envelope still awaits
 * signatures, and the field is still this recipient's attachment field. The
 * file is moved into place only then, inside the transaction. Returns false,
 * having written nothing, otherwise; the caller discards the staged file.
 *
 * Each upload, a replacement included, appends `recipient.attachment_uploaded`
 * (field, recipient, stored filename, sha256, size, MIME type) to the audit
 * chain in the same transaction, so the sealed manifest records every file a
 * signer attached independently of the drawn audit page. Those events also
 * count the uploads: past `ATTACHMENT_MAX_UPLOADS_PER_FIELD` for this
 * recipient and field since the row last changed hands (`recipient.reassigned`,
 * or an `envelope.corrected` that replaced the recipient), this throws
 * AttachmentValidationError (`too_many_uploads`) having written nothing.
 *
 * A replacement leaves the earlier file unreferenced. Once the transaction
 * has committed, `releaseSupersededAttachment` deletes it unless another row
 * still uses it (files are content-addressed per org). The audit chain keeps
 * the replaced file's name, hash and size; its bytes are gone.
 */
export async function attachRecipientFile(args: {
  envelopeId: string;
  recipientId: string;
  jti: string;
  fieldId: string;
  file: StagedRecipientFile;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<boolean> {
  const { file } = args;
  const cap = getAttachmentUploadCap();
  const outcome = await commitWithEnvelopeEvents(args.envelopeId, async (tx, record) => {
    // A no-op write: it takes the recipient row lock with the CAS condition,
    // so a concurrent sign, decline, reassignment or re-pin is serialised
    // with this, and the envelope write below takes the envelope row lock in
    // the same order the signing commit does.
    const held = await tx.recipient.updateMany({
      where: heldBy(args),
      data: { signingStatus: 'NOT_SIGNED' },
    });
    if (held.count === 0) return { recorded: false as const };
    const open = await tx.envelope.updateMany({
      where: { id: args.envelopeId, status: { in: AWAITING_SIGNATURE } },
      data: { updatedAt: new Date() },
    });
    if (open.count === 0) return { recorded: false as const };
    const field = await tx.field.findFirst({
      where: { id: args.fieldId, envelopeId: args.envelopeId, recipientId: args.recipientId, type: 'ATTACHMENT' },
      select: { id: true },
    });
    if (!field) return { recorded: false as const };

    // Under the recipient row lock, so concurrent uploads by this recipient
    // are counted one after another. The audit events already record every
    // accepted upload (and are never deleted), so no separate counter is kept.
    // A reassignment or a sender's correction rewrites this row in place for
    // another person, keeping its id, so only uploads since the latest one
    // count. They are ordered by `seq`, which is handed out under the chain
    // lock in chain order, not by `createdAt`: a wall-clock stamp taken
    // outside that lock (a prepared event carries one set before its
    // append), which two transactions can write out of order or equal.
    const rebound = await lastChangeOfHands(tx, args.envelopeId, args.recipientId);
    const priorUploads = await tx.auditEvent.count({
      where: {
        envelopeId: args.envelopeId,
        type: 'recipient.attachment_uploaded',
        actorRecipientId: args.recipientId,
        data: { path: ['fieldId'], equals: args.fieldId },
        ...(rebound !== null ? { seq: { gt: rebound } } : {}),
      },
    });
    // Thrown, not returned, so the transaction rolls back: the recipient
    // no-op that took the lock and the envelope's updatedAt bump are undone
    // with it, and a refused upload writes nothing.
    if (priorUploads >= cap) {
      throw new AttachmentValidationError(
        'too_many_uploads',
        `This field accepts at most ${cap} uploads, and that limit has been reached. The file you uploaded last is kept.`,
      );
    }
    const previous = await tx.fieldAttachment.findUnique({
      where: { fieldId: args.fieldId },
      select: { storagePath: true },
    });
    // Who holds the row now (read under its lock): the row's id is reused
    // when it changes hands, so the event names the person who supplied the
    // file, and the seal attributes it to them (attachment-holder.ts).
    const holder = await tx.recipient.findUnique({ where: { id: args.recipientId }, select: { name: true, email: true } });

    // Locks the chain after the recipient and envelope rows, as the signing
    // commit does; before the file moves, so a seal fence refusing the
    // append (the transaction is then run again) leaves nothing behind.
    await record({
      envelopeId: args.envelopeId,
      type: 'recipient.attachment_uploaded',
      actorRecipientId: args.recipientId,
      actorEmail: holder?.email ?? null,
      actorName: holder?.name ?? null,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
      data: {
        fieldId: args.fieldId,
        recipientId: args.recipientId,
        filename: file.filename,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
      },
    });
    // Taken before the file is looked for and moved into place, and held
    // until the row naming it commits: a cleanup of the same path waits, or
    // has already deleted the file, which `commit` then puts back.
    await lockAttachmentPath(tx, file.relativePath);
    await file.commit();
    const row = {
      recipientId: args.recipientId,
      filename: file.filename,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      storagePath: file.relativePath,
    };
    // One row per field (@unique fieldId): a re-upload replaces the earlier one.
    await tx.fieldAttachment.upsert({
      where: { fieldId: args.fieldId },
      update: { ...row, uploadedAt: new Date() },
      create: { fieldId: args.fieldId, ...row },
    });
    const superseded = previous && previous.storagePath !== file.relativePath ? previous.storagePath : null;
    return { recorded: true as const, superseded };
  });
  if (!outcome.recorded) return false;
  // Only now that the replacement is committed: the transaction above could
  // still have been retried or rolled back.
  if (outcome.superseded) await releaseSupersededAttachment(outcome.superseded);
  return true;
}

/**
 * Advisory-lock class of attachment storage paths (the two-key form, whose
 * key space is separate from the single-key audit-chain locks).
 */
const ATTACHMENT_PATH_LOCK_CLASS = 0x41_54_43_48; // "ATCH"

/** Longest a cleanup waits for an upload holding the same path (within the 5 s transaction default). */
const ATTACHMENT_CLEANUP_LOCK_TIMEOUT_MS = 2_000;

/**
 * Hold the lock on an attachment storage path until `tx` ends. An upload
 * takes it before moving its file into place and keeps it until the row
 * naming the path commits; the cleanup of a superseded file takes it before
 * counting the rows that name the path. A content-addressed file is
 * therefore never deleted between another upload finding it present (and
 * discarding its own copy) and that upload's row committing.
 */
async function lockAttachmentPath(tx: Prisma.TransactionClient, relativePath: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ATTACHMENT_PATH_LOCK_CLASS}::int4, hashtext(${relativePath}))`;
}

/**
 * Delete the file a replacement upload superseded, if no FieldAttachment
 * row references it any more (another field or envelope in the org may hold
 * the same bytes). Runs after the upload's transaction committed, in its own
 * short transaction under the path's lock. Best effort: a failure is logged
 * and leaves the file in place, and never fails the upload.
 */
async function releaseSupersededAttachment(relativePath: string): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${ATTACHMENT_CLEANUP_LOCK_TIMEOUT_MS}ms`}, true)`;
      await lockAttachmentPath(tx, relativePath);
      const references = await tx.fieldAttachment.count({ where: { storagePath: relativePath } });
      if (references === 0) await removeAttachmentFile(relativePath);
    });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err), storagePath: relativePath },
      'could not delete superseded attachment file',
    );
  }
}

/**
 * Record a successful access-code unlock for a recipient whose sender set
 * an access code. Part of the audit chain — counsel may need to show not
 * just that the recipient signed, but that they held the second factor.
 */
export async function recordAccessCodeUnlock(args: {
  envelopeId: string;
  recipientId: string;
  /** The person the row is addressed to: who unlocked, and whose repeats the chain thins (chain-budget.ts). */
  recipientEmail?: string;
  ipAddress: string;
  userAgent: string;
}): Promise<void> {
  await recordEnvelopeEvent({
    envelopeId: args.envelopeId,
    type: 'recipient.access_code_unlocked',
    actorRecipientId: args.recipientId,
    actorEmail: args.recipientEmail,
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  });
}

export interface SigningResult {
  envelopeStatus: 'IN_PROGRESS' | 'COMPLETED';
  /**
   * Every recipient is done, but the sealed document is not stored: it could
   * not be built (the envelope stays IN_PROGRESS, every signature committed)
   * or it could not be saved after the envelope was completed. Either way an
   * `envelope.seal_failed` event tells the sender, who can retry
   * (`retryEnvelopeSealing`).
   */
  sealFailed?: true;
}

/**
 * `at` as YYYY-MM-DD (the form DATE fields store and the seal prints) on the
 * calendar of `timeZone`, or of UTC when that is missing, a name this
 * runtime does not know, or a UTC offset: the zone comes from the signer's
 * browser. Intl accepts any offset up to ±23:59, which would let a signer
 * date the field the day before, the day of or the day after at any
 * instant; named zones run from UTC-12 to UTC+14, as real places do.
 */
function calendarDateIn(at: Date, timeZone: string | undefined): string {
  const parts = { year: 'numeric', month: '2-digit', day: '2-digit' } as const;
  const inZone = (zone: string) => new Intl.DateTimeFormat('en-US', { ...parts, timeZone: zone });
  let format: Intl.DateTimeFormat;
  try {
    format = inZone(timeZone || 'UTC');
    // Judged on the zone Intl resolved, not the text posted: Intl also reads
    // an offset written with U+2212 MINUS SIGN, and reports it with '-'.
    if (/^[+-]/.test(format.resolvedOptions().timeZone)) format = inZone('UTC');
  } catch {
    format = inZone('UTC');
  }
  const part = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
  return `${part.year}-${part.month}-${part.day}`;
}

/**
 * Submit field values + signature image. Atomically writes Field.value rows,
 * captures the Signature, marks the Recipient as SIGNED, and either
 * advances to the next recipient or completes (sealing) the envelope.
 */
/**
 * Field types that store no value from a submission: marks kept apart from
 * field values (SIGNATURE, INITIALS, stored as signature rows), a file
 * (ATTACHMENT, stored as an attachment row) and the sender's own STAMP and
 * LINE. NOTE and DECLINE are dropped from a submission outright.
 */
const STORES_NO_VALUE: ReadonlySet<string> = new Set(['SIGNATURE', 'INITIALS', 'ATTACHMENT', 'STAMP', 'LINE']);

export async function completeRecipientSigning(args: {
  envelopeId: string;
  recipientId: string;
  /** jti of the signing token that authorised this submission. */
  jti: string;
  ipAddress: string;
  userAgent: string;
  fieldValues: Record<string, string>;
  signatureImagePngBase64?: string;
  typedSignature?: string;
  signatureFont?: string;
  initialsImagePngBase64?: string;
  typedInitials?: string;
  initialsFont?: string;
  /** Dashboard user signed in on this request, if any. */
  sessionUserId?: string | null;
  /**
   * The signer's IANA time zone, as their browser reports it. It only picks
   * the calendar day DATE fields show; missing or unknown means UTC.
   */
  timeZone?: string;
}): Promise<SigningResult> {
  // The signing instant: the recipient's signedAt, and the day their DATE fields carry.
  const now = new Date();
  // Only this recipient's own fields: other recipients' values (their
  // drawings among them) are read below just for the fields this
  // recipient's conditions and formulas name.
  const recipient = await prisma.recipient.findUnique({
    where: { id: args.recipientId },
    include: {
      envelope: {
        select: {
          orgId: true,
          // Who signs before whom decides which other fields a rule may read (fields/visibility.ts).
          routingMode: true,
          recipients: { select: { id: true, name: true, email: true, recipientRole: true, signingOrder: true, signingStatus: true } },
          fields: {
            where: { recipientId: args.recipientId },
            select: { id: true, recipientId: true, type: true, page: true, required: true, value: true, defaultValue: true, meta: true },
          },
        },
      },
    },
  });
  if (!recipient || recipient.envelopeId !== args.envelopeId) {
    throw new Error('Recipient not found');
  }

  // Persist field values and the signature.
  const fields = recipient.envelope.fields.filter((f) => f.recipientId === recipient.id);

  // Values only for this recipient's own fields, and so no more of them than
  // it has fields: refused before any work is done per submitted key.
  const typeById = new Map(fields.map((f) => [f.id, f.type]));
  if (!submittedKeysAreOwnFields(args.fieldValues, new Set(typeById.keys()))) {
    throw new Error(FOREIGN_FIELD_VALUES_MESSAGE);
  }

  // DRAWING values are image data URLs, size-checked by the submit action.
  for (const [fieldId, v] of Object.entries(args.fieldValues)) {
    if (typeById.get(fieldId) === 'DRAWING') continue;
    if (v.length > MAX_FIELD_VALUE_LENGTH) throw new Error('A field value is too long.');
  }

  // The seal draws these values with WinAnsi fonts, which encode no control
  // characters. Tab becomes a space and an ADDRESS (the one multi-line field)
  // keeps its line breaks, as LF; any other control character is refused
  // here, before anything is stored, rather than failing the seal later.
  for (const [fieldId, v] of Object.entries(args.fieldValues)) {
    const type = typeById.get(fieldId);
    if (type === 'DRAWING') continue;
    const text = toDrawableText(v, { multiline: type === 'ADDRESS' });
    if (text === null) throw new Error(UNSUPPORTED_TEXT_MESSAGE);
    args.fieldValues[fieldId] = text;
  }
  for (const typed of [args.typedSignature, args.typedInitials]) {
    if (typed !== undefined && !isSingleLineText(typed)) throw new Error(UNSUPPORTED_TEXT_MESSAGE);
  }
  // A sender's option or default, normalised as a submitted value is, to compare with one.
  const asSubmitted = (text: string, type: string) => toDrawableText(text, { multiline: type === 'ADDRESS' }) ?? text;

  // Pre-load attachment rows so the required-check can see what's uploaded.
  // A file the row's previous holder attached is not this holder's and
  // counts as missing (a change of hands removes them since 2026-11-22; an
  // envelope open before then can still hold one).
  const attachmentRows = await prisma.fieldAttachment.findMany({
    where: { fieldId: { in: fields.map((f) => f.id) } },
    select: { fieldId: true, sha256: true },
  });
  const inheritedAttachments = await inheritedAttachmentFields(prisma, args.envelopeId, recipient.id, attachmentRows);
  const attachmentByFieldId = new Set(attachmentRows.filter((a) => !inheritedAttachments.has(a.fieldId)).map((a) => a.fieldId));

  // The values below are settled before visibility is worked out, since they
  // can decide a condition.
  //
  // A read-only field carries the sender's text whatever is posted. The seal
  // draws `value` only and the default lives apart from it, so a missing or
  // empty submission would seal the field blank: the default takes its place.
  // Only on a type whose value the signing page shows as that text, and a
  // DATE's only if it is a date (fields/defaults.ts): elsewhere the flag and
  // the default (stored before they were refused at send) are not read, as
  // the signing page does not read them.
  const lockedDefault = (f: (typeof fields)[number]) =>
    fieldReadOnly(f.type, f.meta, f.defaultValue) ? fieldDefault(f.type, f.defaultValue) : undefined;
  for (const f of fields) {
    if (!fieldReadOnly(f.type, f.meta, f.defaultValue)) continue;
    const posted = args.fieldValues[f.id];
    const given = lockedDefault(f);
    if (!given) {
      if (posted) throw new Error(`Field "${f.type}" is read-only and cannot be modified`);
      continue;
    }
    const locked = toDrawableText(given, { multiline: f.type === 'ADDRESS' });
    if (locked === null) throw new Error(UNSUPPORTED_TEXT_MESSAGE);
    if (posted && posted !== locked) {
      throw new Error(`Field "${f.type}" is read-only and cannot be modified`);
    }
    args.fieldValues[f.id] = locked;
  }
  // A CHECKBOX is 'true' (checked) or empty or missing (unchecked): the only
  // values the signing page posts and the seal draws. Any other string would
  // pass the required check while the seal draws an empty box, and could meet
  // a condition or routing rule the page never could.
  for (const f of fields) {
    if (f.type !== 'CHECKBOX') continue;
    const v = args.fieldValues[f.id];
    if (v !== undefined && v !== '' && v !== 'true') {
      throw new Error(`Field "${f.type}" must be checked or left unchecked`);
    }
  }
  // A DATE field is the signing date: the server's day at `now`, on the
  // signer's calendar, whatever was posted. As on the signing page, an
  // optional DATE is dated only when the signer filled it in, and a required
  // one always is. A sender's locked default stands.
  const today = calendarDateIn(now, args.timeZone);
  for (const f of fields) {
    if (f.type !== 'DATE') continue;
    if (lockedDefault(f)) continue;
    if (f.required || args.fieldValues[f.id]) args.fieldValues[f.id] = today;
  }

  // APPROVE / NOTE / DECLINE / NAME / EMAIL: the server's own value, set
  // before any condition or formula reads it, so a tampered submission can
  // neither forge identity or stamp text nor steer visibility with a value
  // that is then replaced. The client may include any string.
  const approvalTs = new Date().toISOString();
  for (const f of fields) {
    if (f.type === 'APPROVE') {
      // Only keep an APPROVE value if the client actually submitted one
      // (signaling the recipient clicked the field). Then overwrite with
      // the server-trusted attestation containing the real recipient name.
      if (args.fieldValues[f.id]) {
        args.fieldValues[f.id] = `Approved by ${recipient.name} at ${approvalTs}`;
      }
    } else if (f.type === 'NOTE') {
      // Display-only; we use the sender-configured noteText for stamping
      // (handled by the seal layer reading meta.noteText) so we don't need
      // to keep a value here.
      delete args.fieldValues[f.id];
    } else if (f.type === 'DECLINE') {
      // The DECLINE field is a UI shortcut into the global decline flow. If
      // a recipient is submitting (not declining), they didn't click it —
      // strip any stale value.
      delete args.fieldValues[f.id];
    } else if (STORES_NO_VALUE.has(f.type) && args.fieldValues[f.id] !== undefined) {
      // Their value is not a string the signing page shows (a mark, a file,
      // the sender's stamp or line): nothing posted for one is stored, so
      // none is drawn or recorded as the signer's.
      args.fieldValues[f.id] = '';
    } else if ((f.type === 'NAME' || f.type === 'EMAIL') && args.fieldValues[f.id] !== undefined) {
      // The seal draws the recipient row; what is stored says the same.
      args.fieldValues[f.id] = f.type === 'NAME' ? recipient.name : recipient.email;
    }
  }

  // Visibility and FORMULA values: one computation (fields/visibility.ts),
  // the one the signing page runs, over the values settled above and, for
  // fields of other recipients that this recipient's conditions and
  // formulas name, over what is stored for them (field-sources.ts, which
  // reads only those fields). A hidden field gives every rule that names it
  // an empty value, and a FORMULA is worked out, never taken from the post.
  const self: RuleRecipient = {
    id: recipient.id, name: recipient.name, email: recipient.email,
    recipientRole: recipient.recipientRole, signingOrder: recipient.signingOrder,
  };
  const others: RuleRecipient[] = (recipient.envelope.recipients ?? []).filter((r) => r.id !== recipient.id);
  const routingMode = recipient.envelope.routingMode ?? 'SEQUENTIAL';
  const ruleFields = fields.map((f) => ({
    id: f.id, type: f.type, recipientId: recipient.id, meta: f.meta, value: args.fieldValues[f.id] ?? null,
  }));
  const outside = await loadOutsideSources({
    envelopeId: args.envelopeId, recipient: self, ownFields: ruleFields, recipients: [self, ...others], routingMode,
  });
  const states = resolveFieldStates({ fields: ruleFields, recipients: [self], routingMode, outside });
  const isVisible = (f: { id: string }) => states.isVisible(f.id);
  for (const f of fields) {
    // A hidden field's value is dropped, so the sealed PDF never stamps a
    // stale "show-if" answer; required and property checks skip it below.
    if (!isVisible(f)) delete args.fieldValues[f.id];
    else if (f.type === 'FORMULA') args.fieldValues[f.id] = states.valueOf(f.id);
  }

  // Required-field check: SIGNATURE / INITIALS each have their own
  // adopted-mark slot. NAME / EMAIL are auto-filled. JOB_TITLE is text-y.
  // APPROVER recipients have no fields; their action is the approval click,
  // recorded by the call into completeRecipientSigning itself — skip the
  // entire field-enforcement loop for them.
  const hasSignature = !!args.signatureImagePngBase64 || !!args.typedSignature;
  const hasInitials = !!args.initialsImagePngBase64 || !!args.typedInitials;
  const isApprover = recipient.recipientRole === 'APPROVER';
  for (const f of fields) {
    if (isApprover) break;
    if (!f.required) continue;
    if (!isVisible(f)) continue; // hidden → not required
    if (f.type === 'SIGNATURE') {
      if (!hasSignature) throw new Error('Required signature not filled');
      continue;
    }
    if (f.type === 'INITIALS') {
      if (!hasInitials) throw new Error('Required initials not filled');
      continue;
    }
    if (f.type === 'NAME' || f.type === 'EMAIL' || f.type === 'FORMULA' || f.type === 'NOTE') {
      // Auto-filled by the system or display-only — always satisfied.
      continue;
    }
    if (f.type === 'DECLINE') {
      // Recipient never *needs* to click decline; if they're submitting,
      // they didn't decline. Skip the required check unconditionally.
      continue;
    }
    if (f.type === 'APPROVE') {
      // Required APPROVE = recipient must explicitly click the approve
      // stamp before submitting. Value carries the timestamped attestation.
      const v = args.fieldValues[f.id];
      if (!v) {
        throw new Error('Required approval not given');
      }
      continue;
    }
    if (f.type === 'ATTACHMENT') {
      if (!attachmentByFieldId.has(f.id)) {
        throw new Error('Required attachment not uploaded');
      }
      continue;
    }
    if (f.type === 'CHECKBOX') {
      // Checked is 'true' and nothing else (enforced above).
      if (args.fieldValues[f.id] !== 'true') throw new Error('Required field CHECKBOX not checked');
      continue;
    }
    // A required DATE was dated above (or holds its locked default), so it
    // passes the check below.
    const v = args.fieldValues[f.id];
    if (v === undefined || v === '') {
      throw new Error(`Required field ${f.type} not filled`);
    }
  }

  // Per-field property enforcement (server-side — client-side is UX only).
  // Reject sender-locked read-only fields whose value differs from the
  // configured default. Reject values that exceed charLimit / fail pattern /
  // exceed numeric min/max. These mirror the ValueModal client checks.
  //
  // A sender's pattern is never run on this thread. Each field's pattern is
  // queued where it used to run, and the queue is checked afterwards in a
  // worker, inside one time budget for the submission (pattern-server.ts).
  // The first failure in field order is still the one reported: the queue
  // stops at the first field another check refuses.
  const patternJobs: Array<FieldPatternJob & { field: (typeof fields)[number]; message?: string }> = [];
  const checkFieldProperties = (f: (typeof fields)[number]): void => {
    if (!isVisible(f)) return; // hidden → enforcement irrelevant
    const v = args.fieldValues[f.id];
    if (v === undefined || v === '') return;
    const meta = (f.meta && typeof f.meta === 'object' ? f.meta : {}) as {
      readOnly?: boolean; charLimit?: number;
      patternMessage?: string; min?: number; max?: number;
      options?: string[];
    };
    if ((f.type === 'DROPDOWN' || f.type === 'RADIO')) {
      const opts = Array.isArray(meta.options) ? meta.options : [];
      if (!opts.some((o) => asSubmitted(o, f.type) === v)) {
        throw new Error(`Field "${f.type}" value is not in the allowed options`);
      }
    }
    if (fieldReadOnly(f.type, f.meta, f.defaultValue) && v !== asSubmitted(lockedDefault(f) ?? '', f.type)) {
      throw new Error(`Field "${f.type}" is read-only and cannot be modified`);
    }
    if (meta.charLimit && v.length > meta.charLimit) {
      throw new Error(`Field "${f.type}" exceeds character limit of ${meta.charLimit}`);
    }
    if (f.type === 'NUMBER') {
      const n = Number(v);
      if (Number.isNaN(n)) {
        throw new Error(`Field "${f.type}" must be a number`);
      }
      if (meta.min !== undefined && n < meta.min) {
        throw new Error(`Field "${f.type}" is below minimum ${meta.min}`);
      }
      if (meta.max !== undefined && n > meta.max) {
        throw new Error(`Field "${f.type}" exceeds maximum ${meta.max}`);
      }
    }
    const pattern = fieldMetaPattern(f.meta);
    if (pattern && f.type !== 'DRAWING') {
      // A value is matched only up to a length a typed field needs: what a
      // pattern costs grows with a power of the value's length, and the
      // signer picks the value. A longer one fails the format rule here.
      if (v.length > MAX_PATTERNED_VALUE_LENGTH) {
        throw new Error(patternedValueTooLongMessage(`Field "${f.type}" on page ${f.page}`));
      }
      patternJobs.push({
        pattern,
        value: v,
        field: f,
        message: typeof meta.patternMessage === 'string' ? meta.patternMessage : undefined,
      });
    }
  };
  let propertyError: unknown;
  try {
    for (const f of fields) checkFieldProperties(f);
  } catch (err) {
    propertyError = err;
  }
  // A pattern that cannot be checked refuses the submission; it is not waved
  // through, or a signer could dodge a sender's format rule with a value
  // chosen to be slow. Nothing is stored and the link stays good. The signer
  // is told it is the sender's rule and, where one pattern is to blame, which
  // field; the log line names the envelope and field for the operator.
  //
  // The check is counted against the sender (the envelope's organisation),
  // whose patterns these are: one sender's patterns hold one worker at a
  // time. A submission that runs out of time is counted against whoever
  // sent the values: this recipient, and this client address for this
  // envelope only (an address is shared by many people), wait before their
  // next is run. It counts against the sender only once several different
  // clients have met it.
  const patterns = await evaluateFieldPatterns(
    patternJobs.map(({ pattern, value }) => ({ pattern, value })),
    {
      sender: recipient.envelope.orgId ?? args.envelopeId,
      recipient: recipient.id,
      client: args.ipAddress || undefined,
      envelope: args.envelopeId,
    },
  );
  if (patterns.status === 'mismatch') {
    const job = patternJobs[patterns.index]!;
    throw new Error(job.message || `Field "${job.field.type}" does not match required format`);
  }
  // One pattern ran out its own limit on this value: the general limit, or
  // the short one a pattern already timed as slow runs under. The value is
  // not accepted unchecked (a signer could then skip the sender's rule with
  // a value chosen to be slow); it fails this field's format check, and the
  // signer is told what can be done: nearly always another value works, and
  // where none does only the sender can help, by sending the document again,
  // since a sent envelope's fields cannot be changed.
  if (patterns.status === 'timeout') {
    const { field } = patternJobs[patterns.index]!;
    log.warn(
      { envelopeId: args.envelopeId, fieldId: field.id, knownSlow: patterns.knownSlow },
      'field pattern evaluation timed out',
    );
    throw new Error(
      `Field "${field.type}" on page ${field.page} could not be checked against its required format: the sender's format rule takes too long on this value. Try a different value. If no value is accepted, ask the sender to void this document and send it again with the rule corrected.`,
    );
  }
  if (patterns.status === 'budget') {
    log.warn(
      { envelopeId: args.envelopeId, recipientId: recipient.id, patternedFields: patternJobs.length },
      'field pattern evaluation ran out of its budget for the submission',
    );
    throw new Error(
      "Your entries could not be checked against the sender's format rules in the time allowed, so nothing was recorded. Ask the sender to simplify the format rules on this document's fields.",
    );
  }
  if (patterns.status === 'cooldown') {
    throw new Error(
      "A recent submission could not be checked against the sender's format rules in the time allowed. Nothing was recorded. Wait a little before trying again.",
    );
  }
  // `starved`: the host was too busy to run the check in the time allowed.
  // That is the server's condition, not the sender's patterns or the
  // signer's values, and it is reported as such.
  if (patterns.status === 'busy' || patterns.status === 'starved') {
    if (patterns.status === 'starved') {
      log.warn({ envelopeId: args.envelopeId, recipientId: recipient.id }, 'field pattern worker was starved of CPU');
    }
    throw new Error('The server is busy checking other submissions. Nothing was recorded. Try again shortly.');
  }
  if (patterns.status === 'unavailable') {
    log.error({ envelopeId: args.envelopeId, recipientId: recipient.id }, 'field pattern worker failed');
    throw new Error("Your entries could not be checked against the sender's format rules. Nothing was recorded. Try again shortly.");
  }
  // Nothing but `ok` lets a submission past its patterns.
  if (patterns.status !== 'ok') {
    throw new Error("Your entries could not be checked against the sender's format rules. Nothing was recorded. Try again shortly.");
  }
  if (propertyError) throw propertyError;

  // The images this submission adds. On their own they can already be over
  // the byte budget; refuse that before reading what the envelope stores.
  const submittedDrawing = fields.some((f) => f.type === 'DRAWING' && !!args.fieldValues[f.id]);
  const addsImages = !!args.signatureImagePngBase64 || !!args.initialsImagePngBase64 || submittedDrawing;
  if (addsImages) {
    const drawings = fields
      .filter((f) => f.type === 'DRAWING')
      .map((f) => ({ type: f.type, value: args.fieldValues[f.id] || null }));
    const signatures = [{ imagePngBase64: args.signatureImagePngBase64 ?? null }, { imagePngBase64: args.initialsImagePngBase64 ?? null }];
    try {
      assertSealImageBytes(sealImageSet([{ signatures }], drawings));
    } catch (err) {
      if (isSealImageBudgetError(err)) throw new SigningImagesTooLargeError();
      throw err;
    }
  }

  const releasedAttachments = await commitWithEnvelopeEvents(args.envelopeId, async (tx, record) => {
    // Claim the row first: only a still-pending recipient holding the same
    // link can sign. A concurrent submit, reassignment (which re-pins the
    // jti) or removal makes this match nothing, and throwing rolls back the
    // whole transaction, so no Signature row or event is written for it.
    const claimed = await tx.recipient.updateMany({
      where: {
        id: recipient.id,
        envelopeId: args.envelopeId,
        signingStatus: 'NOT_SIGNED',
        tokenJti: args.jti,
      },
      data: { signingStatus: 'SIGNED', signedAt: now },
    });
    if (claimed.count === 0) throw new RecipientChangedError(LINK_NO_LONGER_VALID_MESSAGE);
    // Then the envelope: a signature only commits while the envelope still
    // awaits signatures. This write locks the envelope row, so a concurrent
    // decline (of any recipient), void, expiry or completion either committed
    // first and this matches nothing, or waits for this commit and re-checks.
    const stillOpen = await tx.envelope.updateMany({
      where: { id: args.envelopeId, status: { in: AWAITING_SIGNATURE } },
      data: { updatedAt: new Date() },
    });
    if (stillOpen.count === 0) throw new RecipientChangedError(ENVELOPE_CLOSED_MESSAGE);

    // Files a previous holder of this row attached, read again under the
    // row's lock: removed with this signing, so neither its binding nor the
    // seal lists them as this signer's. Released after the commit.
    const storedAttachments = await tx.fieldAttachment.findMany({
      where: { fieldId: { in: fields.map((f) => f.id) } },
      select: { fieldId: true, sha256: true, storagePath: true },
    });
    const notTheirs = await inheritedAttachmentFields(tx, args.envelopeId, recipient.id, storedAttachments);
    if (notTheirs.size > 0) await tx.fieldAttachment.deleteMany({ where: { fieldId: { in: [...notTheirs] } } });

    // The seal's image budgets, checked under the envelope's row lock so that
    // concurrent signers are counted together. Only a submission that adds an
    // image can take the envelope over them.
    if (addsImages) {
      const storedSignatures = await tx.signature.findMany({
        where: { recipient: { envelopeId: args.envelopeId } },
        select: { imagePngBase64: true },
      });
      // Only the field types `sealImageSet` takes an image from.
      const storedFields = await tx.field.findMany({
        where: { envelopeId: args.envelopeId, type: { in: ['DRAWING', 'STAMP'] } },
        select: { id: true, type: true, value: true, meta: true, recipientId: true },
      });
      const sealed = storedFields.map((f) => {
        const submitted = f.recipientId === recipient.id ? args.fieldValues[f.id] : undefined;
        return submitted !== undefined && submitted !== '' ? { ...f, value: submitted } : f;
      });
      const signatures = [
        ...storedSignatures,
        { imagePngBase64: args.signatureImagePngBase64 ?? null },
        { imagePngBase64: args.initialsImagePngBase64 ?? null },
      ];
      assertSealImagesFit([{ signatures }], sealed, () => {
        throw new SigningImagesTooLargeError();
      });
    }

    for (const f of fields) {
      const v = args.fieldValues[f.id];
      if (v !== undefined && v !== '') {
        await tx.field.update({
          where: { id: f.id },
          data: { value: v, filledAt: new Date() },
        });
      }
    }

    // Persist one Signature row for the canonical SIGNATURE adoption (if
    // any). We attach it to the first SIGNATURE field on this envelope so
    // the seal step has a fieldId anchor; the imagePngBase64 + typedSignature
    // get reused across every SIGNATURE field for this recipient at stamp time.
    if (hasSignature) {
      const signatureFieldId = fields.find((f) => f.type === 'SIGNATURE')?.id ?? null;
      await tx.signature.create({
        data: {
          recipientId: recipient.id,
          fieldId: signatureFieldId,
          imagePngBase64: args.signatureImagePngBase64 ?? null,
          typedSignature: args.typedSignature ?? null,
          typedFont: args.signatureFont ?? null,
          ipAddress: args.ipAddress,
          userAgent: args.userAgent,
        },
      });
    }
    // Initials are stored as a separate Signature row, anchored to the first
    // INITIALS field. Same recipient, distinct adopted mark.
    if (hasInitials) {
      const initialsFieldId = fields.find((f) => f.type === 'INITIALS')?.id ?? null;
      await tx.signature.create({
        data: {
          recipientId: recipient.id,
          fieldId: initialsFieldId,
          imagePngBase64: args.initialsImagePngBase64 ?? null,
          typedSignature: args.typedInitials ?? null,
          typedFont: args.initialsFont ?? null,
          ipAddress: args.ipAddress,
          userAgent: args.userAgent,
        },
      });
    }

    // What the seal will stamp for this recipient, as this transaction
    // stored it: the events below commit to it, so a row changed afterwards
    // no longer matches the chain and the seal refuses (audit/seal-binding.ts).
    // The claim above trusts `signingStatus`, an ordinary column; the append
    // of `recipient.signed` refuses a recipient the chain already records as
    // signed or skipped (`EnvelopeEventRepeatedError`), so a row set back to
    // NOT_SIGNED cannot have a second commitment recorded over changed rows.
    //
    // Which of the signer's fields were shown is part of what they signed
    // (`shown`): the seal draws only fields its own working-out shows, and
    // refuses where that differs. Where their rules read other recipients'
    // rows, those are read again here with the chain lock held (a
    // replacement or removal of a recipient holds it while it reads who has
    // signed: signing-binding.ts `assertNotASettledRuleInputInTx`), and must
    // give what this submission was checked against: a change of recipients
    // that committed since they were read refuses the signing, nothing
    // written, rather than record what the rows no longer give.
    const settled = await fieldStatesFromStoredSources(tx, { envelopeId: args.envelopeId, recipientId: recipient.id, ownFields: ruleFields });
    if (settled && fields.some((f) => settled.isVisible(f.id) !== isVisible(f)
        || (f.type === 'FORMULA' && isVisible(f) && settled.valueOf(f.id) !== states.valueOf(f.id)))) {
      throw new RecipientChangedError(FIELDS_CHANGED_MESSAGE);
    }
    const binding = await recipientBindingInTx(tx, recipient.id, new Set(fields.filter(isVisible).map((f) => f.id)));

    for (const f of fields) {
      const v = args.fieldValues[f.id];
      if (v !== undefined) {
        await record({
          envelopeId: args.envelopeId,
          type: 'recipient.field_filled',
          actorRecipientId: recipient.id,
          ipAddress: args.ipAddress,
          userAgent: args.userAgent,
          data: { fieldId: f.id, type: f.type, valueSha256: binding.valueSha256.get(f.id) ?? null },
        });
      }
    }
    await record({
      envelopeId: args.envelopeId,
      type: 'recipient.signed',
      actorRecipientId: recipient.id,
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
      data: {
        hasDrawnSignature: !!args.signatureImagePngBase64,
        hasTypedSignature: !!args.typedSignature,
        hasDrawnInitials: !!args.initialsImagePngBase64,
        hasTypedInitials: !!args.typedInitials,
        bound: binding.bound,
        // The field rules this submission was checked under: the seal draws
        // its fields by the same ones (fields/visibility.ts).
        visibility: FIELD_VISIBILITY_VERSION,
        // Its signing page showed the sender's content placed for every
        // other recipient who signs (fields/sender-content.ts): the seal
        // draws that content only where every signer's page showed it.
        senderContent: SENDER_CONTENT_VERSION,
      },
    });
    return storedAttachments.filter((a) => notTheirs.has(a.fieldId)).map((a) => a.storagePath);
  });
  for (const path of new Set(releasedAttachments)) await releaseSupersededAttachment(path);
  await saveAdoptedMarksAsDefaults(args, recipient.email, hasSignature, hasInitials);

  // Advance or complete.
  return advanceOrComplete(recipient.envelopeId, args.ipAddress, args.userAgent);
}

/**
 * When the recipient signs while logged in as themselves, save the adopted
 * signature/initials as their default so future ceremonies pre-fill. A
 * signing token alone never writes to an account: it only proves someone
 * holds the link. No consent checkbox: storing your own adoption is
 * implicit. Settings → Signatures exposes a Clear button.
 *
 * After the signing has committed, as one statement of its own: until
 * 2026-12 it was written inside the signing transaction, ahead of the
 * per-field audit appends, so the signer's account row stayed locked for the
 * rest of a transaction allowed 15 s, and every sign-in for that account
 * waited on the row (lockout.ts). Best-effort: the signature stands whether
 * or not its copy as a default is saved.
 */
async function saveAdoptedMarksAsDefaults(
  args: {
    sessionUserId?: string | null;
    signatureImagePngBase64?: string;
    typedSignature?: string;
    initialsImagePngBase64?: string;
    typedInitials?: string;
  },
  recipientEmail: string,
  hasSignature: boolean,
  hasInitials: boolean,
): Promise<void> {
  if (!args.sessionUserId || (!hasSignature && !hasInitials)) return;
  const userPatch: Record<string, string | null> = {};
  if (hasSignature) {
    userPatch.defaultSignaturePngBase64 = args.signatureImagePngBase64 ?? null;
    userPatch.defaultTypedSignature = args.typedSignature ?? null;
  }
  if (hasInitials) {
    userPatch.defaultInitialsPngBase64 = args.initialsImagePngBase64 ?? null;
    userPatch.defaultTypedInitials = args.typedInitials ?? null;
  }
  try {
    // Only the account the session is for, and only when it is the recipient's.
    await prisma.user.updateMany({
      where: { id: args.sessionUserId, email: recipientEmail.toLowerCase() },
      data: userPatch,
    });
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'could not save adopted marks as account defaults');
  }
}

async function advanceOrComplete(
  envelopeId: string,
  ipAddress: string,
  userAgent: string,
): Promise<SigningResult> {
  const env = await prisma.envelope.findUnique({
    where: { id: envelopeId },
    include: {
      recipients: { orderBy: { signingOrder: 'asc' } },
      createdBy: true,
    },
  });
  if (!env) throw new Error('Envelope vanished');
  // A decline, void or expiry that committed after this signature closed the
  // envelope: there is nothing to route or complete, and that outcome stands.
  if (!AWAITING_SIGNATURE.includes(env.status)) return { envelopeStatus: 'IN_PROGRESS' };

  // Conditional routing — apply *before* picking the next recipient. Any
  // NOT_SIGNED signer whose meta.condition is unmet against the current
  // field values is moved to SKIPPED with an audit event. The condition
  // can only reference earlier-signed fields by construction (the builder
  // restricts the source picker), so values are deterministic at this point.
  // Only the fields a pending recipient's condition names are read. The
  // condition is read as the layout records it (audit/binding.ts
  // `routingCondition`), and a skip is recorded only while the rows still
  // hold the one it was decided on (`assertSkipMatchesLayoutInTx`).
  const conditionSources = new Set<string>();
  for (const r of env.recipients) {
    if (r.signingStatus !== 'NOT_SIGNED') continue;
    const condition = routingCondition(r.meta);
    if (condition) conditionSources.add(condition.whenFieldId);
  }
  // A source gives the value the field rules give it (fields/visibility.ts),
  // as the signing of its own recipient settled it: empty if it was hidden,
  // its recipient's name for a NAME, a FORMULA worked out again, never a
  // posted string. Those rules may read other fields, so those are read too.
  const sourceFields = conditionSources.size > 0 ? await loadReferencedFields(env.id, [...conditionSources]) : new Map<string, RuleField>();
  const sourceStates = resolveFieldStates({
    fields: [...sourceFields.values()],
    // As the seal reads them: one who signed before these rules keeps theirs.
    recipients: sourceFields.size > 0 ? await withLegacySigners(env.id, env.recipients) : env.recipients,
    routingMode: env.routingMode,
  });
  const recipientById = new Map(env.recipients.map((r) => [r.id, r]));
  const skipsThisAdvance: { id: string; sourceFieldId: string; equals: string; actual: string }[] = [];
  for (const r of env.recipients) {
    if (r.recipientRole !== 'SIGNER' && r.recipientRole !== 'APPROVER'
        && r.recipientRole !== 'WITNESS' && r.recipientRole !== 'IN_PERSON_SIGNER') continue;
    if (r.signingStatus !== 'NOT_SIGNED') continue;
    const condition = routingCondition(r.meta);
    if (!condition) continue;
    // Only evaluate once the source is settled: its recipient has signed or
    // been skipped, or never signs. A condition on a recipient still to sign
    // defers to a later advance (sequential routing won't reach this
    // recipient until earlier ones complete); without this guard every
    // pending conditional recipient would be skipped at send time. A source
    // left empty is settled too, and read as empty: a box left unticked
    // meets "Unchecked". A source the envelope does not hold never skips.
    const src = sourceFields.get(condition.whenFieldId);
    if (!src) continue;
    const owner = recipientById.get(src.recipientId);
    if (!owner || (isSigningRole(owner.recipientRole) && owner.signingStatus === 'NOT_SIGNED')) continue;
    const actual = sourceStates.valueOf(src.id);
    if (conditionMet(src.type, actual, condition.equals)) continue;
    skipsThisAdvance.push({
      id: r.id,
      sourceFieldId: condition.whenFieldId,
      equals: condition.equals,
      actual,
    });
  }
  for (const s of skipsThisAdvance) {
    try {
      await commitWithEnvelopeEvents(env.id, async (tx, record) => {
        // Only a still-pending recipient is skipped; one who signed or declined
        // meanwhile keeps that outcome.
        const { count } = await tx.recipient.updateMany({
          where: { id: s.id, envelopeId: env.id, signingStatus: 'NOT_SIGNED' },
          data: { signingStatus: 'SKIPPED' },
        });
        if (count === 0) return;
        // The row's lock, then the chain's: the condition it is skipped on
        // must be the one the chain's latest layout records, or nothing is
        // written (a condition set or changed with no event).
        await assertSkipMatchesLayoutInTx(tx, env.id, {
          recipientId: s.id, condition: { whenFieldId: s.sourceFieldId, equals: s.equals },
        });
        await record({
          envelopeId: env.id,
          type: 'recipient.skipped_by_condition',
          actorRecipientId: s.id,
          data: {
            sourceFieldId: s.sourceFieldId,
            expected: s.equals,
            actual: s.actual,
            // The seal still draws a skipped recipient's fields (their name, a note, a stamp).
            bound: (await recipientBindingInTx(tx, s.id)).bound,
          },
        });
      });
    } catch (err) {
      // The chain already records this recipient as signed or skipped, yet
      // the row says NOT_SIGNED: the row was set back outside the app. The
      // skip was refused with nothing written; route nothing further on rows
      // that disagree with the chain (the seal would refuse them too). The
      // signing that led here has committed, so its signer is not told of a
      // failure that is not theirs.
      // Likewise rows that are not what the chain's latest layout records
      // (a routing condition among them): nothing written, nothing routed.
      if (err instanceof LayoutBindingError) {
        log.error({ envelopeId: env.id, recipientId: s.id, ...err.detail }, 'skip refused: the rows do not match the recorded layout');
        return { envelopeStatus: 'IN_PROGRESS' };
      }
      if (!(err instanceof EnvelopeEventRepeatedError)) throw err;
      log.error({ envelopeId: env.id, recipientId: s.id }, 'skip refused: the chain already records this recipient as signed or skipped');
      return { envelopeStatus: 'IN_PROGRESS' };
    }
  }
  // Re-fetch the latest actionable-recipient slice after marking skips.
  const signers = (await prisma.recipient.findMany({
    where: { envelopeId: env.id, recipientRole: { in: ['SIGNER', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER'] } },
    orderBy: { signingOrder: 'asc' },
  }));
  const remaining = signers.filter((r) => r.signingStatus === 'NOT_SIGNED');

  if (signers.every((r) => isSatisfied(r.signingStatus))) {
    const { result } = await completeEnvelope(env.id, { ipAddress, userAgent });
    return result;
  }

  // Advance: notify the next pending signer (sequential) — parallel mode
  // already invited everyone at send time so nothing more to do. (No one
  // pending yet not complete means a recipient declined: nothing to route.)
  if (env.routingMode === 'SEQUENTIAL' && remaining.length > 0) {
    const nextRecipient = remaining[0]!;
    // The pin below refuses a closed envelope; do not record an advance that
    // hands nobody a link. (A deadline that passed during this signing.)
    const stillOpen = await prisma.envelope.findFirst({ where: { id: env.id, ...openEnvelopeFilter() }, select: { id: true } });
    if (!stillOpen) {
      if (isPastDeadline(env.expiresAt)) await expireEnvelope(env.id);
      return { envelopeStatus: 'IN_PROGRESS' };
    }
    await recordEnvelopeEvent({
      envelopeId: env.id,
      type: 'envelope.advanced',
      data: { nextRecipientId: nextRecipient.id, signingOrder: nextRecipient.signingOrder },
    });
    // Need org branding (footer + color) for the next-recipient invite.
    const orgBrand = await prisma.organisation.findUnique({
      where: { id: env.orgId },
      select: { emailFooter: true, brandColor: true },
    });
    await dispatchSigningInvite({
      envelopeId: env.id,
      orgId: env.orgId,
      recipientId: nextRecipient.id,
      recipientEmail: nextRecipient.email,
      recipientName: nextRecipient.name,
      senderName: env.createdBy?.name ?? 'A DocuRidge sender',
      documentTitle: env.title,
      message: env.message ?? undefined,
      expiresAt: env.expiresAt ?? undefined,
      emailFooter: orgBrand?.emailFooter ?? undefined,
      brandColor: orgBrand?.brandColor ?? undefined,
    }, nextRecipient.tokenJti);
  }
  return { envelopeStatus: 'IN_PROGRESS' };
}

const ACTIONABLE_ROLES = ['SIGNER', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER'] as const;

/** A routing recipient no longer holds completion back. DECLINED never does. */
function isSatisfied(signingStatus: string): boolean {
  return signingStatus === 'SIGNED' || signingStatus === 'SKIPPED';
}

/**
 * Completion attempts before giving up. Each builds the seal, outside any
 * transaction, then claims it in a short one. Events appended during a build
 * (views, comments, downloads) make its claim stale, so the last attempt
 * raises the envelope's seal fence first: appends wait for it (holding no
 * database connection) until the claim commits, the chain head the build
 * reads stays put, and only a change to the recipients can still make it
 * stale. No lock is held across any build.
 */
const MAX_COMPLETION_ATTEMPTS = 3;
/**
 * PDF worker limits for the fenced build: at most 10 s waiting for a worker
 * plus 40 s of work, so a busy or timed-out worker fails as a clean build
 * failure (`envelope.seal_failed`, stage `build`) inside the fence's lease.
 * The unfenced attempts before it keep the configured limits.
 */
const FENCED_BUILD_QUEUE_MS = 10_000;
const FENCED_BUILD_TIMEOUT_MS = 40_000;
/**
 * What else the fenced attempt does inside its lease: the build's own reads
 * (the envelope rows and each document's canonical copy, in this process) and
 * the claim, a transaction of at most 15 s.
 */
const FENCED_READS_MS = 15_000;
const FENCED_CLAIM_MS = 15_000;
/**
 * The seal fence's lease: the fenced attempt's worst case, with half again
 * as margin. It starts once the fence holds, and must stay within
 * `MAX_SEAL_FENCE_MS` (`raiseSealFence` refuses more), which appends outwait.
 */
export const SEAL_FENCE_LEASE_MS =
  ((FENCED_BUILD_QUEUE_MS + FENCED_BUILD_TIMEOUT_MS + FENCED_READS_MS + FENCED_CLAIM_MS) * 3) / 2;

/**
 * `buildSealedEnvelope`, for a chain it can afford. The build reads the whole
 * audit chain into this process, copies it into the manifest and serializes
 * that several times over, so the chain is measured first, with one
 * aggregate query: one over the seal ceiling fails here, having loaded
 * nothing (`AuditChainTooLargeError`, recorded for the sender like any other
 * build failure). Every seal goes through this; nothing else calls the build.
 */
async function buildSealWithinChainBudget(args: Parameters<typeof buildSealedEnvelope>[0]): Promise<SealedBuild> {
  try {
    await assertChainSealable(args.envelopeId);
  } catch (err) {
    // Built with `completion`: the envelope still awaits completion, so its
    // sender can void it. Without: it is COMPLETED, and cannot be voided.
    if (err instanceof AuditChainTooLargeError) err.voidable = !!args.completion;
    throw err;
  }
  return buildSealedEnvelope(args);
}

function fencedBuildWorkerLimits(): { timeoutMs: number; queueMs: number } {
  return {
    timeoutMs: Math.min(pdfSealJobTimeoutMs(), FENCED_BUILD_TIMEOUT_MS),
    queueMs: Math.min(pdfWorkerQueueMs(), FENCED_BUILD_QUEUE_MS),
  };
}

interface CompletionActor {
  ipAddress?: string | null;
  userAgent?: string | null;
  actorUserId?: string | null;
}

/**
 * Seal and complete an envelope whose routing recipients have all signed or
 * been skipped. The steps run in this order, each only after the one before
 * it succeeded:
 *
 *   1. build: `buildSealedEnvelope` renders the sealed PDF and its signed
 *      manifest in memory. This is the expensive, failure-prone step (source
 *      parsing and the seal-limits.ts caps) and it has no side effects, so a
 *      failure leaves the envelope IN_PROGRESS with every signature
 *      committed; `envelope.seal_failed` records it for the sender. It runs
 *      outside any transaction, holding no lock (the last attempt behind the
 *      seal fence; see MAX_COMPLETION_ATTEMPTS).
 *   2. claim: `claimCompletion` writes COMPLETED and stores the build's
 *      precomputed `envelope.completed` (the event the seal already ends
 *      with) only while the envelope still awaits signatures, every routing
 *      recipient is SIGNED or SKIPPED, the recipients are still the ones the
 *      build recorded, and the audit chain head is still the one the build
 *      sealed. A decline, void or expiry that won the envelope row means the
 *      build is discarded; a recipient change (a sender correction) or any
 *      event appended since the build means it is rebuilt.
 *   3. persist: `persistSealedEnvelope` stores the file, the SealedDocument
 *      and `envelope.sealed`, idempotently. If it fails, the envelope is
 *      COMPLETED without its sealed copy; `envelope.seal_failed` records it
 *      and `retryEnvelopeSealing` finishes the job.
 *   4. notify: completion emails link to the sealed copy, so they go out
 *      only once this call stored it (exactly once, whichever attempt wins).
 *      The `envelope.completed` and `envelope.sealed` webhooks are dispatched
 *      together after step 3, so a receiver of `envelope.completed` normally
 *      finds the sealed document already in place. If step 3 failed,
 *      `envelope.completed` goes out alone (the payload never claims a sealed
 *      document) and `envelope.sealed` follows when a retry stores it, so
 *      receivers that fetch the PDF should key on `envelope.sealed`.
 */
async function completeEnvelope(
  envelopeId: string,
  actor: CompletionActor,
): Promise<{ result: SigningResult; error?: unknown }> {
  const events: AppendedEnvelopeEvent[] = [];
  try {
    for (let attempt = 1; attempt <= MAX_COMPLETION_ATTEMPTS; attempt++) {
      const fenced = attempt === MAX_COMPLETION_ATTEMPTS;
      // The fence's token, kept after lifting it: this call's own failure
      // record passes it, so it never waits on its own fence (if lifting
      // failed, the fence would otherwise hold it for the rest of the lease).
      let ownFence: string | undefined;
      let fence: string | null = null;
      if (fenced) {
        try {
          fence = await raiseSealFence(envelopeId, SEAL_FENCE_LEASE_MS);
          ownFence = fence ?? undefined;
        } catch (err) {
          await recordSealFailure(envelopeId, 'claim', err, events);
          return { result: { envelopeStatus: 'IN_PROGRESS', sealFailed: true }, error: err };
        }
        // A decline, void or expiry closed it meanwhile.
        if (!fence) return { result: { envelopeStatus: 'IN_PROGRESS' } };
      }
      // Lifted before anything this call records, and as soon as the claim is
      // settled; if lifting fails, the fence expires on its own.
      const liftFence = async () => {
        if (!fence) return;
        const token = fence;
        fence = null;
        await lowerSealFence(envelopeId, token).catch((err: unknown) => {
          log.warn({ envelopeId, err: err instanceof Error ? err.message : String(err) }, 'could not lift the seal fence');
        });
      };
      let build: SealedBuild;
      try {
        // Taken after the fence is up: every event the seal lists committed before it.
        build = await buildSealWithinChainBudget({
          envelopeId,
          completion: {
            completedAt: new Date(),
            actor: { ipAddress: actor.ipAddress, userAgent: actor.userAgent, actorUserId: actor.actorUserId },
          },
          ...(fenced ? { worker: fencedBuildWorkerLimits() } : {}),
        });
      } catch (err) {
        await liftFence();
        await recordSealFailure(envelopeId, 'build', err, events, ownFence);
        // No room or worker within the wait: tried again by itself, later
        // (seal-retry.ts), not left for the sender's "Retry sealing".
        if (isBusySealFailure(err)) scheduleBusySealRetry(envelopeId, () => retryBusyCompletion(envelopeId));
        return { result: { envelopeStatus: 'IN_PROGRESS', sealFailed: true }, error: err };
      }
      let claim: Awaited<ReturnType<typeof claimCompletion>>;
      try {
        claim = await claimCompletion({ build, collect: events });
      } catch (err) {
        build.release?.();
        await liftFence();
        // Not a lost race but a failure (database error, transaction
        // timeout, key lookup): nothing was claimed. Record it so the sender
        // sees it and can retry, and give the signer a clean answer.
        await recordSealFailure(envelopeId, 'claim', err, events, ownFence);
        return { result: { envelopeStatus: 'IN_PROGRESS', sealFailed: true }, error: err };
      }
      await liftFence();
      // A build that will not be persisted gives back the memory it holds
      // now (persisting gives it back itself: seal.ts, `release`).
      if (claim !== 'claimed') build.release?.();
      if (claim === 'lost') return { result: { envelopeStatus: 'IN_PROGRESS' } };
      if (claim === 'stale') continue;
      const persisted = await persistAndNotify(build, events);
      return persisted.outcome === 'failed'
        ? { result: { envelopeStatus: 'COMPLETED', sealFailed: true }, error: persisted.error }
        : { result: { envelopeStatus: 'COMPLETED' } };
    }
    const err = new Error('the envelope kept changing while it was being sealed');
    await recordSealFailure(envelopeId, 'claim', err, events);
    return { result: { envelopeStatus: 'IN_PROGRESS', sealFailed: true }, error: err };
  } finally {
    await publishEnvelopeEvents(events);
  }
}

/**
 * The later try of a completion whose build was busy (seal-retry.ts): the
 * completion itself, if the envelope still waits for it (every routing
 * recipient done, not declined, voided or expired meanwhile). Recorded as
 * the system's, with no person as its actor.
 */
async function retryBusyCompletion(envelopeId: string): Promise<void> {
  const env = await prisma.envelope.findUnique({ where: { id: envelopeId }, include: { recipients: true } });
  if (!env || env.deletedAt || !AWAITING_SIGNATURE.includes(env.status)) return;
  const routing = env.recipients.filter((r) => (ACTIONABLE_ROLES as readonly string[]).includes(r.recipientRole));
  if (!routing.every((r) => isSatisfied(r.signingStatus))) return;
  await completeEnvelope(env.id, { actorUserId: null });
}

/** Store a build; on success, send the completion emails it links to. */
async function persistAndNotify(
  build: SealedBuild,
  collect: AppendedEnvelopeEvent[],
): Promise<{ outcome: SealPersistOutcome } | { outcome: 'failed'; error: unknown }> {
  let outcome: SealPersistOutcome;
  try {
    outcome = await persistSealedEnvelope(build, { collect });
  } catch (err) {
    await recordSealFailure(build.envelopeId, 'persist', err, collect);
    return { outcome: 'failed', error: err };
  }
  if (outcome === 'sealed') await sendCompletionEmails(build.envelopeId);
  return { outcome };
}

/** Fixed text for a source document whose page tree sealing cannot read. */
const SEAL_STRUCTURE_MESSAGE = "A document's page structure is malformed in a way DocuRidge cannot seal";

/** Fixed text for a document whose stored copy the seal's copy checks refuse, when the worker found it and no title is known. */
const copyFaultMessage = (fault: CopyFault): string => `A document's stored copy ${COPY_FAULT_WORDS[fault]}`;
/** What a sender does about such a document: the same file, uploaded again, gets a copy the current version makes. */
const COPY_FAULT_REMEDY = 'Void the envelope and send it again with the document uploaded anew.';

/**
 * Audit data for a failed seal attempt. A cap the document exceeded is named,
 * with fixed text for it (see sealLimitMessage); a page tree sealing cannot
 * read is `structure`, with fixed text; a PDF worker failure is named
 * by its reason (`worker_busy`, `worker_timeout`, ...); any other error is
 * recorded only as `error`, since its message may carry storage paths. Logs
 * carry it all.
 *
 * `verdict` says what kind of cause it was, so that whoever shows the
 * failure does not have to guess from the reason whether retrying can help:
 *   'stored'   what the envelope stores was looked at and refused by this
 *              version's rules (a document, a stored copy, an image). The
 *              same seal fails the same way until the stored thing or the
 *              rules change: no retry by the sender, but an administrator
 *              may retry after an upgrade or a repair of storage.
 *   (absent)   nothing stored was judged: a busy or failed worker, an I/O
 *              or resource fault, a limit an administrator can raise, an
 *              unknown error. A retry may pass.
 */
function sealFailureData(stage: 'build' | 'claim' | 'persist', err: unknown): Record<string, unknown> {
  if (err instanceof PdfComplexityError && err.limit === 'seal_image_unreadable') {
    return { stage, reason: err.code, limit: err.limit, message: sealLimitMessage(err), verdict: 'stored' };
  }
  if (err instanceof PdfComplexityError || err instanceof PdfDecodeLimitError) {
    return { stage, reason: err.code, limit: err.limit, message: sealLimitMessage(err) };
  }
  // A document the seal could not take from its canonical copy is named:
  // its title comes from the database, not from the worker. One that could
  // not be read or made this time is a fault of storage, not a verdict.
  if (err instanceof CanonicalSealSourceError) {
    return err.source === 'unavailable'
      ? { stage, reason: 'storage', message: canonicalSealSourceUnavailableMessage(err.title) }
      : { stage, reason: 'structure', message: canonicalSealSourceMessage(err.title), verdict: 'stored' };
  }
  // A stored copy the copy checks refuse: the kind of fault is recorded, in
  // this process's own words for it, with the title when the parent found it.
  if (err instanceof CanonicalCopyFaultSealError) {
    return { stage, reason: 'copy_check', fault: err.fault, message: err.message, verdict: 'stored' };
  }
  if (err instanceof SealedContentStructureError && isCopyFault(err.copyFault)) {
    return { stage, reason: 'copy_check', fault: err.copyFault, message: copyFaultMessage(err.copyFault), verdict: 'stored' };
  }
  // Any other structure error may have been revived from the worker, with
  // the child's text: fixed text only. The worker judged the copy it was given.
  if (err instanceof SealedContentStructureError) {
    return { stage, reason: 'structure', message: SEAL_STRUCTURE_MESSAGE, verdict: 'stored' };
  }
  // No job ran: a stored copy's check is waiting after attempts that gave
  // no verdict. The worker reason those ended on, and when one may run again.
  if (err instanceof CanonicalCheckDeferredError) {
    return {
      stage, reason: `worker_${err.reason}`, checkDeferredUntil: new Date(err.retryAt).toISOString(),
      message: canonicalCheckDeferredMessage(err.title, err.retryAt),
    };
  }
  if (err instanceof PdfWorkerError) return { stage, reason: `worker_${err.reason}` };
  // The rows the seal would stamp are not the ones the chain recorded: fixed
  // text (the log has the ids), and a verdict on what is stored.
  if (err instanceof SealBindingError) {
    const message = err instanceof SealedUnderEarlierFormulaReadingError ? SEALED_UNDER_EARLIER_FORMULA_READING_MESSAGE : SEAL_BINDING_MESSAGE;
    return { stage, reason: 'binding', subject: err.subject, message, verdict: 'stored' };
  }
  // The chain itself is too large to copy into a manifest: fixed text, from
  // this process's own ceiling.
  if (err instanceof AuditChainTooLargeError) {
    return { stage, reason: 'audit_chain', message: chainTooLargeMessage(err.max) };
  }
  return { stage, reason: 'error' };
}

/**
 * Record `envelope.seal_failed`. Pass the completion's `collect` array so its
 * webhook is dispatched with the events before it (e.g. a deferred
 * `envelope.completed`), in audit-chain order, rather than ahead of them.
 */
async function recordSealFailure(
  envelopeId: string,
  stage: 'build' | 'claim' | 'persist',
  err: unknown,
  collect: AppendedEnvelopeEvent[],
  /** The token of the seal fence the caller raised, if any: that fence does not hold this record back. */
  ownSealFence?: string,
): Promise<void> {
  log.error(
    { envelopeId, stage, err: err instanceof Error ? err.message : String(err) },
    'envelope sealing failed',
  );
  try {
    await commitWithEnvelopeEvents(
      envelopeId,
      (_tx, record) => record({ envelopeId, type: 'envelope.seal_failed', data: sealFailureData(stage, err) }),
      { collect, ownSealFence },
    );
  } catch (recordErr) {
    log.error(
      { envelopeId, err: recordErr instanceof Error ? recordErr.message : String(recordErr) },
      'could not record envelope.seal_failed',
    );
  }
}

/** How to raise the seal ceiling on the audit chain, for an envelope whose signatures should not be collected again. */
const RAISE_CHAIN_CEILING = 'ask your administrator to raise AUDIT_CHAIN_SEAL_MAX_EVENTS and AUDIT_CHAIN_SEAL_MAX_BYTES, then retry sealing';
/**
 * What the sender of a COMPLETED envelope without its sealed copy can do
 * about a cause that retrying alone will not cure. It cannot be voided
 * (`voidEnvelope` refuses a completed envelope), so the remedies that say
 * "void" are for an envelope still awaiting completion only.
 */
const COMPLETED_REMEDY =
  'This envelope is already complete, so it cannot be voided and every signature on it is kept. If the cause is a limit, your administrator can raise it and you can retry sealing; otherwise clone the envelope and collect the signatures again on the copy.';

/**
 * A message for the sender about why a seal attempt failed, and what to do.
 * `completed`: the envelope is COMPLETED (storing its seal failed earlier),
 * which changes the remedy.
 */
function sealFailureMessage(err: unknown, completed = false): string {
  if (err instanceof AuditChainTooLargeError) {
    // Permanent: the chain only ever grows. A clone starts a chain of its own.
    const cause = `The final document could not be sealed: ${chainTooLargeMessage(err.max)}, which is more than a sealed document can carry.`;
    return completed || !err.voidable
      ? `${cause} This envelope is already complete, so it cannot be voided and every signature on it is kept: ${RAISE_CHAIN_CEILING}; or clone the envelope and collect the signatures again on the copy.`
      : `${cause} Void the envelope, clone it and send the copy; or, to keep the signatures already collected, ${RAISE_CHAIN_CEILING}.`;
  }
  // Not a fault a retry, a setting or another upload cures, and not one to
  // route around: what is stored was changed after it was recorded.
  // Nothing stored was changed, but no retry or setting changes the answer.
  if (err instanceof SealedUnderEarlierFormulaReadingError) {
    const cause = `The final document could not be sealed: ${SEALED_UNDER_EARLIER_FORMULA_READING_MESSAGE}. Nothing was signed, and retrying will not help.`;
    return completed
      ? `${cause} ${COMPLETED_REMEDY}`
      : `${cause} Void the envelope, clone it and send the copy.`;
  }
  if (err instanceof SealBindingError) {
    return `The final document could not be sealed: ${SEAL_BINDING_MESSAGE}. Nothing was signed, and retrying will not help. Contact your administrator: the stored record has to be examined before this envelope is used.`;
  }
  if (completed) {
    const cause = sealFailureCause(err);
    if (cause) return `The final document could not be sealed: ${cause}. ${COMPLETED_REMEDY}`;
  }
  if (err instanceof CanonicalSealSourceError && err.source === 'unavailable') {
    // Storage, not the document: nothing was judged, and a retry may pass.
    return `The final document could not be sealed: ${canonicalSealSourceUnavailableMessage(err.title)}`;
  }
  // Not "try again in a minute": until the wait is over a retry runs
  // nothing, and gets this answer again.
  if (err instanceof CanonicalCheckDeferredError) {
    return `The final document could not be sealed yet: ${canonicalCheckDeferredMessage(err.title, err.retryAt)} Retry sealing then; if it keeps failing, contact your administrator.`;
  }
  if (err instanceof CanonicalSealSourceError) {
    return `The final document could not be sealed: "${err.title}" could not be prepared for sealing. Void the envelope, replace the document, and send it again.`;
  }
  // Permanent, like every structure error: the stored copy never changes,
  // so retrying cannot help. But the document itself may be fine: the copy
  // was made by an earlier version, and a new upload gets a new copy.
  if (err instanceof CanonicalCopyFaultSealError) {
    return `The final document could not be sealed: ${err.message} ${COPY_FAULT_REMEDY}`;
  }
  if (err instanceof SealedContentStructureError && isCopyFault(err.copyFault)) {
    return `The final document could not be sealed: ${copyFaultMessage(err.copyFault)}. ${COPY_FAULT_REMEDY}`;
  }
  if (err instanceof SealedContentStructureError) {
    // Permanent: the stored source never changes, so retrying cannot help.
    return `The final document could not be sealed: ${SEAL_STRUCTURE_MESSAGE}. Void the envelope, replace the document with a re-saved or printed-to-PDF copy, and send it again.`;
  }
  if (err instanceof PdfComplexityError && err.limit === 'seal_image_unreadable') {
    // Permanent: the stored image never changes, and no setting admits it.
    // The signatures cannot be kept, because one of them (or a stamp placed
    // under them) is the image at fault.
    return `The final document could not be sealed: ${SEAL_IMAGE_UNREADABLE_MESSAGE}. Retrying will not help. Void the envelope, clone it and send the copy, so the image is drawn or uploaded again.`;
  }
  if (err instanceof PdfComplexityError && isSealImageBudgetError(err)) {
    // The images, not the PDF: re-saving the document would not help.
    const setting = err.limit === 'seal_image_bytes' ? 'SEAL_MAX_IMAGE_BYTES' : 'SEAL_MAX_IMAGE_PIXELS';
    return `The final document could not be sealed: ${sealLimitMessage(err)}. The signature, drawing and stamp images are too large together. Ask your administrator about ${setting}, or void the envelope and send it again with fewer or smaller stamp images.`;
  }
  if (err instanceof PdfComplexityError && err.limit === 'colour_work') {
    // A fixed bound, which no setting moves: only another copy of the document helps.
    return `The final document could not be sealed: ${sealLimitMessage(err)}. Void the envelope and send it again with a re-saved or printed-to-PDF copy of the document.`;
  }
  if (err instanceof PdfComplexityError || err instanceof PdfDecodeLimitError) {
    return `The final document could not be sealed: ${sealLimitMessage(err)}. Ask your administrator about the PDF limits, or void the envelope and send it again with a re-saved or printed-to-PDF copy of the document.`;
  }
  return 'The final document could not be sealed. Try again in a minute; if it keeps failing, contact your administrator.';
}

/** The cause of a seal failure that retrying will not cure, in fixed text; null for one that may pass (a busy worker, an unknown error). */
function sealFailureCause(err: unknown): string | null {
  if (err instanceof CanonicalSealSourceError && err.source === 'unavailable') return null;
  if (err instanceof CanonicalSealSourceError) return `"${err.title}" could not be prepared for sealing`;
  if (err instanceof CanonicalCopyFaultSealError) return err.message.replace(/\.$/, '');
  if (err instanceof SealedContentStructureError) {
    return isCopyFault(err.copyFault) ? copyFaultMessage(err.copyFault) : SEAL_STRUCTURE_MESSAGE;
  }
  if (err instanceof PdfComplexityError || err instanceof PdfDecodeLimitError) return sealLimitMessage(err);
  return null;
}

/** Mail the sender (unless opted out) and every routing recipient the sealed copy's link. */
async function sendCompletionEmails(envelopeId: string): Promise<void> {
  const env = await prisma.envelope.findUnique({
    where: { id: envelopeId },
    include: { recipients: { orderBy: { signingOrder: 'asc' } }, createdBy: true },
  });
  if (!env) return;
  const signers = env.recipients.filter((r) => (ACTIONABLE_ROLES as readonly string[]).includes(r.recipientRole));

  // Pull each signer's adopted signature so the completion email can show
  // a thumbnail next to each signer's name (DocuSign-style).
  const signaturesByRecipient = await prisma.signature.findMany({
    where: { recipientId: { in: signers.map((s) => s.id) } },
    select: { recipientId: true, imagePngBase64: true, typedSignature: true },
  });
  const sigByRcpt = new Map(signaturesByRecipient.map((s) => [s.recipientId, s]));
  const org = await prisma.organisation.findUnique({ where: { id: env.orgId } });
  const signerSummaries = signers.map((s) => {
    const sig = sigByRcpt.get(s.id);
    return {
      name: s.name,
      email: s.email,
      signedAt: s.signedAt,
      signatureImageBase64: sig?.imagePngBase64 ?? null,
      typedSignature: sig?.typedSignature ?? null,
    };
  });

  // Notify sender + every signer. Sender's notification prefs gate this:
  // if they've opted out of "completed" emails, skip them but still mail signers.
  const downloadUrl = `${getEnv().PUBLIC_URL}/dashboard/envelopes/${env.id}/sealed`;
  const senderWantsCompleted = wantsNotification(env.createdBy?.notificationPrefs, 'completed');
  const recipients = [
    ...(senderWantsCompleted && env.createdBy?.email
      ? [{ email: env.createdBy.email, name: env.createdBy.name ?? 'Sender' }]
      : []),
    ...signers.map((r) => ({ email: r.email, name: r.name })),
  ];
  for (const r of recipients) {
    if (!r.email) continue;
    const tmpl = envelopeCompletedTemplate({
      recipientName: r.name,
      documentTitle: env.title,
      downloadUrl,
      senderName: env.createdBy?.name ?? undefined,
      senderEmail: env.createdBy?.email ?? undefined,
      signers: signerSummaries,
      orgLogoBase64: org?.logoBase64 ?? null,
      orgLogoMimeType: org?.logoMimeType ?? null,
      orgName: org?.name,
      emailFooter: org?.emailFooter ?? undefined,
      brandColor: org?.brandColor ?? undefined,
      completedAt: env.completedAt ?? new Date(),
    });
    await sendMail({
      to: r.email,
      subject: tmpl.subject,
      text: tmpl.text,
      html: tmpl.html,
      orgId: env.orgId,
      envelopeId: env.id,
    });
  }
}

class CompletionNotReady extends Error {}
class CompletionStale extends Error {}

/** Identity and status of each recipient, as the sealed manifest records them. */
function recipientsKey(rows: Array<Pick<SealedRecipient, 'id' | 'name' | 'email' | 'role' | 'signingOrder' | 'signingStatus'>>): string {
  return JSON.stringify(
    rows
      .map((r) => [r.id, r.name, r.email, r.role, r.signingOrder, r.signingStatus])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

/**
 * Move the envelope to COMPLETED and store the build's precomputed
 * `envelope.completed`, only while it still awaits signatures and every
 * routing recipient has signed or been skipped. Returns `lost`, with nothing
 * written, when a decline, void or expiry got there first, or a recipient is
 * not done after all; `stale`, with nothing written, when the recipients are
 * no longer the ones the build's manifest lists or the audit chain moved past
 * the head the build sealed.
 *
 * A short transaction: the envelope row, then (to store the event) its audit
 * chain are locked only for these checks and writes, never across a build.
 */
async function claimCompletion(args: {
  build: SealedBuild;
  collect: AppendedEnvelopeEvent[];
}): Promise<'claimed' | 'lost' | 'stale'> {
  const { build } = args;
  const { envelopeId, completionEvent } = build;
  if (!completionEvent) throw new Error('A completion claim needs a build made with `completion`');
  try {
    return await commitWithEnvelopeEvents(envelopeId, async (tx, _record, recordPrepared) => {
      const { count } = await tx.envelope.updateMany({
        where: { id: envelopeId, status: { in: AWAITING_SIGNATURE } },
        data: { status: 'COMPLETED', completedAt: completionEvent.createdAt },
      });
      if (count === 0) return 'lost' as const;
      // Every signature and decline commit writes the envelope row too, so
      // with its lock held this read sees each one that committed. One still
      // in flight shows its recipient as pending here (completion backs off
      // and that request completes later), or finds COMPLETED and rolls back.
      const current = await tx.recipient.findMany({
        where: { envelopeId },
        select: {
          id: true, name: true, email: true, recipientRole: true, signingOrder: true, signingStatus: true,
        },
      });
      const pending = current.some(
        (r) => (ACTIONABLE_ROLES as readonly string[]).includes(r.recipientRole)
          && !isSatisfied(r.signingStatus),
      );
      if (pending) throw new CompletionNotReady();
      const now = recipientsKey(current.map((r) => ({ ...r, role: r.recipientRole })));
      if (now !== recipientsKey(build.recipients)) throw new CompletionStale();
      // Store exactly the envelope.completed the seal already contains, and
      // only directly after the chain head the build sealed: any event
      // appended since would be missing from the seal, so rebuild instead.
      if (!(await recordPrepared(completionEvent))) throw new CompletionStale();
      return 'claimed' as const;
    }, { collect: args.collect });
  } catch (err) {
    if (err instanceof CompletionNotReady) return 'lost';
    if (err instanceof CompletionStale) return 'stale';
    throw err;
  }
}

/**
 * Finish sealing an envelope whose signers are all done but which has no
 * sealed document: COMPLETED without one (storing it failed after the
 * claim, or the envelope completed before build-then-claim existed), or
 * still SENT / IN_PROGRESS because the seal could not be built. For the
 * envelope's sender (owner) or an ADMIN, from the envelope page.
 *
 * Safe to run any number of times, concurrently or not: persisting is
 * idempotent and only the attempt that stores the seal sends completion
 * emails. Throws a message fit for the sender when sealing fails again.
 */
export async function retryEnvelopeSealing(args: {
  ctx: AuthnContext;
  envelopeId: string;
}): Promise<'sealed' | 'already_sealed'> {
  const env = await prisma.envelope.findFirst({
    where: { id: args.envelopeId, orgId: args.ctx.orgId, deletedAt: null },
    include: { recipients: true },
  });
  if (!env) throw new Error('Envelope not found');
  authorize(args.ctx, 'envelope:correct', { orgId: env.orgId, createdById: env.createdById });

  if (env.status === 'COMPLETED') {
    const existing = await prisma.sealedDocument.findUnique({
      where: { envelopeId: env.id },
      select: { id: true },
    });
    if (existing) return 'already_sealed';
    const events: AppendedEnvelopeEvent[] = [];
    try {
      let build: SealedBuild;
      try {
        build = await buildSealWithinChainBudget({ envelopeId: env.id });
      } catch (err) {
        await recordSealFailure(env.id, 'build', err, events);
        throw new Error(sealFailureMessage(err, true));
      }
      const persisted = await persistAndNotify(build, events);
      if (persisted.outcome === 'failed') throw new Error(sealFailureMessage(persisted.error, true));
      if (persisted.outcome === 'not_completed') throw new Error('This envelope is not waiting to be sealed.');
      return persisted.outcome;
    } finally {
      await publishEnvelopeEvents(events);
    }
  }

  const routing = env.recipients.filter((r) => (ACTIONABLE_ROLES as readonly string[]).includes(r.recipientRole));
  if (!AWAITING_SIGNATURE.includes(env.status) || !routing.every((r) => isSatisfied(r.signingStatus))) {
    throw new Error('This envelope is not waiting to be sealed.');
  }
  const { result, error } = await completeEnvelope(env.id, { actorUserId: args.ctx.userId });
  // COMPLETED with `sealFailed`: the claim went through and storing the seal failed.
  if (result.sealFailed) throw new Error(sealFailureMessage(error, result.envelopeStatus === 'COMPLETED'));
  if (result.envelopeStatus === 'COMPLETED') return 'sealed';
  // The claim lost: a concurrent retry or signature completed it first, or a
  // decline, void or expiry closed it.
  const now = await prisma.envelope.findUnique({ where: { id: env.id }, select: { status: true } });
  if (now?.status === 'COMPLETED') return 'already_sealed';
  throw new Error('This envelope changed meanwhile and is no longer waiting to be sealed. Reload to see its current state.');
}

/**
 * Mint a fresh single-use token for a recipient and pin it on their row.
 * Used by the in-app sign flow and the public-form submit path so the
 * caller can hand the visitor a working signing URL without an email
 * round-trip. Pins tokenJti to the newly minted jti so any previously
 * emailed/shared link for this recipient stops working immediately — see
 * comments in /dashboard/envelopes/sign-now-actions.ts for the security
 * rationale.
 */
export async function mintFreshTokenForRecipient(args: {
  envelopeId: string;
  recipientId: string;
}): Promise<{ token: string }> {
  const recipient = await prisma.recipient.findUnique({
    where: { id: args.recipientId },
    include: { envelope: { select: { expiresAt: true } } },
  });
  if (!recipient || recipient.envelopeId !== args.envelopeId) throw new Error('Recipient not found');
  const minted = await mintSigningToken({
    envelopeId: args.envelopeId,
    recipientId: args.recipientId,
    notAfter: recipient.envelope.expiresAt,
  });
  const pinned = await pinSigningToken({
    envelopeId: args.envelopeId,
    recipientId: args.recipientId,
    expect: { email: recipient.email, tokenJti: recipient.tokenJti },
    minted,
  });
  if (!pinned) throw new RecipientChangedError(RECIPIENT_CHANGED_MESSAGE);
  return { token: minted.token };
}

/**
 * Point a pending recipient row at a different person: rewrite the identity,
 * reset send / read / consent state (consent is per-person and legally
 * meaningful) and the access-code lockout (it counts the previous holder's
 * wrong guesses), remove the files the previous holder attached to the row's
 * ATTACHMENT fields (theirs, not the new person's; released from storage
 * after the commit), revoke every outstanding link by pinning a freshly minted jti
 * (or clearing it when no invite follows), and append `event` — all in one
 * transaction, so the identity change is never committed without its audit
 * event or while the previous holder's link still works. The invite email is
 * sent only after that commit.
 *
 * The write only matches while the row is still pending, on this envelope and
 * still addressed to `from.email` (what the caller checked) and, when the
 * caller acts through a signing link, still pinned to that link's
 * `from.tokenJti`; otherwise a concurrent sign, decline, reassignment,
 * removal or re-pin won, and this throws `RecipientChangedError` with nothing
 * written and no invite sent. The same when the envelope is no longer open
 * (see `pinSigningToken`). Returns what the invite did; null when none follows.
 */
export async function rebindRecipient(args: {
  recipientId: string;
  from: { email: string; tokenJti?: string };
  to: { email: string; name: string };
  data?: Prisma.RecipientUpdateManyMutationInput;
  event: RecordEnvelopeEventArgs;
  invite: Omit<DispatchArgs, 'recipientId' | 'recipientEmail' | 'recipientName'> | null;
}): Promise<InviteOutcome | null> {
  // Where a recipient's new address is written, so held here whoever the
  // caller is: no row, event, mail or link for one longer than any address.
  if (args.to.email.length > EMAIL_ADDRESS_MAX) throw new Error(EMAIL_ADDRESS_TOO_LONG_MESSAGE);
  const minted = args.invite
    ? await mintSigningToken({
        envelopeId: args.invite.envelopeId,
        recipientId: args.recipientId,
        notAfter: args.invite.expiresAt,
      })
    : null;
  const released = await commitWithEnvelopeEvents(args.event.envelopeId, async (tx, record) => {
    // The row's lock first (a no-op write), then the chain's, the order the
    // signing commit takes them in; then the rows are held to the latest
    // layout before this change rewrites one of them.
    await tx.recipient.updateMany({
      where: { id: args.recipientId, envelopeId: args.event.envelopeId, signingStatus: 'NOT_SIGNED' },
      data: { signingStatus: 'NOT_SIGNED' },
    });
    const checked = await assertRowsMatchLayoutInTx(tx, args.event.envelopeId);
    // Not a name or email that decides what a settled recipient's field rules show.
    await assertNotASettledRuleInputInTx(checked, {
      kind: 'rebind', recipientId: args.recipientId, name: args.to.name, email: args.to.email,
    });
    // Through the one pin, inside the serialised section: a void, decline or
    // expiry that committed before this is seen here, so a closed envelope
    // gets no new holder, no link and no invite.
    const pinned = await pinSigningToken({
      client: tx,
      envelopeId: args.event.envelopeId,
      recipientId: args.recipientId,
      expect: { email: args.from.email, tokenJti: args.from.tokenJti },
      minted,
      data: {
        ...args.data,
        email: args.to.email,
        name: args.to.name,
        sendStatus: 'NOT_SENT',
        sentAt: null,
        readStatus: 'NOT_OPENED',
        openedAt: null,
        consentGivenAt: null,
        consentDisclosureVersion: null,
        // The access-code lockout counts the previous holder's wrong guesses;
        // the new person starts with a clean slate, not their lock.
        accessCodeFailedAttempts: 0,
        accessCodeLockedUntil: null,
        accessCodeLockouts: 0,
      },
    });
    if (!pinned) {
      const open = await tx.envelope.findFirst({
        where: { id: args.event.envelopeId, ...openEnvelopeFilter() },
        select: { id: true },
      });
      throw new RecipientChangedError(open ? RECIPIENT_CHANGED_MESSAGE : ENVELOPE_CLOSED_MESSAGE);
    }
    // The previous holder's uploads are theirs: the new holder neither
    // submits them nor is sealed as having supplied them, and is not shown
    // them as done. Removed with the change of hands, in its transaction (the
    // event says how many); the files are released once it has committed,
    // as a superseded upload's are.
    const inherited = await tx.fieldAttachment.findMany({
      where: { field: { recipientId: args.recipientId } },
      select: { fieldId: true, storagePath: true },
    });
    if (inherited.length > 0) {
      await tx.fieldAttachment.deleteMany({ where: { fieldId: { in: inherited.map((a) => a.fieldId) } } });
    }
    const event = inherited.length > 0
      ? { ...args.event, data: { ...args.event.data, attachmentsRemoved: inherited.length } }
      : args.event;
    // The row now names someone else: the event carries the envelope's
    // layout as it is after this change, which the seal holds the rows to.
    await record(await withLayout(tx, event, checked, {
      kind: 'rebind', recipientId: args.recipientId, name: args.to.name, email: args.to.email,
    }));
    return inherited.map((a) => a.storagePath);
  });
  for (const path of new Set(released)) await releaseSupersededAttachment(path);
  if (!args.invite || !minted) return null;
  return {
    ...(await deliverSigningInvite({
      ...args.invite,
      recipientId: args.recipientId,
      recipientEmail: args.to.email,
      recipientName: args.to.name,
    }, minted)),
    previousJti: args.from.tokenJti,
  };
}

/**
 * Reassign a pending recipient to a different email. Mutates the existing
 * recipient row in place — the original email is recorded in the audit
 * event, so the chain preserves who was originally invited. Mints a fresh
 * signing token bound to the new email and dispatches an invite. Caller
 * must already have validated that the original recipient holds a valid
 * signing token (they're acting from inside the ceremony); `jti` is that
 * token's, and the rebind only applies while the row is still pinned to it.
 */
export async function reassignRecipient(args: {
  envelopeId: string;
  recipientId: string;
  /** jti of the signing token that authorised this reassignment. */
  jti: string;
  newEmail: string;
  newName: string;
  reason?: string;
  ipAddress: string;
  userAgent: string;
}): Promise<{ token: string }> {
  // By its length as given, before it is trimmed or anything is read.
  if (args.newEmail.length > EMAIL_ADDRESS_MAX) throw new Error(EMAIL_ADDRESS_TOO_LONG_MESSAGE);
  const recipient = await prisma.recipient.findUnique({
    where: { id: args.recipientId },
    include: { envelope: { include: { createdBy: true, org: true, meta: true } } },
  });
  if (!recipient) throw new Error('Recipient not found');
  if (recipient.envelopeId !== args.envelopeId) throw new Error('Envelope mismatch');
  if (recipient.signingStatus !== 'NOT_SIGNED') {
    throw new Error('Only pending recipients can be reassigned');
  }

  const to = { email: args.newEmail.toLowerCase().trim(), name: args.newName.trim() };
  await rebindRecipient({
    recipientId: args.recipientId,
    from: { email: recipient.email, tokenJti: args.jti },
    to,
    data: { ipAddress: args.ipAddress, userAgent: args.userAgent },
    event: {
      envelopeId: args.envelopeId,
      type: 'recipient.reassigned',
      actorRecipientId: args.recipientId,
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
      data: {
        fromEmail: recipient.email,
        fromName: recipient.name,
        toEmail: to.email,
        toName: to.name,
        reason: args.reason ?? null,
      },
    },
    invite: {
      envelopeId: args.envelopeId,
      orgId: recipient.envelope.orgId,
      senderName: recipient.envelope.createdBy?.name ?? 'A DocuRidge sender',
      documentTitle: recipient.envelope.title,
      message: recipient.envelope.message ?? undefined,
      expiresAt: recipient.envelope.expiresAt ?? undefined,
      emailSubjectOverride: recipient.envelope.meta?.emailSubject ?? undefined,
      emailFooter: recipient.envelope.org?.emailFooter ?? undefined,
      brandColor: recipient.envelope.org?.brandColor ?? undefined,
    },
  });

  return { token: 'dispatched' };
}

/**
 * Delete a pending recipient and its fields (fields can't be filled by anyone
 * else) together with `event`. The recipient delete only matches while the
 * row is still pending on this envelope; if a concurrent request signed,
 * declined or removed it first, this throws `RecipientChangedError` and the
 * field deletes roll back with it.
 */
export async function removePendingRecipient(args: {
  envelopeId: string;
  recipientId: string;
  event: RecordEnvelopeEventArgs;
}): Promise<void> {
  await commitWithEnvelopeEvents(args.envelopeId, async (tx, record) => {
    // The row's lock, then the chain's (the signing commit's order), then
    // the rows held to the latest layout before any of them is deleted.
    await tx.recipient.updateMany({
      where: { id: args.recipientId, envelopeId: args.envelopeId, signingStatus: 'NOT_SIGNED' },
      data: { signingStatus: 'NOT_SIGNED' },
    });
    const checked = await assertRowsMatchLayoutInTx(tx, args.envelopeId);
    // Not fields that decide what a settled recipient's field rules show.
    await assertNotASettledRuleInputInTx(checked, { kind: 'remove', recipientId: args.recipientId });
    // Field rows reference the recipient (onDelete: Restrict), so they go
    // first; attachments cascade with their field, comments SetNull.
    await tx.field.deleteMany({ where: { recipientId: args.recipientId } });
    const { count } = await tx.recipient.deleteMany({
      where: { id: args.recipientId, envelopeId: args.envelopeId, signingStatus: 'NOT_SIGNED' },
    });
    if (count === 0) {
      throw new RecipientChangedError(
        'This recipient signed or changed before the removal could be saved, so nothing was removed. Reload to see the current state.',
      );
    }
    await record(await withLayout(tx, args.event, checked, { kind: 'remove', recipientId: args.recipientId }));
  });
}

/**
 * `event` with the envelope's layout (audit/binding.ts) as this transaction
 * leaves it: for every event that changes who the recipients are after send
 * (a recipient added, replaced, removed or reassigned). Without it the seal
 * of an envelope sent since bindings would refuse the changed rows.
 *
 * `checked` is what `checkLayoutBeforeChange` returned in this same
 * transaction before its writes, and `change` the one change those writes
 * made. Where the rows were held to the chain's latest layout, the layout
 * recorded is those checked rows with `change` made to them, and the rows
 * as read after the writes must give exactly that: anything else that
 * changed them meanwhile (a direct write, committed while this transaction
 * waited) refuses the change with `LayoutBindingError`, nothing written
 * (signing-binding.ts `layoutAfterChange`). An envelope sent before
 * bindings, whose rows the seal holds to no layout, records the rows as
 * they are.
 */
export async function withLayout(
  tx: Prisma.TransactionClient,
  event: RecordEnvelopeEventArgs,
  checked: LayoutChecked,
  change: LayoutChange,
): Promise<RecordEnvelopeEventArgs> {
  if (checked.tx !== tx || checked.envelopeId !== event.envelopeId) {
    throw new Error('withLayout: the rows were not held to the layout in this transaction, before its change');
  }
  const after = await envelopeLayoutInTx(tx, event.envelopeId);
  const layout = checked.rows ? layoutAfterChange(checked.rows, change, after) : after;
  return { ...event, data: { ...event.data, layout } };
}

/**
 * Hold the rows to the latest layout in the chain, with the chain lock
 * held, before a change of recipients writes anything; refuses with
 * `LayoutBindingError`, nothing written, on a difference. Its result is
 * what `withLayout` takes. A caller that writes a recipient row locks that
 * row first.
 */
export const checkLayoutBeforeChange = assertRowsMatchLayoutInTx;

/**
 * Decline on behalf of the holder of `jti`. Like the signing commit, the
 * recipient write only matches while the row is pending and still pinned to
 * that link, and the envelope write only while it still awaits signatures;
 * when either matches nothing (a signature, another decline, a void, an
 * expiry or a completion won), this throws `RecipientChangedError` and the
 * whole transaction, event included, rolls back.
 */
export async function declineEnvelope(args: {
  envelopeId: string;
  recipientId: string;
  /** jti of the signing token that authorised this decline. */
  jti: string;
  reason: string;
  ipAddress: string;
  userAgent: string;
}): Promise<void> {
  await commitWithEnvelopeEvents(args.envelopeId, async (tx, record) => {
    const now = new Date();
    const declined = await tx.recipient.updateMany({
      where: heldBy(args),
      data: {
        signingStatus: 'DECLINED',
        declinedAt: now,
        declineReason: args.reason,
        ipAddress: args.ipAddress,
        userAgent: args.userAgent,
      },
    });
    if (declined.count === 0) throw new RecipientChangedError(LINK_NO_LONGER_VALID_MESSAGE);
    const closed = await tx.envelope.updateMany({
      where: { id: args.envelopeId, status: { in: AWAITING_SIGNATURE } },
      data: { status: 'DECLINED', declinedAt: now },
    });
    if (closed.count === 0) throw new RecipientChangedError(ENVELOPE_CLOSED_MESSAGE);
    await record({
      envelopeId: args.envelopeId,
      type: 'recipient.declined',
      actorRecipientId: args.recipientId,
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
      data: { reason: args.reason },
    });
  });
}

/**
 * Void an envelope that is not yet completed. Callers bound the reason
 * themselves; it is checked here too, before anything is read or written,
 * because it is kept for good in `voidReason` and in the audit chain.
 */
export async function voidEnvelope(args: {
  ctx: AuthnContext;
  envelopeId: string;
  reason: string;
}): Promise<void> {
  if (args.reason.length > VOID_REASON_MAX) throw new Error(VOID_REASON_TOO_LONG_MESSAGE);
  const env = await prisma.envelope.findFirst({
    where: { id: args.envelopeId, orgId: args.ctx.orgId, deletedAt: null },
  });
  if (!env) throw new Error('Envelope not found');
  authorize(args.ctx, 'envelope:void', { orgId: env.orgId, createdById: env.createdById });
  if (env.status === 'COMPLETED' || env.status === 'VOIDED') {
    throw new Error('Envelope cannot be voided in its current state');
  }
  await commitWithEnvelopeEvents(env.id, async (tx, record) => {
    // Re-check under the row lock: a completion that committed since the
    // read above wins, and the void writes nothing.
    const { count } = await tx.envelope.updateMany({
      where: { id: env.id, status: { notIn: ['COMPLETED', 'VOIDED'] } },
      data: { status: 'VOIDED', voidedAt: new Date(), voidReason: args.reason },
    });
    if (count === 0) throw new Error('Envelope cannot be voided in its current state');
    await record({
      envelopeId: env.id,
      type: 'envelope.voided_by_sender',
      actorUserId: args.ctx.userId,
      data: { reason: args.reason },
    });
  });
}

/**
 * What a signing page, its document route and its actions use: the envelope with `recipientId`'s own fields only.
 *
 * Without the fields' `meta`: a field's stamp image is stored there (megabytes
 * a field, and a sender sets how many), and every request a link makes loads
 * this, HEAD and refused ones included. What needs a field's meta reads it
 * afterwards, without the stamp's bytes (signing/field-meta.ts).
 */
async function loadSigningEnvelope(envelopeId: string, recipientId: string) {
  return prisma.envelope.findUnique({
    where: { id: envelopeId },
    include: {
      recipients: { orderBy: { signingOrder: 'asc' } },
      items: { include: { documentFile: true }, orderBy: { order: 'asc' } },
      fields: {
        where: { recipientId },
        select: {
          id: true, envelopeId: true, envelopeItemId: true, recipientId: true, type: true, page: true,
          x: true, y: true, w: true, h: true, required: true, defaultValue: true, value: true,
          filledAt: true, order: true, attachment: true,
        },
      },
      meta: true,
    },
  });
}


/**
 * Read a user's notification preferences and return true if the named event
 * is opted-in. Defaults to true when the prefs row is missing or unparseable.
 */
function wantsNotification(prefs: unknown, event: 'sentForSignature' | 'recipientSigned' | 'completed' | 'declined'): boolean {
  if (!prefs || typeof prefs !== 'object') return true;
  const r = prefs as Record<string, unknown>;
  return r[event] !== false;
}
