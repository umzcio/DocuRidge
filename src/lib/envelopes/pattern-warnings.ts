/**
 * What a sender is shown about fields whose stored validation pattern is
 * timed as slow (src/lib/fields/pattern-server.ts). Such a pattern is never
 * refused once stored (a template's public form or bulk send would stop
 * working); signing runs it on each value under a short limit, and a signer
 * whose value it takes too long on is refused. The sender has to know which
 * field that is.
 *
 * The warnings are worked out from the envelope's own fields wherever they
 * are shown, not carried from the request that sent it: the envelope page
 * shows them after the builder, a clone or a template has sent or made the
 * envelope, on every later visit too, and to whoever in the organisation
 * opens it; and nothing about a pattern travels in a URL or a cookie.
 */

import { prisma } from '../prisma';
import { fieldMetaPattern } from './field-caps';
import { slowStoredPatternWarnings } from '../fields/pattern-server';
import type { SlowPatternContext } from '../fields/pattern';

/** How a warning names a field: its type, page and document. */
export function fieldPlace(type: string, page: number, documentTitle: string | undefined): string {
  return `the ${type} field on page ${page} of "${documentTitle ?? 'the document'}"`;
}

// A pattern is only ever checked on typed values. These types hold images
// in `meta` or `value`, which is most of what an envelope stores.
const NEVER_PATTERNED = ['SIGNATURE', 'INITIALS', 'STAMP', 'DRAWING'] as const;
/** How long a page waits for a place in the senders' timing lane, and for the timing. */
const PAGE_QUEUE_MS = 250;
const PAGE_WALL_MS = 1500;

/**
 * The warnings for one envelope or template of `orgId`, one sentence for each
 * field whose pattern is timed as slow; none when it has no such field, or
 * when its patterns cannot be timed just now. Patterns are timed once and
 * the answer kept, so this is two small reads on all but the first call for
 * a pattern since the process started. Never throws: a page is not failed
 * for a warning.
 */
export async function storedPatternWarnings(args: {
  envelopeId: string;
  orgId: string;
  context: SlowPatternContext;
}): Promise<string[]> {
  try {
    const fields = await prisma.field.findMany({
      where: { envelopeId: args.envelopeId, envelope: { orgId: args.orgId }, type: { notIn: [...NEVER_PATTERNED] } },
      select: { type: true, page: true, envelopeItemId: true, meta: true },
      orderBy: [{ envelopeItemId: 'asc' }, { page: 'asc' }],
    });
    const patterned = fields.flatMap((f) => {
      const pattern = fieldMetaPattern(f.meta);
      return pattern === undefined ? [] : [{ ...f, pattern }];
    });
    if (patterned.length === 0) return [];
    const items = await prisma.envelopeItem.findMany({
      where: { envelopeId: args.envelopeId },
      select: { id: true, title: true },
    });
    const titles = new Map(items.map((item) => [item.id, item.title]));
    return await slowStoredPatternWarnings(
      patterned.map((f) => ({ where: fieldPlace(f.type, f.page, titles.get(f.envelopeItemId)), pattern: f.pattern })),
      { sender: args.orgId, context: args.context, queueMs: PAGE_QUEUE_MS, wallMs: PAGE_WALL_MS },
    );
  } catch {
    return [];
  }
}
