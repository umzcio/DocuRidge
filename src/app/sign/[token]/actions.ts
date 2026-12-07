'use server';

import { headers } from 'next/headers';
import { z } from 'zod';
import {
  recordConsent,
  attachRecipientFile,
  completeRecipientSigning,
  declineEnvelope,
  reassignRecipient,
  RecipientChangedError,
} from '@/lib/envelopes/lifecycle';
import { captureClientContext, getSession } from '@/lib/auth/session';
import { childLogger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/ratelimit';
import { clientLimitKey } from '@/lib/util';
import { stageRecipientAttachment, AttachmentValidationError } from '@/lib/storage';
import { signatureImageMessage } from '@/lib/signing/signature-image';
import { SIGNER_IMAGE_BOX } from '@/lib/signing/image-sizes';
import {
  SIGNING_SUBMISSION_TOO_LARGE_MESSAGE,
  SIGNING_SUBMISSION_MAX_PIXELS,
  checkImageSet,
  storedImageValue,
} from '@/lib/signing/image-set';
import {
  loadGatedSigningSession,
  unlockSigningSession,
  type SigningSessionFailureReason,
} from '@/lib/signing/session-gate';
import { isSingleLineText, isStorableText, UNSUPPORTED_TEXT_MESSAGE } from '@/lib/storable-text';
import { documentsUnavailableMessage } from '@/lib/documents/serve';
import { CANONICAL_BUSY_MESSAGE, CANONICAL_UNAVAILABLE_MESSAGE } from '@/lib/documents/messages';
import { FOREIGN_FIELD_VALUES_MESSAGE } from '@/lib/envelopes/field-caps';
import { chainRefusalMessage } from '@/lib/audit/chain-budget';
import { loadOneSigningFieldMeta } from '@/lib/signing/field-meta';
import { EMAIL_ADDRESS_MAX, EMAIL_ADDRESS_TOO_LONG_MESSAGE } from '@/lib/email-address';
import {
  SIGNING_TOKEN_MAX_LENGTH,
  boundedFormTexts,
  fieldValuesAbsoluteMaxLength,
  fieldValuesMaxLength,
  ownFieldValues,
  signingImageValueMaxLength,
} from '@/lib/signing/form-input';

const log = childLogger({ action: 'signing-ceremony' });

/** Every token-consuming action goes through `loadGatedSigningSession`, which
 *  also refuses a code-protected recipient until the code is proven. */
function sessionError(reason: SigningSessionFailureReason): string {
  return reason === 'access_code_required'
    ? 'Enter the access code to continue.'
    : 'Signing session is no longer valid.';
}

/**
 * Every text a signing action reads is held to a ceiling of its own
 * (signing/form-input.ts) before anything parses, trims or verifies it: the
 * signing page's path admits a large body on its token's shape alone. Past
 * a ceiling the action answers this, at once.
 */
const INVALID_INPUT = 'Invalid input.';
const INVALID_SUBMISSION = 'Invalid submission.';

export interface SignActionState {
  ok: boolean;
  message?: string;
  error?: string;
  completed?: boolean;
}

export async function consentAction(
  _prev: SignActionState,
  formData: FormData,
): Promise<SignActionState> {
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);
  const input = boundedFormTexts(formData, { token: SIGNING_TOKEN_MAX_LENGTH });
  if (!input) return { ok: false, error: INVALID_INPUT };

  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'signing_token');
  if (!rl.allowed) return { ok: false, error: 'Too many requests. Try again shortly.' };

  const session = await loadGatedSigningSession(input.token ?? '');
  if (!session.ok) return { ok: false, error: sessionError(session.reason) };

  const consented = await recordConsent({
    envelopeId: session.envelope.id,
    recipientId: session.recipient.id,
    jti: session.jti,
    ipAddress,
    userAgent,
    disclosureVersion: '2026-05-01-uet-esign-v1',
  });
  if (!consented) return { ok: false, error: 'Signing session is no longer valid.' };
  return { ok: true, message: 'Consent recorded.' };
}

const AccessCodeSchema = z.object({
  token: z.string().min(1),
  code: z.string().trim().min(1, 'Enter the access code.').max(64),
});

export interface AccessCodeActionState {
  ok: boolean;
  error?: string;
}

/** Generic error whether the code is wrong or the recipient has none —
 *  the gate must not reveal whether an access code is configured. */
const ACCESS_CODE_WRONG_ERROR = 'Incorrect access code. Check with the sender and try again.';

/**
 * Verify the per-recipient access code and, on success, set the unlock-proof
 * cookie (`dr_access_<recipientId>`). The proof is minted and later checked
 * server-side by `@/lib/signing/session-gate`: it is bound to the envelope,
 * the recipient and the jti of the current signing token, so it cannot
 * unlock another recipient and dies with any re-mint or reassign.
 *
 * Throttling is layered: the per-IP `signing_token` bucket gates every
 * request, and the gate keeps a durable per-recipient failure count that
 * locks the recipient after ACCESS_CODE_MAX_ATTEMPTS wrong codes from any
 * number of addresses (see `@/lib/access-code-lockout`).
 */
export async function verifyRecipientAccessCodeAction(
  _prev: AccessCodeActionState,
  formData: FormData,
): Promise<AccessCodeActionState> {
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);

  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'signing_token');
  if (!rl.allowed) return { ok: false, error: 'Too many requests. Try again shortly.' };

  // The code's ceiling leaves room for white space around it (trimmed below).
  const input = boundedFormTexts(formData, { token: SIGNING_TOKEN_MAX_LENGTH, code: 256 });
  if (!input) return { ok: false, error: INVALID_INPUT };
  const parsed = AccessCodeSchema.safeParse({ token: input.token, code: input.code });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid input.' };
  }

  const result = await unlockSigningSession({ token: parsed.data.token, code: parsed.data.code, ipAddress, userAgent });
  if (result.ok) return { ok: true };
  if (result.reason === 'invalid_session') return { ok: false, error: 'Signing session is no longer valid.' };
  if (result.reason === 'locked') {
    return {
      ok: false,
      error: 'Too many incorrect attempts. Access to this document is paused; try again later or contact the sender.',
    };
  }
  return { ok: false, error: ACCESS_CODE_WRONG_ERROR };
}

const SubmitSchema = z.object({
  token: z.string().min(1),
  // `fieldValues` is not here: it is parsed only once the link checks out,
  // and only up to what the recipient's own fields can carry (below).
  // Character checks need each field's type (ADDRESS keeps line breaks):
  // completeRecipientSigning makes them.
  // The images (these two and the DRAWING values) are strings here and no
  // more: what they are is checked for all of them together, once the
  // session says which values are drawings (checkImageSet, below). Checked
  // one by one, each was decompressed on this thread, and a submission may
  // carry as many drawings as the recipient has fields.
  signatureImagePngBase64: z.string().optional(),
  typedSignature: z.string().max(120).refine(isSingleLineText, UNSUPPORTED_TEXT_MESSAGE).optional(),
  signatureFont: z.enum(['caveat', 'dancing', 'great-vibes', 'sacramento']).optional(),
  initialsImagePngBase64: z.string().optional(),
  typedInitials: z.string().max(20).refine(isSingleLineText, UNSUPPORTED_TEXT_MESSAGE).optional(),
  initialsFont: z.enum(['caveat', 'dancing', 'great-vibes', 'sacramento']).optional(),
  // The browser's IANA zone (the longest is about 30 characters). It only
  // picks the day DATE fields carry; completeRecipientSigning falls back to
  // UTC for a name it does not know.
  timeZone: z.string().max(64).optional(),
});

/** A submission whose values are longer than the recipient's fields can hold: not one the signing page makes. */
const FIELD_VALUES_TOO_LARGE_MESSAGE =
  'This submission is larger than the fields you sign can hold. Reload the page and try again.';

export async function submitSigningAction(
  _prev: SignActionState,
  formData: FormData,
): Promise<SignActionState> {
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);

  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'signing_token');
  if (!rl.allowed) return { ok: false, error: 'Too many requests. Try again shortly.' };

  // Every input held to its ceiling from its length alone, before anything
  // reads one: a caller needs no link to post the path's whole body limit.
  // The values are mostly room for drawings: past their ceiling, the
  // submission's images together are more than it may carry.
  const values = boundedFormTexts(formData, { fieldValues: fieldValuesAbsoluteMaxLength() });
  if (!values) return { ok: false, error: SIGNING_SUBMISSION_TOO_LARGE_MESSAGE };
  const image = signingImageValueMaxLength();
  const input = boundedFormTexts(formData, {
    token: SIGNING_TOKEN_MAX_LENGTH,
    signatureImagePngBase64: image,
    typedSignature: 120,
    signatureFont: 32,
    initialsImagePngBase64: image,
    typedInitials: 20,
    initialsFont: 32,
    timeZone: 64,
  });
  if (!input) return { ok: false, error: INVALID_SUBMISSION };

  const scalars = SubmitSchema.safeParse({
    token: input.token,
    signatureImagePngBase64: input.signatureImagePngBase64 || undefined,
    typedSignature: input.typedSignature || undefined,
    signatureFont: input.signatureFont || undefined,
    initialsImagePngBase64: input.initialsImagePngBase64 || undefined,
    typedInitials: input.typedInitials || undefined,
    initialsFont: input.initialsFont || undefined,
    timeZone: input.timeZone || undefined,
  });
  if (!scalars.success) return { ok: false, error: scalars.error.errors[0]?.message ?? INVALID_SUBMISSION };

  const session = await loadGatedSigningSession(scalars.data.token);
  if (!session.ok) return { ok: false, error: sessionError(session.reason) };
  if (!session.recipient.consentGivenAt) {
    return { ok: false, error: 'Please give consent before signing.' };
  }

  // The values, only now that the link checks out, and only as much text as
  // this recipient's own fields can carry: refused unparsed past that. Then
  // the keys are held to those fields and each value must be text, checked
  // entry by entry up to the first that is not, so nothing is built or
  // collected per entry of a record that is refused
  // (completeRecipientSigning checks the keys again).
  const ownFields = session.envelope.fields.filter((f) => f.recipientId === session.recipient.id);
  const rawValues = values.fieldValues ?? '{}';
  if (rawValues.length > fieldValuesMaxLength(ownFields)) {
    const drawings = ownFields.some((f) => f.type === 'DRAWING');
    return { ok: false, error: drawings ? SIGNING_SUBMISSION_TOO_LARGE_MESSAGE : FIELD_VALUES_TOO_LARGE_MESSAGE };
  }
  let posted: unknown;
  try {
    posted = JSON.parse(rawValues);
  } catch {
    return { ok: false, error: INVALID_SUBMISSION };
  }
  const own = ownFieldValues(posted, new Set(ownFields.map((f) => f.id)));
  if (!own.ok) return { ok: false, error: own.reason === 'foreign' ? FOREIGN_FIELD_VALUES_MESSAGE : INVALID_SUBMISSION };
  const parsed = { ...scalars.data, fieldValues: own.values };

  // DRAWING values ride in the untyped `fieldValues` record, so per-field
  // validation can only happen here, once `session.envelope.fields` gives us
  // each field's type. The sealer only ever calls `embedPng` for DRAWING (the
  // ceremony always exports PNG), so only PNG is accepted here — accepting
  // JPEG would parse fine and then seal as a blank box.
  //
  // The submission's images are checked as one set (signing/image-set.ts):
  // their stored bytes and declared pixels are held to the seal's budgets
  // from lengths and headers, identical images are checked once, and the
  // distinct ones are decompressed in the PDF worker, never on this thread.
  // Their number is already bounded: two, plus one per field of the
  // recipient's own (the check above).
  //
  // Each value is handed to the check as it arrived and read there by the one
  // reader of image values (signing/stored-image.ts); what goes on to be
  // stored is the checked image in normal form, read back with the reader
  // the seal uses, never the string as posted. (A drawing posted under a
  // `data:image/jpeg` prefix was once checked without its prefix, stored
  // with it, and read by the seal as no image at all.)
  const images: Array<{ value: string; kind: 'signature' | 'initials' | 'drawing'; fieldId?: string }> = [];
  if (parsed.signatureImagePngBase64) images.push({ value: parsed.signatureImagePngBase64, kind: 'signature' });
  if (parsed.initialsImagePngBase64) images.push({ value: parsed.initialsImagePngBase64, kind: 'initials' });
  const drawingFieldIds = new Set(session.envelope.fields.filter((f) => f.type === 'DRAWING').map((f) => f.id));
  for (const [fieldId, rawValue] of Object.entries(parsed.fieldValues)) {
    if (rawValue && drawingFieldIds.has(fieldId)) images.push({ value: rawValue, kind: 'drawing', fieldId });
  }
  const accepted = { ...parsed, fieldValues: { ...parsed.fieldValues } };
  if (images.length > 0) {
    // Per recipient as well as per address (above): a submission whose images
    // pass can still be refused further on, without using the link up, and
    // would otherwise be repeatable from many addresses at the image check's
    // expense. (The same images again cost no job: their verdict is kept.)
    const perRecipient = await checkRateLimit(`rcpt:${session.recipient.id}`, 'signing_token');
    if (!perRecipient.allowed) return { ok: false, error: 'Too many requests. Try again shortly.' };
    // Each image is kept within its kind's box (signing/image-sizes.ts): the
    // signing page posts them that size, and one that arrives larger (another
    // client, a default saved earlier) is scaled down where it is checked.
    const checked = await checkImageSet(images.map((image) => image.value), ['png'], { key: `sign:${session.recipient.id}`, org: session.envelope.orgId }, {
      maxPixels: SIGNING_SUBMISSION_MAX_PIXELS,
      fit: images.map((image) => SIGNER_IMAGE_BOX[image.kind]),
    });
    if (!checked.ok) {
      if (checked.reason === 'busy') return { ok: false, error: CANONICAL_BUSY_MESSAGE };
      if (checked.reason === 'too_large') return { ok: false, error: SIGNING_SUBMISSION_TOO_LARGE_MESSAGE };
      const image = checked.index === null ? undefined : images[checked.index];
      if (image && image.kind !== 'drawing') return { ok: false, error: signatureImageMessage(checked.check) };
      const why = checked.check.reason === 'not_base64' ? 'unsupported image format.' : checked.check.message;
      return { ok: false, error: `Drawing on one field could not be read: ${why}` };
    }
    for (let i = 0; i < images.length; i++) {
      const image = images[i]!;
      const base64 = checked.stored[i];
      const value = base64 ? storedImageValue(base64, image.kind === 'drawing' ? 'drawing' : 'bare') : null;
      if (value === null) return { ok: false, error: 'One of your images could not be read. Try drawing it again.' };
      if (image.kind === 'signature') accepted.signatureImagePngBase64 = value;
      else if (image.kind === 'initials') accepted.initialsImagePngBase64 = value;
      else accepted.fieldValues[image.fieldId!] = value;
    }
  }

  // Nothing is recorded for a document the signer could not be shown: each
  // must have its canonical copy (made now if missing), or the submission is
  // refused with the same fixed text the viewer shows. The ceremony disables
  // its submit button in that state; this is the guard.
  try {
    const unavailable = await documentsUnavailableMessage(session.envelope.items.map((item) => item.documentFileId));
    if (unavailable) return { ok: false, error: unavailable };
  } catch (err) {
    log.error(
      { envelopeId: session.envelope.id, err: err instanceof Error ? err.name : 'unknown' },
      'document availability check failed',
    );
    return { ok: false, error: CANONICAL_UNAVAILABLE_MESSAGE };
  }

  const dashSession = await getSession();

  try {
    const result = await completeRecipientSigning({
      envelopeId: session.envelope.id,
      recipientId: session.recipient.id,
      jti: session.jti,
      sessionUserId: dashSession?.user.id ?? null,
      ipAddress,
      userAgent,
      fieldValues: accepted.fieldValues,
      signatureImagePngBase64: accepted.signatureImagePngBase64,
      typedSignature: parsed.typedSignature,
      signatureFont: parsed.signatureFont,
      initialsImagePngBase64: accepted.initialsImagePngBase64,
      typedInitials: parsed.typedInitials,
      initialsFont: parsed.initialsFont,
      timeZone: parsed.timeZone,
    });
    log.info(
      {
        envelopeId: session.envelope.id,
        recipientId: session.recipient.id,
        status: result.envelopeStatus,
        sealFailed: result.sealFailed ?? false,
      },
      'recipient signing completed',
    );
    // A seal failure happens after this signer's signature committed: it is
    // recorded for the sender, and the signer is told what that means for them.
    const message = result.sealFailed
      ? result.envelopeStatus === 'COMPLETED'
        ? 'Signed. All parties have signed, but the final signed copy is not ready yet. The sender has been notified, and you will receive it by email once it is.'
        : 'Signed. Your signature has been recorded, but the final document could not be produced yet. The sender has been notified.'
      : result.envelopeStatus === 'COMPLETED'
        ? 'Document complete. All parties have signed.'
        : 'Signed. Thank you.';
    return { ok: true, completed: result.envelopeStatus === 'COMPLETED', message };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    log.error({ err: msg }, 'sign submission failed');
    return { ok: false, error: msg };
  }
}

const DeclineSchema = z.object({
  token: z.string(),
  reason: z.string().trim().max(2000, 'Reason is too long.')
    .refine(isStorableText, UNSUPPORTED_TEXT_MESSAGE).optional(),
});

export async function declineAction(
  _prev: SignActionState,
  formData: FormData,
): Promise<SignActionState> {
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);
  // The reason's ceiling leaves room for white space around it (trimmed below).
  const input = boundedFormTexts(formData, { token: SIGNING_TOKEN_MAX_LENGTH, reason: 4000 });
  if (!input) return { ok: false, error: INVALID_INPUT };
  const parsed = DeclineSchema.safeParse({
    token: input.token ?? '',
    reason: input.reason || undefined,
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid input.' };
  }

  const session = await loadGatedSigningSession(parsed.data.token);
  if (!session.ok) return { ok: false, error: sessionError(session.reason) };

  try {
    await declineEnvelope({
      envelopeId: session.envelope.id,
      recipientId: session.recipient.id,
      jti: session.jti,
      reason: parsed.data.reason || 'No reason given',
      ipAddress,
      userAgent,
    });
  } catch (err) {
    if (err instanceof RecipientChangedError) return { ok: false, error: err.message };
    throw err;
  }
  return { ok: true, message: 'You have declined this document. The sender has been notified.' };
}

export interface AttachmentActionState {
  ok: boolean;
  error?: string;
  /** Server-trusted display info to render after a successful upload. */
  attachment?: { filename: string; sizeBytes: number; sha256: string };
  fieldId?: string;
}

/**
 * Upload a single recipient attachment file for one ATTACHMENT-typed field.
 * Auth: the signing token alone is enough — the recipient is acting as
 * themselves on a token they have. Rate-limited per-IP under the same
 * bucket as signing-token operations, and capped per field
 * (`ATTACHMENT_MAX_UPLOADS_PER_FIELD`), since a rate limit alone bounds
 * neither the audit events nor the disk churn a link holder can cause.
 */
export async function uploadAttachmentAction(
  _prev: AttachmentActionState,
  formData: FormData,
): Promise<AttachmentActionState> {
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);

  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'signing_token');
  if (!rl.allowed) return { ok: false, error: 'Too many requests. Try again shortly.' };

  // A field id is a 25-character cuid.
  const input = boundedFormTexts(formData, { token: SIGNING_TOKEN_MAX_LENGTH, fieldId: 128 });
  if (!input) return { ok: false, error: INVALID_INPUT };
  const token = input.token ?? '';
  const fieldId = input.fieldId ?? '';
  const file = formData.get('file');
  if (!token || !fieldId) return { ok: false, error: 'Missing token or field.' };
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: 'Pick a file to upload.' };
  }

  const session = await loadGatedSigningSession(token);
  if (!session.ok) return { ok: false, error: sessionError(session.reason) };

  // Field must (a) belong to this envelope, (b) be assigned to this
  // recipient, (c) actually be ATTACHMENT-typed.
  const field = session.envelope.fields.find((f) => f.id === fieldId);
  if (!field || field.recipientId !== session.recipient.id) {
    return { ok: false, error: 'Field not found.' };
  }
  if (field.type !== 'ATTACHMENT') {
    return { ok: false, error: 'Field does not accept uploads.' };
  }

  // Per-field MIME / size override (sender-configured in the builder). The
  // session holds no field's meta (it can hold stamp images): read here for
  // this one field, without them.
  const fieldMeta = await loadOneSigningFieldMeta(session.envelope.id, session.recipient.id, field.id);
  const meta = (fieldMeta && typeof fieldMeta === 'object' ? fieldMeta : {}) as {
    allowedMimes?: string[];
    maxAttachmentBytes?: number;
  };

  const buffer = Buffer.from(await file.arrayBuffer());
  let stored;
  try {
    stored = await stageRecipientAttachment({
      orgId: session.envelope.orgId,
      buffer,
      filename: file.name,
      declaredMime: file.type || 'application/octet-stream',
      allowedMimes: meta.allowedMimes,
      maxBytes: meta.maxAttachmentBytes,
    });
  } catch (err) {
    if (err instanceof AttachmentValidationError) {
      return { ok: false, error: err.message };
    }
    return { ok: false, error: err instanceof Error ? err.message : 'Upload failed.' };
  }

  // The upload took a while since the session check: record it only if this
  // link still holds the recipient and the envelope is still open (compare-
  // and-set), replacing any earlier upload for the field. Otherwise the
  // staged file is discarded and nothing is recorded.
  let recorded: boolean;
  try {
    recorded = await attachRecipientFile({
      envelopeId: session.envelope.id,
      recipientId: session.recipient.id,
      jti: session.jti,
      fieldId: field.id,
      file: stored,
      ipAddress,
      userAgent,
    });
  } catch (err) {
    // The field has had every upload it accepts (ATTACHMENT_MAX_UPLOADS_PER_FIELD).
    if (err instanceof AttachmentValidationError) return { ok: false, error: err.message };
    // The envelope's audit chain is at its ceiling: nothing was written.
    const refused = chainRefusalMessage(err);
    if (refused) return { ok: false, error: refused };
    throw err;
  } finally {
    await stored.discard();
  }
  if (!recorded) {
    return {
      ok: false,
      error: 'This signing link is no longer valid: the document was already signed, declined or reassigned. Reload the page to see its current status.',
    };
  }

  log.info(
    { envelopeId: session.envelope.id, recipientId: session.recipient.id, fieldId, sha256: stored.sha256 },
    'recipient attachment uploaded',
  );

  return {
    ok: true,
    fieldId: field.id,
    attachment: {
      filename: stored.filename,
      sizeBytes: stored.sizeBytes,
      sha256: stored.sha256,
    },
  };
}

const CommentSchema = z.object({
  token: z.string().min(1),
  body: z.string().trim().min(1, 'Comment is required').max(4000)
    .refine(isStorableText, UNSUPPORTED_TEXT_MESSAGE),
});

export interface CommentActionState {
  ok: boolean;
  error?: string;
}

/**
 * Recipient posts a comment from inside the signing ceremony. Token-gated;
 * rate-limited per IP under the existing signing-token bucket. The comment
 * is recorded in the audit chain via the `comment.added` event, a change
 * the chain refuses with nothing written (`EVENT_POLICY`,
 * audit/chain-budget.ts) once this holder of the recipient row has posted 50
 * or the chain is at its append ceiling: the IP bucket alone bounds neither
 * the events nor the comment rows a link holder can add over time.
 */
export async function addCommentRecipientAction(
  _prev: CommentActionState,
  formData: FormData,
): Promise<CommentActionState> {
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);
  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'signing_token');
  if (!rl.allowed) return { ok: false, error: 'Too many requests. Try again shortly.' };

  const input = boundedFormTexts(formData, { token: SIGNING_TOKEN_MAX_LENGTH, body: 8000 });
  if (!input) return { ok: false, error: INVALID_INPUT };
  const parsed = CommentSchema.safeParse({ token: input.token, body: input.body });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid input.' };
  }

  const session = await loadGatedSigningSession(parsed.data.token);
  if (!session.ok) return { ok: false, error: sessionError(session.reason) };

  const { addComment } = await import('@/lib/comments/service');
  try {
    await addComment({
      envelopeId: session.envelope.id,
      body: parsed.data.body,
      authorRecipientId: session.recipient.id,
      authorName: session.recipient.name,
      authorEmail: session.recipient.email,
      ipAddress,
      userAgent,
    });
  } catch (err) {
    const refused = chainRefusalMessage(err);
    if (refused) return { ok: false, error: refused };
    throw err;
  }
  return { ok: true };
}

const ReassignSchema = z.object({
  token: z.string().min(1),
  newEmail: z.string().trim().toLowerCase().max(EMAIL_ADDRESS_MAX, EMAIL_ADDRESS_TOO_LONG_MESSAGE).email('Enter a valid email address'),
  newName: z.string().trim().min(1, 'Name is required').max(120)
    .refine(isSingleLineText, UNSUPPORTED_TEXT_MESSAGE),
  reason: z.string().trim().max(500).refine(isStorableText, UNSUPPORTED_TEXT_MESSAGE).optional(),
});

export interface ReassignActionState {
  ok: boolean;
  error?: string;
  message?: string;
}

/**
 * Recipient delegates the signing to a different email. Updates the
 * existing recipient row in place + dispatches a fresh invite to the new
 * address. The original email is preserved in the audit chain via the
 * `recipient.reassigned` event so the trail isn't lost.
 */
export async function reassignAction(
  _prev: ReassignActionState,
  formData: FormData,
): Promise<ReassignActionState> {
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);

  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'signing_token');
  if (!rl.allowed) return { ok: false, error: 'Too many requests. Try again shortly.' };

  // The address as typed is held to the longest an address may be, before
  // it is trimmed, matched, echoed, stored, mailed or logged, and the
  // refusal does not repeat it.
  const address = boundedFormTexts(formData, { newEmail: EMAIL_ADDRESS_MAX });
  if (!address) return { ok: false, error: EMAIL_ADDRESS_TOO_LONG_MESSAGE };
  // The name's and reason's ceilings leave room for white space around them (trimmed below).
  const input = boundedFormTexts(formData, { token: SIGNING_TOKEN_MAX_LENGTH, newName: 240, reason: 1000 });
  if (!input) return { ok: false, error: INVALID_INPUT };

  let parsed;
  try {
    parsed = ReassignSchema.parse({
      token: input.token,
      newEmail: address.newEmail,
      newName: input.newName,
      reason: input.reason || undefined,
    });
  } catch (err) {
    const issue = err instanceof z.ZodError ? err.errors[0]?.message : 'Invalid input.';
    return { ok: false, error: issue ?? 'Invalid input.' };
  }

  const session = await loadGatedSigningSession(parsed.token);
  if (!session.ok) return { ok: false, error: sessionError(session.reason) };

  // Refuse self-reassignment — silly but defensible.
  if (parsed.newEmail === session.recipient.email.toLowerCase()) {
    return { ok: false, error: 'Pick a different email — that is your own.' };
  }

  // Allowlist gate — enforced only when MAIL_BACKEND=smtp_relay. Mirrors the
  // forward action's pattern so the user gets a clear error rather than a
  // silent drop.
  const { mayMailRecipient } = await import('@/lib/mail');
  if (!mayMailRecipient(parsed.newEmail)) {
    return { ok: false, error: `Email allowlist refused "${parsed.newEmail}". Contact your admin.` };
  }

  try {
    await reassignRecipient({
      envelopeId: session.envelope.id,
      recipientId: session.recipient.id,
      jti: session.jti,
      newEmail: parsed.newEmail,
      newName: parsed.newName,
      reason: parsed.reason,
      ipAddress,
      userAgent,
    });
    log.info(
      { envelopeId: session.envelope.id, recipientId: session.recipient.id, toEmail: parsed.newEmail },
      'recipient reassigned',
    );
    return { ok: true, message: `Forwarded to ${parsed.newName} <${parsed.newEmail}>.` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to reassign.';
    log.error({ err: msg }, 'reassign failed');
    return { ok: false, error: msg };
  }
}
