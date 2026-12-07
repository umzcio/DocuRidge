'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { after } from 'next/server';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { getSession, captureClientContext } from '@/lib/auth/session';
import {
  createDraft,
  addEnvelopeFile,
  addRecipient,
  addField,
  previewEnvelopeFile,
} from '@/lib/envelopes/service';
import { sendEnvelope } from '@/lib/envelopes/lifecycle';
import { prisma } from '@/lib/prisma';
import { childLogger } from '@/lib/logger';
import {
  BUSY_MESSAGE,
  CHANGED_SINCE_REVIEW_MESSAGE,
  OUT_OF_TIME_MESSAGE,
  prepareUploadedPdf,
  UploadValidationError,
  type PreparedUpload,
} from '@/lib/storage';
import { ResidentBytesBusyError, reserveResidentGroup, type ResidentBytesGroup } from '@/lib/resident-bytes';
import { pdfWorkerQueueMs } from '@/lib/pdf-worker/runner';
import { can } from '@/lib/authz/can';
import { checkRateLimit } from '@/lib/ratelimit';
import { getEnvelopeSealLimits, getPdfSealLimits } from '@/lib/pdf/seal-limits';
import { emailSchema, nameSchema } from '@/lib/auth/passwords';
import { ACCESS_CODE_PATTERN } from '@/lib/access-code';
import { hashAccessCode } from '@/lib/access-code-server';
import { checkFieldPattern, slowPatternMessage } from '@/lib/fields/pattern';
import { checkFieldPatternSpeeds } from '@/lib/fields/pattern-server';
import {
  FieldCapError,
  assertFieldCaps,
  assertFieldCount,
  assertPatternFieldCap,
  getFieldCaps,
} from '@/lib/envelopes/field-caps';
import {
  BUILDER_MAX_RECIPIENTS,
  BuilderSectionTooLargeError,
  MAX_FIELD_OPTIONS,
  TOO_MANY_BUILDER_RECIPIENTS_MESSAGE,
  TOO_MANY_OPTIONS_MESSAGE,
  documentsBudget,
  fieldWithTooManyOptions,
  fieldsBudget,
  parseBoundedJson,
  recipientsBudget,
} from '@/lib/envelopes/builder-input';
import { DOCUMENT_TITLE_TOO_LONG_MESSAGE, documentTitleTooLong } from '@/lib/envelopes/document-title';
import { checkStampImages } from '@/lib/envelopes/stamp-images';
import {
  DOCUMENT_WORK_BUSY_MESSAGE,
  beginDocumentWork,
  builderPreviewTimeoutMs,
  builderSaveTimeoutMs,
} from '@/lib/envelopes/document-work';
import { requestDeadline, type RequestDeadline } from '@/lib/request-deadline';
import { fieldRuleProblem } from '@/lib/fields/rules';
import { fieldDefaultsProblem } from '@/lib/fields/defaults';
import { formulaRefs } from '@/lib/fields/visibility';
import { MAX_TYPED_FORMULA_LENGTH, STORED_FIELD_ID_LENGTH, renameFormulaReferences } from '@/lib/formula/eval';
import { EnvelopeNotSealableError, assertEnvelopeCostsSealable } from '@/lib/pdf/envelope-seal-check';
import type { PdfSealCost } from '@/lib/pdf/seal-limits';
import { StampBudgetError, assertOrgStampRoom, stampImageBytes } from '@/lib/envelopes/stamp-budget';

export interface CreateEnvelopeState {
  ok: boolean;
  envelopeId?: string;
  error?: string;
  fieldErrors?: Record<string, string>;
}

/**
 * A client-made id (the builder sends UUIDs). Held short because these are
 * used as Map keys, alone or joined: V8 does not hash the content of a string
 * longer than 16,383 characters, so long same-length ids would all collide
 * and every lookup would compare them in full.
 */
const clientIdSchema = z.string().max(128);

const FieldItemSchema = z.object({
  id: clientIdSchema,
  documentClientId: clientIdSchema,
  recipientClientId: clientIdSchema,
  type: z.enum([
    'SIGNATURE', 'INITIALS', 'DATE', 'TEXT', 'NUMBER', 'CHECKBOX',
    'NAME', 'EMAIL', 'JOB_TITLE', 'PHONE', 'ADDRESS', 'COMPANY',
    'DROPDOWN', 'RADIO', 'FORMULA', 'ATTACHMENT',
    'APPROVE', 'DECLINE', 'NOTE', 'LINE', 'STAMP', 'DRAWING',
  ]),
  page: z.coerce.number().int().min(1).max(2000),
  x: z.coerce.number().min(0).max(1),
  y: z.coerce.number().min(0).max(1),
  w: z.coerce.number().min(0.005).max(1),
  h: z.coerce.number().min(0.005).max(1),
  required: z.coerce.boolean().optional().default(true),
  defaultValue:    z.string().max(2000).optional(),
  readOnly:        z.coerce.boolean().optional(),
  charLimit:       z.coerce.number().int().min(1).max(10000).optional(),
  pattern:         z.string().superRefine((p, ctx) => {
    const check = checkFieldPattern(p);
    if (!check.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: check.reason });
  }).optional(),
  patternMessage:  z.string().max(200).optional(),
  min:             z.coerce.number().optional(),
  max:             z.coerce.number().optional(),
  dataLabel:       z.string().max(120).optional(),
  // Its length is checked before this parse (fieldWithTooManyOptions).
  options:         z.array(z.string().min(1).max(120)).max(MAX_FIELD_OPTIONS, TOO_MANY_OPTIONS_MESSAGE).optional(),
  // As typed; stored with its references rewritten, which can lengthen it (MAX_FORMULA_LENGTH).
  formula:         z.string().max(MAX_TYPED_FORMULA_LENGTH).optional(),
  noteText:        z.string().max(2000).optional(),
  // Only the string's length is checked here. What the image is, and what it
  // costs to decode, is checked for all the fields' images together, after
  // this parse and before anything is stored (checkStampImages): decoding
  // each one as its field was parsed let one request hold the event loop for
  // as long as it had fields.
  stampImageBase64: z.string().max(300_000).optional(),
  // pdf-lib can only embed PNG or JPEG (no embedWebp exists), so WebP is
  // rejected here at the boundary rather than accepted and silently
  // rendering a blank stamp at seal time.
  stampMimeType:    z.enum(['image/png', 'image/jpeg']).optional(),
  condition:       z.object({
    whenFieldId:   clientIdSchema.min(1),
    equals:        z.string().max(2000),
  }).optional(),
});
// Approval-only envelopes need no fields; role-aware send checks run below.
const FieldsSchemaSend = z.array(FieldItemSchema);
const FieldsSchemaSave = z.array(FieldItemSchema);

const REVIEW_AGAIN = 'Remove this document and add it again, so you can review it before saving.';
const DocumentsSchema = z
  .array(
    z.object({
      clientId: clientIdSchema,
      // Stored as the document's name (EnvelopeItem.title), which every
      // page of the envelope reads: held to a file name's length.
      filename: z.string().min(1).refine((name) => !documentTitleTooLong(name), DOCUMENT_TITLE_TOO_LONG_MESSAGE),
      // The client's pageCount is ignored (dropped here): fields are checked
      // against the count of the stored canonical file, after upload.
      order: z.coerce.number().int().min(1).max(50),
      // The sha256 of the canonical copy the sender reviewed and placed
      // fields on (previewDocumentAction); the stored copy must match it.
      canonicalSha256: z.string({ required_error: REVIEW_AGAIN }).regex(/^[0-9a-f]{64}$/, REVIEW_AGAIN),
    }),
  )
  .min(1, 'Add at least one PDF');

const RecipientItemSchema = z.object({
  clientId: clientIdSchema,
  name: nameSchema,
  email: emailSchema,
  signingOrder: z.coerce.number().int().min(1).max(50),
  role: z.enum(['SIGNER', 'CC', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER']).optional().default('SIGNER'),
  // Optional per-recipient access code: 4–12 alphanumeric chars, stored as a
  // SHA-256 hash (see src/lib/access-code.ts) so the plaintext never lands
  // in the database.
  accessCode: z.string().trim().regex(ACCESS_CODE_PATTERN, 'Access code must be 4–12 letters or numbers').optional(),
  condition: z.object({
    whenFieldId: clientIdSchema.min(1),
    equals: z.string().max(2000),
  }).optional(),
});
// The count is checked before this parse, by the array's length.
const RecipientsSchemaSend = z.array(RecipientItemSchema)
  .min(1, 'Add at least one recipient')
  .max(BUILDER_MAX_RECIPIENTS, TOO_MANY_BUILDER_RECIPIENTS_MESSAGE);
const RecipientsSchemaSave = z.array(RecipientItemSchema).max(BUILDER_MAX_RECIPIENTS, TOO_MANY_BUILDER_RECIPIENTS_MESSAGE);

const Schema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  message: z.string().max(2000).optional(),
  emailSubject: z.string().trim().max(200).optional(),
  routingMode: z.enum(['SEQUENTIAL', 'PARALLEL']).default('SEQUENTIAL'),
  autoReminders: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  expiresInDays: z.coerce.number().int().min(1).max(365).optional(),
  intent: z.enum(['send', 'save']).default('send'),
});

export type DocumentPreviewResult =
  | { ok: true; canonical: Uint8Array; sha256: string; pageCount: number }
  | { ok: false; error: string };

/**
 * The canonical copy one PDF (`document`) would be stored as: what signers
 * will see and the seal will be built from. The builder renders, counts,
 * scans and places fields on these bytes, never the local file, and sends
 * their sha256 back with the envelope; `addEnvelopeFile` refuses a stored
 * copy with other bytes. Stores nothing. Refusals carry the save path's
 * messages, so the sender sees them as soon as they add the file.
 */
export async function previewDocumentAction(formData: FormData): Promise<DocumentPreviewResult> {
  const log = childLogger({ action: 'envelope_document_preview' });
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  if (!can(ctx, 'envelope:create', { orgId: ctx.orgId, createdById: ctx.userId })) {
    return { ok: false, error: 'You do not have permission to prepare envelopes.' };
  }
  const file = formData.get('document');
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: 'Attach a PDF.' };
  // The whole preview's time limit (document-work.ts): its wait for room, its
  // wait for a worker and its job are each cut to what is left of it.
  const deadline = requestDeadline(builderPreviewTimeoutMs());
  // One at a time per user, with Save/Send and clones (document-work.ts),
  // taken before the rate limit so a refused request spends no slot of it.
  // Released when this returns: the builder sends its next preview only
  // after this response arrives, so holding it longer would refuse that one.
  const endWork = beginDocumentWork(ctx.userId);
  if (!endWork) return { ok: false, error: DOCUMENT_WORK_BUSY_MESSAGE };
  try {
    const limit = await checkRateLimit(`preview:${ctx.orgId}:${ctx.userId}`, 'document_preview');
    if (!limit.allowed) {
      return { ok: false, error: 'Too many documents added in a short time. Wait a minute, then add this one again.' };
    }
    try {
      const preview = await previewEnvelopeFile({ ctx, buffer: Buffer.from(await file.arrayBuffer()), deadline });
      releaseAfterResponse(preview.release);
      return { ok: true, canonical: new Uint8Array(preview.bytes), sha256: preview.sha256, pageCount: preview.pageCount };
    } catch (err) {
      if (err instanceof UploadValidationError) {
        log.warn({ code: err.code }, 'document preview refused');
        return { ok: false, error: err.message };
      }
      log.error({ err: err instanceof Error ? err.name : 'unknown' }, 'document preview failed');
      return { ok: false, error: 'This PDF could not be prepared for review. Try adding it again.' };
    }
  } finally {
    endWork();
  }
}

/** Longest a preview's copy stays counted if Next never runs its `after` callback. */
const PREVIEW_RELEASE_FALLBACK_MS = 2 * 60_000;

/**
 * Keep a preview's canonical copy counted in the resident-bytes budget until
 * Next has sent the response that carries it (`after`), not just until the
 * action returns. A timer releases it anyway should that callback never run,
 * and outside a request (where `after` throws) it is released at once.
 *
 * The per-user slot is released when the action returns, so a copy can stay
 * counted after it: as long as the client takes to read the response, at most
 * PREVIEW_RELEASE_FALLBACK_MS. A user could hold several copies that way
 * only by reading responses slowly; behind nginx, which buffers the whole
 * response, the copy is released as soon as nginx has it.
 */
function releaseAfterResponse(release: () => void): void {
  setTimeout(release, PREVIEW_RELEASE_FALLBACK_MS).unref?.();
  try {
    after(release);
  } catch {
    release();
  }
}

/** Appended to an error returned after the draft exists, so the sender reviews it instead of retrying. */
const ENVELOPE_EXISTS =
  ' An envelope was already created. Open and review the existing envelope before taking further action.';

export async function createAndSendEnvelopeAction(
  _prev: CreateEnvelopeState,
  formData: FormData,
): Promise<CreateEnvelopeState> {
  const session = await getSession();
  if (!session) return { ok: false, error: 'Sign in required.' };
  // The role first: nothing of the request is parsed, and no worker job or
  // rate-limit slot is spent, for a caller who may not create envelopes.
  // (createDraft checks it again where the envelope is written.)
  if (!can({ userId: session.user.id, orgId: session.orgId, role: session.role }, 'envelope:create', {
    orgId: session.orgId,
    createdById: session.user.id,
  })) {
    return { ok: false, error: 'You do not have permission to prepare envelopes.' };
  }
  // One builder request per user at a time (with previews and clones), and
  // every canonical copy it prepared released however it ends: a refusal,
  // a thrown error or the redirect.
  const endWork = beginDocumentWork(session.user.id);
  if (!endWork) return { ok: false, error: DOCUMENT_WORK_BUSY_MESSAGE };
  const holding: Holding = { copies: [], deadline: requestDeadline(builderSaveTimeoutMs()) };
  try {
    return await createAndSend(session, formData, holding);
  } finally {
    for (const prepared of holding.copies) prepared?.release();
    holding.group?.release();
    endWork();
  }
}

/** What a Save/Send request holds in the resident-bytes budget, released when it ends. */
interface Holding {
  /** Its prepared copies, each until addEnvelopeFile has stored it. */
  copies: Array<PreparedUpload | undefined>;
  /** Its up-front reservation, which the copies draw on (resident-bytes.ts). */
  group?: ResidentBytesGroup;
  /**
   * Its overall time limit (document-work.ts), until the envelope is written:
   * every wait for room or a worker and every job is cut to what is left, so
   * the request ends, and lets all of this go, by then. The writes that
   * follow are not cut off part way, which would leave half an envelope.
   */
  deadline: RequestDeadline;
}

async function createAndSend(
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>,
  formData: FormData,
  holding: Holding,
): Promise<CreateEnvelopeState> {
  const prepared = holding.copies;
  const { deadline } = holding;
  const log = childLogger({ action: 'envelope_create_and_send' });
  const headerStore = await headers();
  const { ipAddress } = captureClientContext(headerStore);
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };

  // Counted before anything of the request is parsed, so a request that is
  // refused further down, by validation or by a document, is throttled like
  // one that goes through: parsing the fields, checking their stamp images
  // and preparing the documents (one worker job each) all come after this.
  // The per-user slot is already held (document-work.ts), so a request
  // refused for running beside another spends none of it.
  const limit = await checkRateLimit(`create:${ctx.orgId}:${ctx.userId}`, 'envelope_create');
  if (!limit.allowed) {
    return { ok: false, error: 'Too many envelopes saved or sent in a short time. Wait a minute, then try again.' };
  }

  const files = formData.getAll('document').filter((v): v is File => v instanceof File && v.size > 0);
  if (files.length === 0) {
    return { ok: false, error: 'Attach at least one PDF.' };
  }
  // Refuse before creating the envelope; addEnvelopeFile enforces it too.
  const { maxItems } = getEnvelopeSealLimits();
  if (files.length > maxItems) {
    return { ok: false, error: `An envelope can hold at most ${maxItems} documents. Split them across several envelopes.` };
  }

  const intent = (formData.get('intent') ?? 'send') === 'save' ? 'save' : 'send';

  // All three JSON sections are read, each held to what an envelope can
  // carry (by its size, then by the length of every array the schemas cap),
  // before zod looks at any element of one: a zod `.max()` still validates
  // every element (builder-input.ts). And before the stamp check's job.
  const section = (name: string) => String(formData.get(name) ?? '[]');
  let parsedDocs: z.infer<typeof DocumentsSchema>;
  let parsedFields: z.infer<typeof FieldsSchemaSend>;
  let parsedRecipients: z.infer<typeof RecipientsSchemaSend>;
  let validationSection = 'Documents';
  try {
    const rawDocs = parseBoundedJson('Documents', section('documents'), documentsBudget(files.length));
    if (Array.isArray(rawDocs) && rawDocs.length !== files.length) {
      return {
        ok: false,
        error: `Document mismatch: got ${files.length} files but ${rawDocs.length} document descriptors.`,
      };
    }
    validationSection = 'Fields';
    const fieldCaps = getFieldCaps();
    const rawFields = parseBoundedJson('Fields', section('fields'), fieldsBudget(fieldCaps.perEnvelope));
    if (Array.isArray(rawFields)) {
      assertFieldCount(rawFields.length, fieldCaps);
      const over = fieldWithTooManyOptions(rawFields);
      if (over >= 0) return { ok: false, error: `Fields ${over + 1} · options: ${TOO_MANY_OPTIONS_MESSAGE}` };
    }
    validationSection = 'Recipients';
    const rawRecipients = parseBoundedJson('Recipients', section('recipients'), recipientsBudget());
    if (Array.isArray(rawRecipients) && rawRecipients.length > BUILDER_MAX_RECIPIENTS) {
      return { ok: false, error: `Recipients: ${TOO_MANY_BUILDER_RECIPIENTS_MESSAGE}` };
    }

    validationSection = 'Documents';
    parsedDocs = DocumentsSchema.parse(rawDocs);
    const fieldsSchema = intent === 'save' ? FieldsSchemaSave : FieldsSchemaSend;
    const recipientsSchema = intent === 'save' ? RecipientsSchemaSave : RecipientsSchemaSend;
    validationSection = 'Fields';
    parsedFields = fieldsSchema.parse(rawFields);
    // Stamp images: bounded together (count, stored bytes, declared pixels),
    // then decoded in the worker, never here.
    const stamps = await checkStampImages(parsedFields, { key: `user:${ctx.userId}`, org: ctx.orgId });
    if (!stamps.ok) {
      if (stamps.reason === 'busy') return { ok: false, error: BUSY_MESSAGE };
      const at = stamps.field !== null ? ` ${stamps.field + 1} · stampImageBase64` : '';
      return { ok: false, error: `Fields${at}: ${stamps.message}` };
    }
    // What is stored is the image as it was checked, in normal form, not the
    // strings as they arrived.
    parsedFields = parsedFields.map((f, i) => (stamps.stamps[i] ? { ...f, ...stamps.stamps[i] } : f));
    validationSection = 'Recipients';
    parsedRecipients = recipientsSchema.parse(rawRecipients);
  } catch (err) {
    if (err instanceof FieldCapError || err instanceof BuilderSectionTooLargeError) return { ok: false, error: err.message };
    if (err instanceof z.ZodError && err.issues[0]) {
      const issue = err.issues[0];
      const path = issue.path.map((part) => typeof part === 'number' ? part + 1 : part).join(' · ');
      // Enum messages include the submitted value; show a safe instruction
      // instead, while retaining useful bounds/email validation messages.
      const message = issue.code === 'invalid_enum_value' || issue.code === 'invalid_literal'
        ? 'Choose a supported value.'
        : issue.message;
      return { ok: false, error: `${validationSection}${path ? ` ${path}` : ''}: ${message}` };
    }
    return { ok: false, error: `${validationSection} could not be read. Review this section before trying again.` };
  }

  // Recipient emails must be unique within an envelope.
  const seenEmails = new Set<string>();
  for (const r of parsedRecipients) {
    const e = r.email.toLowerCase();
    if (seenEmails.has(e)) {
      return { ok: false, error: `Recipient email "${r.email}" is duplicated.` };
    }
    seenEmails.add(e);
  }

  const parsed = Schema.safeParse({
    title: formData.get('title'),
    message: formData.get('message') || undefined,
    emailSubject: formData.get('emailSubject') || undefined,
    routingMode: formData.get('routingMode') || 'SEQUENTIAL',
    autoReminders: formData.get('autoReminders') ?? 'true',
    expiresInDays: formData.get('expiresInDays') || undefined,
    intent: formData.get('intent') || 'send',
  });
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.errors) {
      const key = String(issue.path[0]);
      fieldErrors[key] = issue.message;
    }
    return { ok: false, fieldErrors, error: 'Please fix the highlighted fields.' };
  }
  const input = parsed.data;

  // Refuse an oversized field set before anything is created.
  try {
    assertFieldCaps(parsedFields.map((f) => ({ document: f.documentClientId, page: f.page })));
    assertPatternFieldCap(parsedFields.map((f) => ({ recipient: f.recipientClientId, pattern: f.pattern })));
  } catch (err) {
    if (err instanceof FieldCapError) return { ok: false, error: err.message };
    throw err;
  }

  // Validate every field references a known document and recipient. Each
  // field's page is checked against the stored page count after upload.
  const docByClientId = new Map(parsedDocs.map((d) => [d.clientId, d]));
  const recByClientId = new Map(parsedRecipients.map((r) => [r.clientId, r]));
  for (const f of parsedFields) {
    const d = docByClientId.get(f.documentClientId);
    if (!d) return { ok: false, error: 'A field references an unknown document.' };
    if (!recByClientId.has(f.recipientClientId)) {
      return { ok: false, error: 'A field references an unknown recipient.' };
    }
    if (f.x + f.w > 1.0001 || f.y + f.h > 1.0001) {
      return { ok: false, error: `A field on page ${f.page} of ${d.filename} extends past page bounds. Move or resize it before continuing.` };
    }
  }

  // Conditions and formulas: only ones the server can enforce from values it
  // settles itself (fields/rules.ts), refused here before anything is
  // written. A formula names a field by its client id or its data label, as
  // `rewriteFormulaRefs` below resolves it; a condition or ref naming no
  // field is dropped or kept verbatim below, as before.
  const fieldClientIds = new Set(parsedFields.map((f) => f.id));
  const clientIdByLabel = new Map<string, string>();
  for (const f of parsedFields) if (f.dataLabel) clientIdByLabel.set(f.dataLabel.trim(), f.id);
  // A formula is checked as it will be stored, not as typed: each reference
  // to one of these fields rewritten to a stored id (as `rewriteFormulaRefs`
  // below does), which can make it longer, up to MAX_FORMULA_LENGTH, and an
  // envelope's formulas longer in all.
  const storedIdLike = 'x'.repeat(STORED_FIELD_ID_LENGTH);
  const asStored = (formula: string) => renameFormulaReferences(formula, (key) =>
    fieldClientIds.has(key) || clientIdByLabel.has(key) ? storedIdLike : key) ?? formula;
  const ruleProblem = fieldRuleProblem({
    fields: parsedFields.map((f) => ({
      id: f.id,
      type: f.type,
      recipientId: f.recipientClientId,
      condition: f.condition,
      formula: f.formula === undefined ? undefined : asStored(f.formula),
      formulaRefs: f.type === 'FORMULA' && f.formula
        ? formulaRefs(f.formula).flatMap((ref) => {
            const id = fieldClientIds.has(ref) ? ref : clientIdByLabel.get(ref);
            return id ? [id] : [];
          })
        : undefined,
    })),
    recipients: parsedRecipients.map((r) => ({
      id: r.clientId, name: r.name, recipientRole: r.role, signingOrder: r.signingOrder, condition: r.condition,
    })),
    routingMode: input.routingMode,
  });
  if (ruleProblem) return { ok: false, error: ruleProblem };
  // A default or read-only flag only where the signing page shows the value
  // as the text it submits (fields/defaults.ts), refused before anything is written.
  const defaultsProblem = fieldDefaultsProblem(parsedFields);
  if (defaultsProblem) return { ok: false, error: defaultsProblem };

  // Match lifecycle validation before any writes, so a correctable builder
  // error cannot leave a partially created envelope behind on every retry.
  // Approvers gate routing without filling fields; CC recipients take no action.
  if (intent === 'send') {
    const fieldFillers = parsedRecipients.filter((r) => r.role !== 'CC' && r.role !== 'APPROVER');
    if (!parsedRecipients.some((r) => r.role !== 'CC')) {
      return { ok: false, error: 'Add at least one signer, witness, or approver before sending.' };
    }
    if (fieldFillers.length > 0 && !parsedFields.some((f) => f.required)) {
      return { ok: false, error: 'Mark at least one field as required before sending. Select a signature field and enable Required.' };
    }
    for (const r of parsedRecipients) {
      if (r.role === 'CC' || r.role === 'APPROVER') continue;
      const has = parsedFields.some((f) => f.recipientClientId === r.clientId);
      if (!has) {
        return { ok: false, error: `Recipient "${r.name || r.email}" has no fields assigned.` };
      }
    }
  }

  // Whether a pattern is slow is measured, in a worker, against values built
  // from the pattern (src/lib/fields/pattern-server.ts). One that is slow is
  // refused here, where the sender can change it, before anything is created.
  // After every check above, which cost nothing next to it: a request they
  // refuse never takes a turn in the senders' timing lane. Before the
  // documents are prepared, which costs more.
  const fieldPatterns = parsedFields.map((f) => f.pattern).filter((p): p is string => !!p);
  if (fieldPatterns.length > 0) {
    const speeds = await checkFieldPatternSpeeds(fieldPatterns, { sender: session.orgId });
    if (speeds.slow.length > 0) return { ok: false, error: slowPatternMessage(speeds.slow[0]!) };
    if (speeds.untimed.length > 0) {
      return { ok: false, error: 'The validation patterns could not be checked just now. Try again shortly.' };
    }
  }

  // Make each document's canonical copy and compare it with the one the
  // sender reviewed before anything is created, so a refusal leaves no draft
  // behind and the builder stays usable: the sender removes the document and
  // adds it again. addEnvelopeFile stores these same copies (no second job).
  // The copies prepared so far are held until then, so their summed seal
  // cost is checked against the envelope-wide caps after each one: the
  // request stops (and lets them go) as soon as they could never be saved
  // as one envelope, rather than after preparing every document.
  //
  // Room for the most it can hold at once (every document, or as many as
  // the envelope caps let through plus the one that passes them) is reserved
  // once, before the first, so it never waits for room while holding copies.
  // After each document it shrinks to what is held plus what could still
  // come, so a long request does not keep room it can no longer use.
  const maxCopyBytes = getPdfSealLimits().maxSealBytes;
  const envelopeMaxBytes = getEnvelopeSealLimits().maxSealBytes;
  const stillToCome = (remaining: number, costBytes: number) =>
    remaining <= 0 ? 0 : Math.min(remaining * maxCopyBytes, Math.max(0, envelopeMaxBytes - costBytes) + maxCopyBytes);
  let room = stillToCome(files.length, 0);
  // The checks above wait for workers of their own (stamp images, patterns).
  if (deadline.expired()) {
    log.warn('out of time before preparing the documents');
    return { ok: false, error: OUT_OF_TIME_MESSAGE };
  }
  try {
    holding.group = await reserveResidentGroup(room, deadline.clamp(pdfWorkerQueueMs()), { caller: session.orgId });
  } catch (err) {
    if (!(err instanceof ResidentBytesBusyError)) throw err;
    log.warn('no room to prepare the documents');
    return { ok: false, error: BUSY_MESSAGE };
  }
  const costs: PdfSealCost[] = [];
  for (let i = 0; i < files.length; i++) {
    const desc = parsedDocs[i]!;
    let copy: PreparedUpload;
    try {
      copy = await prepareUploadedPdf(Buffer.from(await files[i]!.arrayBuffer()), {
        group: holding.group,
        orgId: session.orgId,
        deadline,
      });
    } catch (err) {
      if (!(err instanceof UploadValidationError)) throw err;
      log.warn({ code: err.code }, 'upload validation failed');
      return { ok: false, error: `${desc.filename}: ${err.message}` };
    }
    prepared.push(copy);
    if (copy.canonical.sha256 !== desc.canonicalSha256) {
      log.warn({ document: i + 1 }, 'canonical copy differs from the reviewed one');
      return { ok: false, error: `${desc.filename}: ${CHANGED_SINCE_REVIEW_MESSAGE}` };
    }
    costs.push(copy.canonical.sealCost);
    try {
      assertEnvelopeCostsSealable(costs);
    } catch (err) {
      if (!(err instanceof EnvelopeNotSealableError)) throw err;
      log.warn({ document: i + 1 }, 'documents exceed the envelope-wide seal caps');
      return { ok: false, error: `${desc.filename}: ${err.message}` };
    }
    room = Math.min(
      room,
      holding.group.held + stillToCome(files.length - i - 1, costs.reduce((sum, cost) => sum + cost.bytes, 0)),
    );
    holding.group.reserve(room);
  }
  // Nothing more will be prepared: only the copies still held count from here.
  holding.group.reserve(0);

  // The stamps this envelope will store, against the organisation's budget
  // before anything is written (stamp-budget.ts). Nothing is charged here:
  // each stamp is charged with its field's row (addField), so a save that
  // fails before or while writing them costs only what it stored.
  try {
    await assertOrgStampRoom(ctx.orgId, stampImageBytes(parsedFields.map((f) => ({ meta: { stampImageBase64: f.stampImageBase64 } }))));
  } catch (err) {
    if (err instanceof StampBudgetError) return { ok: false, error: err.message };
    throw err;
  }

  let envelopeId: string | undefined;
  try {
    const env = await createDraft(ctx, { title: input.title, message: input.message });
    envelopeId = env.id;

    // Persist routing + expiry + email subject + reminder cadence.
    const envelopeUpdate: { routingMode?: 'PARALLEL' | 'SEQUENTIAL'; expiresAt?: Date } = {};
    if (input.routingMode === 'PARALLEL') envelopeUpdate.routingMode = 'PARALLEL';
    if (input.expiresInDays) {
      envelopeUpdate.expiresAt = new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000);
    }
    if (Object.keys(envelopeUpdate).length > 0) {
      await prisma.envelope.update({ where: { id: env.id }, data: envelopeUpdate });
    }

    // Persist email subject + reminder toggle on the envelope_meta row.
    const reminderSettings = input.autoReminders
      ? { daysBeforeFirst: 3, daysBetween: 3, maxReminders: 3 }
      : { daysBeforeFirst: 0, daysBetween: 0, maxReminders: 0 };
    await prisma.envelopeMeta.upsert({
      where: { envelopeId: env.id },
      update: {
        reminderSettings,
        emailSubject: input.emailSubject ?? null,
      },
      create: {
        envelopeId: env.id,
        reminderSettings,
        emailSubject: input.emailSubject ?? null,
      },
    });

    const itemByClientId = new Map<string, string>();
    const pageCountByClientId = new Map<string, number>();
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      const desc = parsedDocs[i]!;
      const { item } = await addEnvelopeFile({
        ctx,
        envelopeId: env.id,
        buffer: Buffer.from(await file.arrayBuffer()),
        declaredMime: file.type || 'application/pdf',
        filename: desc.filename || file.name,
        reviewedCanonicalSha256: desc.canonicalSha256,
        prepared: prepared[i],
      });
      // Stored: its canonical copy need not be held any longer.
      prepared[i]?.release();
      prepared[i] = undefined;
      itemByClientId.set(desc.clientId, item.id);
      pageCountByClientId.set(desc.clientId, item.pageCount);
    }

    // The page count is the server's, from the canonical file.
    for (const f of parsedFields) {
      const d = docByClientId.get(f.documentClientId)!;
      const pageCount = pageCountByClientId.get(f.documentClientId) ?? 0;
      if (f.page > pageCount) {
        return {
          ok: false,
          envelopeId: env.id,
          error: `Field on page ${f.page} of ${d.filename}, but that document has ${pageCount} page${pageCount === 1 ? '' : 's'}.${ENVELOPE_EXISTS}`,
        };
      }
    }

    const recipientByClientId = new Map<string, string>();
    for (const r of parsedRecipients) {
      const created = await addRecipient({
        ctx,
        envelopeId: env.id,
        email: r.email,
        name: r.name,
        signingOrder: r.signingOrder,
        role: r.role,
      });
      // Access codes live outside addRecipient (service layer is untouched);
      // persist the hash directly once the row exists.
      if (r.accessCode) {
        await prisma.recipient.update({
          where: { id: created.id },
          data: { accessCodeHash: hashAccessCode(r.accessCode) },
        });
      }
      recipientByClientId.set(r.clientId, created.id);
    }

    // First pass: create every field. We capture the clientId → dbId mapping
    // so we can fix up cross-field references (Conditional logic) in a
    // second pass — at parse time the client only knows its own UUIDs.
    const fieldClientIdToDbId = new Map<string, string>();
    for (const f of parsedFields) {
      const itemId = itemByClientId.get(f.documentClientId);
      const recipientId = recipientByClientId.get(f.recipientClientId);
      if (!itemId || !recipientId) continue; // shouldn't happen — validated above
      const created = await addField({
        ctx,
        envelopeItemId: itemId,
        recipientId,
        type: f.type,
        page: f.page,
        x: f.x,
        y: f.y,
        w: f.w,
        h: f.h,
        required: f.required ?? true,
        defaultValue: f.defaultValue,
        meta: {
          readOnly: f.readOnly,
          charLimit: f.charLimit,
          pattern: f.pattern,
          patternMessage: f.patternMessage,
          min: f.min,
          max: f.max,
          dataLabel: f.dataLabel,
          options: f.options,
          formula: f.formula, // remapped in pass 2
          noteText: f.noteText,
          stampImageBase64: f.stampImageBase64,
          stampMimeType: f.stampMimeType,
        },
      });
      fieldClientIdToDbId.set(f.id, created.id);
    }

    // Build a quick lookup of dataLabel → dbId so formula refs that use a
    // human-readable label get rewritten to DB ids too.
    const dataLabelToDbId = new Map<string, string>();
    for (const f of parsedFields) {
      if (!f.dataLabel) continue;
      const dbId = fieldClientIdToDbId.get(f.id);
      if (dbId) dataLabelToDbId.set(f.dataLabel.trim(), dbId);
    }
    /**
     * Rewrite `{token}` refs inside a formula. token may be either a client-side
     * UUID (form-time) or a sender-supplied dataLabel; both resolve to the same
     * source field's DB id. Unknown tokens are preserved verbatim so the sender
     * sees the broken ref in their builder rather than a silent NaN. The refs
     * are the evaluator's own (`renameFormulaReferences`); a formula it cannot
     * read was refused above, so none is kept as it came.
     */
    function rewriteFormulaRefs(src: string): string {
      return renameFormulaReferences(src, (key) =>
        fieldClientIdToDbId.get(key) ?? dataLabelToDbId.get(key) ?? key) ?? src;
    }

    // Second pass: cross-field reference remapping. Both Conditional logic
    // (`condition.whenFieldId`) and FORMULA expressions reference other fields
    // by client UUID at form time; rewrite both to DB ids now that the full
    // map is known.
    for (const f of parsedFields) {
      const dbId = fieldClientIdToDbId.get(f.id);
      if (!dbId) continue;
      const needsCondition = !!f.condition;
      const needsFormula = !!f.formula;
      if (!needsCondition && !needsFormula) continue;
      const existing = await prisma.field.findUnique({ where: { id: dbId }, select: { meta: true } });
      const merged: Record<string, unknown> = {
        ...((existing?.meta && typeof existing.meta === 'object') ? existing.meta as Record<string, unknown> : {}),
      };
      if (needsCondition) {
        const sourceDbId = fieldClientIdToDbId.get(f.condition!.whenFieldId);
        if (sourceDbId) {
          merged.condition = { whenFieldId: sourceDbId, equals: f.condition!.equals };
        } else {
          // Source was filtered out — drop the rule rather than orphan it.
          delete merged.condition;
        }
      }
      if (needsFormula) {
        merged.formula = rewriteFormulaRefs(f.formula!);
      }
      await prisma.field.update({
        where: { id: dbId },
        data: { meta: merged as Prisma.InputJsonValue },
      });
    }

    // Persist per-recipient conditional-routing rules. Same shape as the
    // field condition: source is a DB field id, equals is the trigger value.
    for (const r of parsedRecipients) {
      if (!r.condition) continue;
      const recipientDbId = recipientByClientId.get(r.clientId);
      const sourceDbId = fieldClientIdToDbId.get(r.condition.whenFieldId);
      if (!recipientDbId || !sourceDbId) continue;
      await prisma.recipient.update({
        where: { id: recipientDbId },
        data: {
          meta: { condition: { whenFieldId: sourceDbId, equals: r.condition.equals } } as Prisma.InputJsonValue,
        },
      });
    }

    if (input.intent === 'send') {
      // CC-only envelopes can't be sent (need at least one signer with fields).
      // The fields-per-recipient validation above already guarantees signers
      // got fields, so just send.
      await sendEnvelope({ ctx, envelopeId: env.id });
    }
    // intent === 'save' leaves the envelope as DRAFT and redirects.
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to create envelope';
    if (err instanceof UploadValidationError) {
      log.warn({ code: err.code }, 'upload validation failed');
    } else {
      log.error({ err: message, ipAddress, envelopeId }, 'envelope creation failed');
    }
    // Later stages may have persisted documents or even dispatched invites.
    // Return the existing envelope for review instead of inviting a retry
    // that would create a second envelope with the same recipients.
    if (envelopeId) {
      return {
        ok: false,
        envelopeId,
        error: `${message}${ENVELOPE_EXISTS}`,
      };
    }
    return { ok: false, error: message };
  }

  redirect(`/dashboard/envelopes/${envelopeId}`);
}
