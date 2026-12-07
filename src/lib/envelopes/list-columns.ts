import type { Prisma } from '@prisma/client';

/**
 * The columns the dashboard's envelope lists read, and only those.
 *
 * An envelope row also holds columns no list shows, among them an
 * instantiated template's `templateSnapshot` (megabytes on an envelope made
 * before it was bounded). A list that loaded whole rows would cost whatever
 * the largest of those holds, times the rows it reads, so every list names
 * its columns: what a row costs is then its title and its recipients'
 * names, whatever else the row holds. The pipeline (pipeline/query.ts) and
 * the REST API (api/serializers.ts) name theirs beside their own code.
 */

/** A row of the shared list (components/dashboard/envelope-list.tsx). */
export const ENVELOPE_LIST_SELECT = {
  id: true,
  title: true,
  status: true,
  updatedAt: true,
  sentAt: true,
  completedAt: true,
  recipients: { orderBy: { signingOrder: 'asc' }, select: { name: true, signingStatus: true } },
} satisfies Prisma.EnvelopeSelect;

/** A row of the dashboard home's "awaiting you" and "recent documents" cards (dashboard/page.tsx). */
export const ENVELOPE_CARD_SELECT = {
  id: true,
  title: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  sentAt: true,
  recipients: { orderBy: { signingOrder: 'asc' }, select: { id: true, name: true } },
} satisfies Prisma.EnvelopeSelect;
