import type { FieldType, RecipientRole } from '@prisma/client';
import { prisma } from '../prisma';
import { ACTIONABLE_ROLES } from '../audit/binding';
import { fieldCondition } from '../fields/visibility';
import { fieldDefault } from '../fields/defaults';
import { SENDER_ANNOTATION_TYPES, isSenderContent } from '../fields/sender-content';
import { noteLinesAsSealed } from './note-lines';
import type { SigningFieldMeta } from './field-meta';

/**
 * The sender's content placed for another recipient who signs, as a signing
 * page shows it (fields/sender-content.ts): where it sits and what it holds.
 * `conditional`: it is drawn only if that recipient's entries, or routing,
 * bring it about (a condition on the field, or on whether its recipient
 * signs at all), so the page says it may not appear.
 */
export interface OtherSenderContent {
  id: string;
  type: string;
  itemId: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** NOTE: its lines as the seal draws them. A read-only field: its default's lines. */
  lines?: string[];
  /** STAMP: the URL of its image (`/sign/<token>/stamp`), never the image itself. */
  stampSrc?: string;
  conditional: boolean;
}

/** The other recipients whose sender content a signing page shows: those who sign and were not skipped. */
function othersWhere(envelopeId: string, recipientId: string) {
  return {
    envelopeId,
    recipientId: { not: recipientId },
    recipient: { recipientRole: { in: ACTIONABLE_ROLES as RecipientRole[] }, signingStatus: { not: 'SKIPPED' as const } },
  };
}

/**
 * Every field of sender content (`isSenderContent`) that belongs to another
 * recipient of `envelopeId` who signs and was not skipped: what the seal may
 * draw on the pages `recipientId` signs, beyond their own fields. Nothing
 * of what those recipients entered is read: annotations hold only the
 * sender's meta, and a read-only field only its default.
 *
 * The fields' meta is read by `readMeta` without stamp images (field-meta.ts:
 * the page reads it after its limit, holding a read slot when it is large),
 * and a STAMP is shown by `stampUrl`, from its image's digest: no image
 * bytes reach this process or the page.
 */
export async function othersSenderContent(
  envelopeId: string,
  recipientId: string,
  opts: {
    readMeta: (ids: string[]) => Promise<Map<string, SigningFieldMeta>>;
    stampUrl: (fieldId: string, digest: string) => string;
  },
): Promise<OtherSenderContent[]> {
  const found = await prisma.field.findMany({
    where: {
      ...othersWhere(envelopeId, recipientId),
      OR: [{ type: { in: [...SENDER_ANNOTATION_TYPES] as FieldType[] } }, { defaultValue: { not: null } }],
    },
    select: {
      id: true, type: true, envelopeItemId: true, page: true, x: true, y: true, w: true, h: true,
      defaultValue: true, recipient: { select: { meta: true } },
    },
    orderBy: [{ page: 'asc' }, { id: 'asc' }],
  });
  const metas = await opts.readMeta(found.map((f) => f.id));
  const rows = found.map((f) => ({ ...f, meta: metas.get(f.id)?.meta ?? null, stampDigest: metas.get(f.id)?.stampDigest ?? null }));
  const out: OtherSenderContent[] = [];
  for (const f of rows) {
    if (!isSenderContent(f)) continue;
    const meta = (f.meta && typeof f.meta === 'object' ? f.meta : {}) as { noteText?: unknown };
    const content: OtherSenderContent = {
      id: f.id, type: f.type, itemId: f.envelopeItemId, page: f.page,
      x: Number(f.x), y: Number(f.y), w: Number(f.w), h: Number(f.h),
      conditional: fieldCondition(f.meta) !== undefined || fieldCondition(f.recipient.meta) !== undefined,
    };
    if (f.type === 'NOTE') content.lines = await noteLinesAsSealed(meta.noteText);
    else if (f.type === 'STAMP') {
      if (f.stampDigest) content.stampSrc = opts.stampUrl(f.id, f.stampDigest);
    } else if (f.type !== 'LINE') {
      content.lines = (fieldDefault(f.type, f.defaultValue) ?? '').split(/\r\n|\r|\n/);
    }
    out.push(content);
  }
  return out;
}

/**
 * Whether `fieldId` is a STAMP that `othersSenderContent` shows
 * `recipientId`: another signing recipient's, not skipped. For the stamp
 * route, which serves a signer only the images their page shows.
 */
export async function isOthersStampShown(envelopeId: string, recipientId: string, fieldId: string): Promise<boolean> {
  const found = await prisma.field.findFirst({
    where: { ...othersWhere(envelopeId, recipientId), id: fieldId, type: 'STAMP' },
    select: { id: true },
  });
  return found !== null;
}
