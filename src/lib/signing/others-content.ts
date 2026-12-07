import type { FieldType, RecipientRole } from '@prisma/client';
import { prisma } from '../prisma';
import { ACTIONABLE_ROLES } from '../audit/binding';
import { fieldCondition } from '../fields/visibility';
import { fieldDefault } from '../fields/defaults';
import { SENDER_ANNOTATION_TYPES, isSenderContent } from '../fields/sender-content';
import { imageDataUrl } from './stored-image';
import { noteLinesAsSealed } from './note-lines';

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
  /** STAMP: the image, read by the one reader of stored images. */
  stampSrc?: string;
  conditional: boolean;
}

/**
 * Every field of sender content (`isSenderContent`) that belongs to another
 * recipient of `envelopeId` who signs and was not skipped: what the seal may
 * draw on the pages `recipientId` signs, beyond their own fields. Nothing
 * of what those recipients entered is read: annotations hold only the
 * sender's meta, and a read-only field only its default.
 */
export async function othersSenderContent(envelopeId: string, recipientId: string): Promise<OtherSenderContent[]> {
  const rows = await prisma.field.findMany({
    where: {
      envelopeId,
      recipientId: { not: recipientId },
      recipient: { recipientRole: { in: ACTIONABLE_ROLES as RecipientRole[] }, signingStatus: { not: 'SKIPPED' } },
      OR: [{ type: { in: [...SENDER_ANNOTATION_TYPES] as FieldType[] } }, { defaultValue: { not: null } }],
    },
    select: {
      id: true, type: true, envelopeItemId: true, page: true, x: true, y: true, w: true, h: true,
      meta: true, defaultValue: true, recipient: { select: { meta: true } },
    },
    orderBy: [{ page: 'asc' }, { id: 'asc' }],
  });
  const out: OtherSenderContent[] = [];
  for (const f of rows) {
    if (!isSenderContent(f)) continue;
    const meta = (f.meta && typeof f.meta === 'object' ? f.meta : {}) as { noteText?: unknown; stampImageBase64?: unknown };
    const content: OtherSenderContent = {
      id: f.id, type: f.type, itemId: f.envelopeItemId, page: f.page,
      x: Number(f.x), y: Number(f.y), w: Number(f.w), h: Number(f.h),
      conditional: fieldCondition(f.meta) !== undefined || fieldCondition(f.recipient.meta) !== undefined,
    };
    if (f.type === 'NOTE') content.lines = await noteLinesAsSealed(meta.noteText);
    else if (f.type === 'STAMP') {
      const src = imageDataUrl(typeof meta.stampImageBase64 === 'string' ? meta.stampImageBase64 : null);
      if (src) content.stampSrc = src;
    } else if (f.type !== 'LINE') {
      content.lines = (fieldDefault(f.type, f.defaultValue) ?? '').split(/\r\n|\r|\n/);
    }
    out.push(content);
  }
  return out;
}
