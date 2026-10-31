import { Prisma, EnvelopeStatus, FieldType, RecipientRole } from '@prisma/client';
import { prisma } from '../prisma';
import { authorize, type AuthnContext } from '../authz/can';
import { recordEnvelopeEvent } from '../audit/envelope';
import { prepareUploadedPdf, readPdfFromStorage, saveUploadedPdf, scanFile, UploadValidationError } from '../storage';
import { childLogger } from '../logger';
import { assertCanAddField } from './field-caps';
import { getEnvelopeSealLimits, type PdfSealCost } from '../pdf/seal-limits';
import { EnvelopeNotSealableError, assertEnvelopeItemsSealable } from '../pdf/envelope-seal-check';
import { CURRENT_CANONICAL_VERSION, CanonicalRefusedError, ensureCanonicalDocument } from '../pdf/canonical-source';
import { PdfWorkerError } from '../pdf-worker/runner';

const log = childLogger({ module: 'envelope-service' });

export interface CreateDraftArgs {
  title: string;
  message?: string;
}

export async function createDraft(ctx: AuthnContext, args: CreateDraftArgs) {
  authorize(ctx, 'envelope:create', { orgId: ctx.orgId, createdById: ctx.userId });

  const env = getDefaultEnvelopeTtlMs();
  const envelope = await prisma.envelope.create({
    data: {
      orgId: ctx.orgId,
      createdById: ctx.userId,
      type: 'DOCUMENT',
      status: 'DRAFT',
      title: args.title,
      message: args.message ?? null,
      expiresAt: new Date(Date.now() + env),
      meta: { create: {} },
    },
  });

  await recordEnvelopeEvent({
    envelopeId: envelope.id,
    type: 'envelope.created',
    actorUserId: ctx.userId,
    data: { title: envelope.title },
  });
  return envelope;
}

/** A document's own seal cost against the envelope-wide caps, refused with the upload's codes. */
async function assertSealableWith(
  existing: ReadonlyArray<{ title: string; documentFileId: string }>,
  sealCost: PdfSealCost,
): Promise<void> {
  try {
    await assertEnvelopeItemsSealable(existing, [sealCost]);
  } catch (e) {
    if (e instanceof EnvelopeNotSealableError) {
      throw new UploadValidationError(e.retryable ? 'busy' : 'envelope_too_complex', e.message);
    }
    throw e;
  }
}

export const CHANGED_SINCE_REVIEW_MESSAGE = 'This document changed since you reviewed it. Add it again.';

/**
 * What a sender reviews before saving: the canonical copy `addEnvelopeFile`
 * would store for `buffer`, made by the same checks and the same worker job
 * (its concurrency limits included), with nothing stored. Throws
 * UploadValidationError with the save path's message, and AuthorizationError
 * for a role that cannot create envelopes.
 */
export async function previewEnvelopeFile(args: { ctx: AuthnContext; buffer: Buffer }) {
  authorize(args.ctx, 'envelope:create', { orgId: args.ctx.orgId, createdById: args.ctx.userId });
  const { canonical } = await prepareUploadedPdf(args.buffer);
  // The envelope-wide caps on this document alone; the save checks it with
  // the envelope's other documents.
  await assertSealableWith([], canonical.sealCost);
  return { bytes: canonical.bytes, sha256: canonical.sha256, pageCount: canonical.pageCount };
}

/** A stored document about to be copied into a new envelope, with the canonical copy its fields were placed on. */
export interface DocumentToCopy {
  title: string;
  /** The stored original, to upload into the new envelope. */
  buffer: Buffer;
  /** The source document's canonical sha256: what its fields were placed on and its signers saw. */
  canonicalSha256: string;
}

/**
 * Copying stored documents into a new envelope (clone) uploads each
 * original again, which makes a new canonical copy, and places the source's
 * fields on it. Those fields were placed on the source's canonical copy, so
 * the two must be the same bytes: a document the canonicalizer now prepares
 * differently is refused, all such documents named, before anything is
 * created. Throws UploadValidationError with a message for the sender.
 */
export async function prepareDocumentsToCopy(
  ctx: AuthnContext,
  items: ReadonlyArray<{ title: string; documentFileId: string; storagePath: string }>,
): Promise<DocumentToCopy[]> {
  const docs: DocumentToCopy[] = [];
  const changed: string[] = [];
  for (const item of items) {
    let source: { sha256: string };
    let buffer: Buffer;
    try {
      // The source's copy (made now for a row from before canonical copies, as sending it would).
      source = await ensureCanonicalDocument(item.documentFileId);
      buffer = Buffer.from(await readPdfFromStorage(item.storagePath));
    } catch (err) {
      if (err instanceof CanonicalRefusedError) {
        throw new UploadValidationError('unsupported_content', `"${item.title}" can't be copied: ${err.message}`);
      }
      if (err instanceof PdfWorkerError && (err.reason === 'busy' || err.reason === 'unavailable')) {
        throw new UploadValidationError('busy', 'DocuRidge is busy processing other documents. Try again in a minute.');
      }
      log.error({ documentFileId: item.documentFileId, err: err instanceof Error ? err.name : 'unknown' }, 'copy: source document unreadable');
      throw new UploadValidationError('unreadable_pdf', `"${item.title}" could not be read, so it could not be copied.`);
    }
    const { canonical } = await prepareUploadedPdf(buffer);
    if (canonical.sha256 !== source.sha256) changed.push(item.title);
    docs.push({ title: item.title, buffer, canonicalSha256: source.sha256 });
  }
  if (changed.length > 0) {
    throw new UploadValidationError(
      'changed_since_review',
      changed.map((title) => `"${title}" must be added again: DocuRidge now prepares it differently.`).join(' '),
    );
  }
  return docs;
}

export async function addEnvelopeFile(args: {
  ctx: AuthnContext;
  envelopeId: string;
  buffer: Buffer;
  declaredMime: string;
  filename: string;
  /**
   * The sha256 of the canonical copy the sender reviewed (`previewEnvelopeFile`).
   * When set, a stored copy with other bytes is refused before any row is written.
   */
  reviewedCanonicalSha256?: string;
}) {
  const env = await loadEnvelopeForMutation(args.ctx, args.envelopeId);

  // Envelope-wide seal caps (seal-limits.ts): the number of documents, and
  // the documents' summed seal cost, which one seal has to hold at once.
  // The send-time check repeats this, so a concurrent upload that slips past
  // it is still refused before anyone signs.
  const existing = await prisma.envelopeItem.findMany({
    where: { envelopeId: env.id },
    orderBy: { order: 'asc' },
    select: { title: true, documentFileId: true },
  });
  const { maxItems } = getEnvelopeSealLimits();
  if (existing.length >= maxItems) {
    throw new UploadValidationError(
      'too_many_documents',
      `An envelope can hold at most ${maxItems} document${maxItems === 1 ? '' : 's'}. Split the documents across several envelopes.`,
    );
  }

  const stored = await saveUploadedPdf({
    orgId: args.ctx.orgId,
    buffer: args.buffer,
    declaredMime: args.declaredMime,
  });
  // The sender placed fields on the copy they reviewed; signers and the seal
  // get the stored one. They must be the same bytes.
  if (args.reviewedCanonicalSha256 !== undefined && args.reviewedCanonicalSha256 !== stored.canonical.sha256) {
    log.warn({ envelopeId: env.id }, 'stored canonical copy differs from the reviewed one');
    throw new UploadValidationError('changed_since_review', CHANGED_SINCE_REVIEW_MESSAGE);
  }
  await assertSealableWith(existing, stored.canonical.sealCost);
  const scanStatus = await scanFile(args.buffer);

  const docFile = await prisma.documentFile.create({
    data: {
      orgId: args.ctx.orgId,
      storageType: 'LOCAL_FS',
      storagePath: stored.relativePath,
      mimeType: stored.mimeType,
      sizeBytes: stored.sizeBytes,
      sha256: stored.sha256,
      uploadedById: args.ctx.userId,
      scanStatus,
      scannedAt: new Date(),
      canonicalStoragePath: stored.canonical.relativePath,
      canonicalSha256: stored.canonical.sha256,
      canonicalVersion: CURRENT_CANONICAL_VERSION,
      canonicalPageCount: stored.canonical.pageCount,
      canonicalSealCost: { ...stored.canonical.sealCost },
    },
  });

  const lastOrder = await prisma.envelopeItem.aggregate({
    where: { envelopeId: env.id },
    _max: { order: true },
  });
  const order = (lastOrder._max.order ?? 0) + 1;

  const item = await prisma.envelopeItem.create({
    data: {
      envelopeId: env.id,
      documentFileId: docFile.id,
      order,
      title: args.filename,
      // The server's count, from the canonical file; the client's is never trusted.
      pageCount: stored.canonical.pageCount,
    },
  });

  await recordEnvelopeEvent({
    envelopeId: env.id,
    type: 'envelope.field_added', // re-using the broader type; specific events come in Phase 3
    actorUserId: args.ctx.userId,
    data: { documentFileId: docFile.id, sha256: stored.sha256, sizeBytes: stored.sizeBytes },
  });
  return { item, docFile };
}

export interface AddRecipientArgs {
  ctx: AuthnContext;
  envelopeId: string;
  email: string;
  name: string;
  role?: RecipientRole;
  signingOrder?: number;
}

export async function addRecipient(args: AddRecipientArgs) {
  const env = await loadEnvelopeForMutation(args.ctx, args.envelopeId);
  const lastOrder = await prisma.recipient.aggregate({
    where: { envelopeId: env.id },
    _max: { signingOrder: true },
  });
  const signingOrder = args.signingOrder ?? (lastOrder._max.signingOrder ?? 0) + 1;

  const recipient = await prisma.recipient.create({
    data: {
      envelopeId: env.id,
      email: args.email.toLowerCase().trim(),
      name: args.name.trim(),
      recipientRole: args.role ?? 'SIGNER',
      signingOrder,
    },
  });

  await recordEnvelopeEvent({
    envelopeId: env.id,
    type: 'envelope.recipient_added',
    actorUserId: args.ctx.userId,
    data: { recipientId: recipient.id, email: recipient.email, name: recipient.name },
  });
  return recipient;
}

export interface AddFieldArgs {
  ctx: AuthnContext;
  envelopeItemId: string;
  recipientId: string;
  type: FieldType;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  required?: boolean;
  defaultValue?: string;
  meta?: FieldMeta;
}

/** Sender-configured per-field properties. Stored in `Field.meta` JSON. */
export interface FieldMeta {
  readOnly?: boolean;
  charLimit?: number;
  pattern?: string;
  patternMessage?: string;
  min?: number;
  max?: number;
  dataLabel?: string;
  /** DROPDOWN / RADIO: the set of values the recipient picks from. */
  options?: string[];
  /** FORMULA: expression evaluated against other fields' values. */
  formula?: string;
  /** NOTE: static annotation text rendered on the document. */
  noteText?: string;
  /** STAMP: sender-uploaded image (base64, no data: prefix). */
  stampImageBase64?: string;
  /** STAMP: MIME type of the uploaded image. */
  stampMimeType?: string;
  /**
   * Conditional visibility — field only renders / is enforced when the
   * value of `whenFieldId` equals `equals`. `whenFieldId` is the DB Field id.
   */
  condition?: { whenFieldId: string; equals: string };
}

export async function addField(args: AddFieldArgs) {
  const item = await prisma.envelopeItem.findUnique({
    where: { id: args.envelopeItemId },
    include: { envelope: true },
  });
  if (!item || item.envelope.orgId !== args.ctx.orgId) {
    throw new Error('Envelope item not found');
  }
  const env = await loadEnvelopeForMutation(args.ctx, item.envelopeId);

  // Recipient must belong to the same envelope.
  const recipient = await prisma.recipient.findUnique({
    where: { id: args.recipientId },
  });
  if (!recipient || recipient.envelopeId !== env.id) {
    throw new Error('Recipient not found in this envelope');
  }

  // Bounds check fractional coords.
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  const x = clamp01(args.x);
  const y = clamp01(args.y);
  const w = clamp01(args.w);
  const h = clamp01(args.h);
  if (x + w > 1.0001 || y + h > 1.0001) {
    throw new Error('Field extends past page bounds');
  }

  const page = Math.max(1, args.page | 0);
  assertCanAddField({
    envelopeCount: await prisma.field.count({ where: { envelopeId: env.id } }),
    pageCount: await prisma.field.count({ where: { envelopeId: env.id, envelopeItemId: item.id, page } }),
  });

  const field = await prisma.field.create({
    data: {
      envelopeId: env.id,
      envelopeItemId: item.id,
      recipientId: recipient.id,
      type: args.type,
      page,
      x: new Prisma.Decimal(x),
      y: new Prisma.Decimal(y),
      w: new Prisma.Decimal(w),
      h: new Prisma.Decimal(h),
      required: args.required ?? true,
      defaultValue: args.defaultValue ?? null,
      meta: args.meta && hasAnyMeta(args.meta) ? (args.meta as Prisma.InputJsonValue) : Prisma.JsonNull,
    },
  });

  await recordEnvelopeEvent({
    envelopeId: env.id,
    type: 'envelope.field_added',
    actorUserId: args.ctx.userId,
    data: { fieldId: field.id, type: field.type, page: field.page, recipientId: recipient.id },
  });
  return field;
}

function hasAnyMeta(m: FieldMeta): boolean {
  return Object.values(m).some((v) => v !== undefined && v !== null && v !== '');
}

export async function removeField(args: {
  ctx: AuthnContext;
  fieldId: string;
}) {
  const field = await prisma.field.findUnique({
    where: { id: args.fieldId },
    include: { envelope: true },
  });
  if (!field || field.envelope.orgId !== args.ctx.orgId) {
    throw new Error('Field not found');
  }
  const env = await loadEnvelopeForMutation(args.ctx, field.envelopeId);
  await prisma.field.delete({ where: { id: field.id } });
  await recordEnvelopeEvent({
    envelopeId: env.id,
    type: 'envelope.field_removed',
    actorUserId: args.ctx.userId,
    data: { fieldId: args.fieldId },
  });
}

export async function getEnvelopeForOwner(ctx: AuthnContext, envelopeId: string) {
  const env = await prisma.envelope.findFirst({
    where: { id: envelopeId, orgId: ctx.orgId, deletedAt: null },
    include: {
      items: { include: { documentFile: true }, orderBy: { order: 'asc' } },
      recipients: { orderBy: { signingOrder: 'asc' } },
      // No fields: their values and stamp images are what an envelope stores
      // in bulk, and neither the envelope page nor its document route uses them.
      meta: true,
    },
  });
  if (!env) return null;
  authorize(ctx, 'envelope:read', { orgId: env.orgId, createdById: env.createdById });
  return env;
}

async function loadEnvelopeForMutation(ctx: AuthnContext, envelopeId: string) {
  const env = await prisma.envelope.findFirst({
    where: { id: envelopeId, orgId: ctx.orgId, deletedAt: null },
  });
  if (!env) throw new Error('Envelope not found');
  authorize(ctx, 'envelope:update', { orgId: env.orgId, createdById: env.createdById });
  if (env.status !== 'DRAFT') {
    throw new Error('Envelope is not editable in its current state');
  }
  return env;
}

function getDefaultEnvelopeTtlMs(): number {
  return 30 * 24 * 60 * 60 * 1000;
}

export { EnvelopeStatus };
