import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { authorize, type AuthnContext } from '../authz/can';
import { recordEnvelopeEvent } from '../audit/envelope';
import { assertRecipientCount } from '../audit/chain-budget';
import { canonicalJson } from '../audit/canonical';
import { childLogger } from '../logger';
import { assertEnvelopeItemsSealable } from '../pdf/envelope-seal-check';
import { assertFieldCaps, assertPatternFieldCap, fieldMetaPattern } from '../envelopes/field-caps';
import { assertFieldDefaultsAllowed, assertFormulasReadable } from '../fields/rules';
import { getEnv } from '../env';
import { chargeOrgStampBytes, stampImageBytes } from '../envelopes/stamp-budget';
import { beginTemplateCopy } from './copy-gate';
import { EMAIL_ADDRESS_MAX } from '../email-address';
import { isSingleLineText } from '../storable-text';

/** The longest recipient name a template's role takes: what the builder, the public form, bulk send and the API accept. */
const RECIPIENT_NAME_MAX = 120;

/** Refused, with nothing read or written, when a role's name or address is over its length or not one line. */
export const RECIPIENT_DETAILS_INVALID_MESSAGE =
  `A recipient's name can be at most ${RECIPIENT_NAME_MAX} characters and an email address at most ${EMAIL_ADDRESS_MAX}, each on one line.`;

const log = childLogger({ module: 'templates' });

/** The columns of a field a copy writes again: never its value, which a copy drops. */
const COPIED_FIELD = {
  id: true, envelopeItemId: true, recipientId: true, type: true, page: true,
  x: true, y: true, w: true, h: true, required: true, defaultValue: true, meta: true,
} as const;

export class TemplateLimitError extends Error {
  constructor(max: number) {
    super(`Your organisation already has ${max} templates, the most it may have (deleted templates count, as they are kept). Ask your administrator to raise the limit.`);
    this.name = 'TemplateLimitError';
  }
}

/**
 * Every template is a full copy of its source's field rows and stamp
 * images, and nothing removes one (a deleted template is only marked so), so
 * the templates an organisation may hold, deleted ones included, are
 * bounded (ORG_MAX_TEMPLATES). Called inside the copy gate, where the
 * organisation runs one copy at a time, so two saves cannot both pass at
 * the edge.
 */
async function assertTemplateRoom(orgId: string): Promise<void> {
  const max = getEnv().ORG_MAX_TEMPLATES;
  const held = await prisma.envelope.count({ where: { orgId, type: 'TEMPLATE' } });
  if (held >= max) throw new TemplateLimitError(max);
}

/**
 * Save an existing envelope as a reusable template.
 *
 *   - Creates a new Envelope row with type=TEMPLATE, copying:
 *     - items (the same DocumentFile is referenced — content-addressed, no re-upload)
 *     - fields (with x/y/w/h, type, page, required, defaultValue, mapped to the new recipient ids)
 *     - recipients as ROLES — recipient.name becomes the role label, recipient.email is set to a
 *       template-only placeholder so the row is well-formed but unmistakable
 *   - The source envelope is left untouched.
 *
 * The role label (Recipient.name on a TEMPLATE) is what the instantiator will see and what they
 * map real emails onto.
 */
export async function saveEnvelopeAsTemplate(args: {
  ctx: AuthnContext;
  sourceEnvelopeId: string;
  title: string;
}) {
  authorize(args.ctx, 'template:create', { orgId: args.ctx.orgId, createdById: args.ctx.userId });

  // A place in the copy gate before anything of the source is read: one copy
  // at a time per organisation, a few across the process (copy-gate.ts).
  const place = await beginTemplateCopy({ orgId: args.ctx.orgId, key: `user:${args.ctx.userId}` });
  try {
    return await copyEnvelopeToTemplate(args);
  } finally {
    place.release();
  }
}

async function copyEnvelopeToTemplate(args: { ctx: AuthnContext; sourceEnvelopeId: string; title: string }) {
  await assertTemplateRoom(args.ctx.orgId);

  const source = await prisma.envelope.findFirst({
    where: { id: args.sourceEnvelopeId, orgId: args.ctx.orgId, deletedAt: null, type: 'DOCUMENT' },
    include: {
      items: { orderBy: { order: 'asc' } },
      recipients: { orderBy: { signingOrder: 'asc' } },
      fields: { select: COPIED_FIELD },
    },
  });
  if (!source) throw new Error('Source envelope not found');
  authorize(args.ctx, 'envelope:read', { orgId: source.orgId, createdById: source.createdById });

  if (source.items.length === 0) throw new Error('Cannot template an envelope with no documents');
  if (source.recipients.length === 0) throw new Error('Cannot template an envelope with no recipients');
  assertRecipientCount(source.recipients.length);
  // The template keeps the source's formulas as they are: one an earlier
  // version stored that the evaluator cannot read is refused (fields/rules.ts).
  assertFormulasReadable(source.fields);
  // And its defaults, which a template's every use would be refused at send for (fields/defaults.ts).
  assertFieldDefaultsAllowed(source.fields);

  const tpl = await prisma.$transaction(async (tx) => {
    // The template keeps its own copy of every stamp image: counted against
    // the organisation's budget, and given back with the rest if this rolls back.
    await chargeOrgStampBytes(args.ctx.orgId, stampImageBytes(source.fields), tx);

    const tplEnvelope = await tx.envelope.create({
      data: {
        orgId: args.ctx.orgId,
        createdById: args.ctx.userId,
        type: 'TEMPLATE',
        status: 'DRAFT',
        title: args.title,
        message: source.message ?? null,
        routingMode: source.routingMode,
        recipientPrivacy: source.recipientPrivacy,
        meta: { create: {} },
      },
    });

    // Copy items (reusing the same DocumentFile rows — content-addressed).
    const itemIdMap = new Map<string, string>();
    for (const item of source.items) {
      const created = await tx.envelopeItem.create({
        data: {
          envelopeId: tplEnvelope.id,
          documentFileId: item.documentFileId,
          order: item.order,
          title: item.title,
          pageCount: item.pageCount,
        },
      });
      itemIdMap.set(item.id, created.id);
    }

    // Copy recipients as ROLES. roleLabel = friendly name; email gets a placeholder.
    const recipientIdMap = new Map<string, string>();
    for (const r of source.recipients) {
      const roleLabel = r.roleLabel ?? r.name;
      const created = await tx.recipient.create({
        data: {
          envelopeId: tplEnvelope.id,
          email: `role-${r.signingOrder}@template.invalid`,
          name: roleLabel,
          roleLabel,
          recipientRole: r.recipientRole,
          signingOrder: r.signingOrder,
        },
      });
      recipientIdMap.set(r.id, created.id);
    }

    // Copy fields, mapping item + recipient ids.
    await copyFields(tx, tplEnvelope.id, source.fields, itemIdMap, recipientIdMap);

    return tplEnvelope;
  });

  log.info({ templateId: tpl.id, sourceId: source.id, userId: args.ctx.userId }, 'envelope saved as template');
  return tpl;
}

/**
 * The template as it was when an envelope was made from it (D-021), stored
 * on the envelope as `templateSnapshot`: which template, when, how many
 * documents, roles and fields it had, and a SHA-256 over all of them as
 * they were (each document's id, order, title, page count and file; each
 * role's id, label, order and role; each field's id, place, type, document,
 * role, required flag and default value), in the canonical JSON the audit
 * chain uses.
 *
 * The digest stands in for the copies of those lists that version 1 kept.
 * The new envelope holds its own copy of every document, role and field
 * anyway, so the lists only repeated them, and a template at the caps
 * (2,000 fields with 2,000-character defaults) made each instance carry
 * megabytes that every list of envelopes then read. This is under 400 bytes
 * whatever the template holds. Envelopes made before keep their version 1
 * snapshot; nothing reads either version.
 */
export function templateSnapshot(
  tpl: {
    id: string;
    items: Array<{ id: string; order: number; title: string | null; pageCount: number | null; documentFileId: string }>;
    recipients: Array<{ id: string; roleLabel: string | null; signingOrder: number; recipientRole: string }>;
    fields: Array<{
      id: string; envelopeItemId: string; recipientId: string; type: string; page: number;
      x: { toString(): string }; y: { toString(): string }; w: { toString(): string }; h: { toString(): string };
      required: boolean; defaultValue: string | null;
    }>;
  },
  capturedAt: Date,
) {
  const content = {
    items: tpl.items.map((i) => ({ id: i.id, order: i.order, title: i.title, pageCount: i.pageCount, documentFileId: i.documentFileId })),
    recipients: tpl.recipients.map((r) => ({ id: r.id, roleLabel: r.roleLabel, signingOrder: r.signingOrder, recipientRole: r.recipientRole })),
    fields: tpl.fields.map((f) => ({
      id: f.id, envelopeItemId: f.envelopeItemId, recipientId: f.recipientId,
      type: f.type, page: f.page,
      x: f.x.toString(), y: f.y.toString(), w: f.w.toString(), h: f.h.toString(),
      required: f.required, defaultValue: f.defaultValue,
    })),
  };
  return {
    version: 2,
    templateId: tpl.id,
    capturedAt: capturedAt.toISOString(),
    itemCount: content.items.length,
    recipientCount: content.recipients.length,
    fieldCount: content.fields.length,
    sha256: createHash('sha256').update(canonicalJson(content)).digest('hex'),
  };
}

/**
 * Instantiate a template into a new DOCUMENT envelope and send it.
 *
 * `roleMappings` is keyed by the TEMPLATE's recipient.id → { name, email } for
 * the live person fulfilling that role. Every role must be supplied.
 *
 * The new envelope is created in DRAFT state, populated, then sent (transition to
 * SENT/IN_PROGRESS) by the lifecycle module.
 */
export async function instantiateTemplate(args: {
  ctx: AuthnContext;
  templateId: string;
  roleMappings: Record<string, { name: string; email: string }>;
  /**
   * The caller is a public form's visitor acting through the template's
   * owner, not the owner: what its check of an older stored copy costs is
   * counted apart from the sends and seals of the organisation's own
   * (canonical-source.ts, `ensureCanonicalChecked`).
   */
  anonymous?: boolean;
  /** Longest wait for a place in the copy gate (copy-gate.ts); a bulk-send row waits longer than a person. */
  copyQueueMs?: number;
}): Promise<{ envelopeId: string }> {
  authorize(args.ctx, 'template:instantiate', { orgId: args.ctx.orgId });

  // Where the names and addresses are stored, so held here whoever the
  // caller is (each bounds them too), before anything is read or any place
  // in the copy gate or charge is taken: by length
  // first, so a value of any size costs nothing, then to one line. The
  // error does not repeat the value.
  for (const m of Object.values(args.roleMappings)) {
    if (!m) continue;
    const { name, email } = m;
    if (typeof name === 'string' && (name.length > RECIPIENT_NAME_MAX || !isSingleLineText(name))) {
      throw new Error(RECIPIENT_DETAILS_INVALID_MESSAGE);
    }
    if (typeof email === 'string' && (email.length > EMAIL_ADDRESS_MAX || !isSingleLineText(email))) {
      throw new Error(RECIPIENT_DETAILS_INVALID_MESSAGE);
    }
  }

  // A place in the copy gate before the template is read, whoever asks (the
  // dashboard, the API, a public form, a bulk-send row): one copy at a time
  // per organisation, a few across the process (copy-gate.ts). A public
  // form's visitors are one caller of its organisation's, the form.
  const place = await beginTemplateCopy({
    orgId: args.ctx.orgId,
    key: args.anonymous === true ? `form:${args.templateId}` : `user:${args.ctx.userId}`,
    queueMs: args.copyQueueMs,
  });
  let created: { id: string };
  let tpl: { id: string; title: string };
  try {
    ({ created, tpl } = await copyTemplateToEnvelope(args));
  } finally {
    place.release();
  }

  await recordEnvelopeEvent({
    envelopeId: created.id,
    type: 'envelope.created',
    actorUserId: args.ctx.userId,
    data: { fromTemplate: tpl.id, fromTemplateTitle: tpl.title },
  });
  log.info({ envelopeId: created.id, templateId: tpl.id, userId: args.ctx.userId }, 'template instantiated');
  return { envelopeId: created.id };
}

async function copyTemplateToEnvelope(args: {
  ctx: AuthnContext;
  templateId: string;
  roleMappings: Record<string, { name: string; email: string }>;
  anonymous?: boolean;
}) {
  const tpl = await prisma.envelope.findFirst({
    where: { id: args.templateId, orgId: args.ctx.orgId, deletedAt: null, type: 'TEMPLATE' },
    include: {
      items: { orderBy: { order: 'asc' } },
      recipients: { orderBy: { signingOrder: 'asc' } },
      fields: { select: COPIED_FIELD },
    },
  });
  if (!tpl) throw new Error('Template not found');
  // The new envelope reuses the template's stored documents, which may
  // predate the upload-time seal checks. Refuse before creating anything, so
  // a public-form visitor is told now rather than leaving a draft behind
  // (sendEnvelope checks again, from the stored costs).
  await assertEnvelopeItemsSealable(tpl.items, [], { anonymous: args.anonymous === true });
  assertFieldCaps(tpl.fields.map((f) => ({ document: f.envelopeItemId, page: f.page })));
  // A template from before the cap: refused here, not at send.
  assertRecipientCount(tpl.recipients.length);
  assertPatternFieldCap(tpl.fields.map((f) => ({ recipient: f.recipientId, pattern: fieldMetaPattern(f.meta) })));
  // A template stored before formulas were checked as text: refused here,
  // before a draft is left behind, as sendEnvelope would refuse it.
  assertFormulasReadable(tpl.fields);
  // Likewise a default or read-only flag the signing page cannot show (fields/defaults.ts).
  assertFieldDefaultsAllowed(tpl.fields);

  // Validate every role has a mapping.
  for (const r of tpl.recipients) {
    const m = args.roleMappings[r.id];
    if (!m || !m.name?.trim() || !m.email?.trim()) {
      throw new Error(`Missing recipient details for role "${r.roleLabel ?? r.name}"`);
    }
  }

  const created = await prisma.$transaction(async (tx) => {
    // The envelope keeps its own copy of every stamp image: counted against
    // the organisation's budget (the template's organisation, for a public
    // form), and given back with the rest if this rolls back.
    await chargeOrgStampBytes(args.ctx.orgId, stampImageBytes(tpl.fields), tx);

    // A record of the template at instantiation time (D-021).
    const snapshot = templateSnapshot(tpl, new Date());

    const env = await tx.envelope.create({
      data: {
        orgId: args.ctx.orgId,
        createdById: args.ctx.userId,
        type: 'DOCUMENT',
        status: 'DRAFT',
        title: tpl.title.replace(/ template$/i, ''),
        message: tpl.message ?? null,
        routingMode: tpl.routingMode,
        recipientPrivacy: tpl.recipientPrivacy,
        templateOriginId: tpl.id,
        templateSnapshot: snapshot as Prisma.InputJsonValue,
        meta: { create: {} },
      },
    });

    const itemIdMap = new Map<string, string>();
    for (const item of tpl.items) {
      const c = await tx.envelopeItem.create({
        data: {
          envelopeId: env.id,
          documentFileId: item.documentFileId,
          order: item.order,
          title: item.title,
          pageCount: item.pageCount,
        },
      });
      itemIdMap.set(item.id, c.id);
    }

    const recipientIdMap = new Map<string, string>();
    for (const r of tpl.recipients) {
      const m = args.roleMappings[r.id]!;
      const c = await tx.recipient.create({
        data: {
          envelopeId: env.id,
          email: m.email.toLowerCase().trim(),
          name: m.name.trim(),
          roleLabel: r.roleLabel ?? r.name,
          recipientRole: r.recipientRole,
          signingOrder: r.signingOrder,
        },
      });
      recipientIdMap.set(r.id, c.id);
    }

    await copyFields(tx, env.id, tpl.fields, itemIdMap, recipientIdMap);

    return env;
  });

  return { created, tpl };
}

/**
 * Write copies of `fields` onto `envelopeId`, their document and recipient
 * ids mapped, in one statement: the transaction holds its connection for one
 * round trip, not one per field (a template may hold 2,000). Fields whose
 * document or recipient was not copied are left out, as before.
 */
async function copyFields(
  tx: Prisma.TransactionClient,
  envelopeId: string,
  fields: ReadonlyArray<{
    envelopeItemId: string; recipientId: string; type: Prisma.FieldCreateManyInput['type']; page: number;
    x: Prisma.Decimal; y: Prisma.Decimal; w: Prisma.Decimal; h: Prisma.Decimal;
    required: boolean; defaultValue: string | null; meta: Prisma.JsonValue;
  }>,
  itemIdMap: ReadonlyMap<string, string>,
  recipientIdMap: ReadonlyMap<string, string>,
): Promise<void> {
  const data: Prisma.FieldCreateManyInput[] = [];
  for (const f of fields) {
    const envelopeItemId = itemIdMap.get(f.envelopeItemId);
    const recipientId = recipientIdMap.get(f.recipientId);
    if (!envelopeItemId || !recipientId) continue;
    data.push({
      envelopeId,
      envelopeItemId,
      recipientId,
      type: f.type,
      page: f.page,
      x: f.x,
      y: f.y,
      w: f.w,
      h: f.h,
      required: f.required,
      defaultValue: f.defaultValue,
      // A field without meta is stored with a JSON null, as addField stores it.
      meta: f.meta === null ? Prisma.JsonNull : (f.meta as Prisma.InputJsonValue),
    });
  }
  if (data.length > 0) await tx.field.createMany({ data });
}

export async function listTemplates(ctx: AuthnContext) {
  authorize(ctx, 'template:read', { orgId: ctx.orgId });
  return prisma.envelope.findMany({
    where: { orgId: ctx.orgId, type: 'TEMPLATE', deletedAt: null },
    orderBy: { createdAt: 'desc' },
    include: {
      items: { include: { documentFile: true }, orderBy: { order: 'asc' } },
      recipients: { orderBy: { signingOrder: 'asc' } },
      _count: { select: { fields: true, instantiations: true } },
    },
  });
}

export async function getTemplate(ctx: AuthnContext, templateId: string) {
  authorize(ctx, 'template:read', { orgId: ctx.orgId });
  return prisma.envelope.findFirst({
    where: { id: templateId, orgId: ctx.orgId, type: 'TEMPLATE', deletedAt: null },
    include: {
      items: { include: { documentFile: true }, orderBy: { order: 'asc' } },
      recipients: { orderBy: { signingOrder: 'asc' } },
      fields: true,
    },
  });
}
