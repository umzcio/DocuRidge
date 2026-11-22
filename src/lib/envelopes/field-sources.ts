import { prisma } from '../prisma';
import {
  conditionMet,
  fieldCondition,
  legacySignerIds,
  fieldFormula,
  formulaRefs,
  resolveFieldStates,
  sourceCounts,
  type OutsideSources,
  type RuleField,
  type RuleRecipient,
} from '../fields/visibility';

/** The ids of other fields these fields' conditions and formulas name (fields/visibility.ts reads no others). */
export function referencedFieldIds(fields: ReadonlyArray<{ type: string; meta?: unknown }>): Set<string> {
  const ids = new Set<string>();
  for (const f of fields) {
    const cond = fieldCondition(f.meta);
    if (cond) ids.add(cond.whenFieldId);
    const formula = fieldFormula(f);
    if (formula) for (const ref of formulaRefs(formula)) ids.add(ref);
  }
  return ids;
}

/**
 * The envelope's fields with these ids and, from them, the fields their
 * conditions and formulas name in turn, as stored; never `exclude`. One
 * query per step of the chain, each for fields not read before.
 */
export async function loadReferencedFields(
  envelopeId: string,
  ids: readonly string[],
  exclude: ReadonlySet<string> = new Set(),
): Promise<Map<string, RuleField>> {
  const loaded = new Map<string, RuleField>();
  const asked = new Set<string>();
  let pending = ids.filter((id) => !exclude.has(id));
  while (pending.length > 0) {
    for (const id of pending) asked.add(id);
    const rows = await prisma.field.findMany({
      where: { envelopeId, id: { in: pending } },
      // The default too: a field of a recipient who signed under the earlier
      // rule reads its source as that signing page held it (fields/visibility.ts).
      select: { id: true, type: true, recipientId: true, value: true, defaultValue: true, meta: true },
    });
    for (const row of rows) loaded.set(row.id, row);
    pending = [...referencedFieldIds(rows)].filter((id) => !exclude.has(id) && !asked.has(id));
  }
  return loaded;
}

/**
 * These recipients, with those who signed before the current field rules
 * marked `legacy` (fields/visibility.ts): their `recipient.signed` event
 * lacks the marker. Reads those events only when someone has signed.
 */
export async function withLegacySigners(
  envelopeId: string,
  recipients: ReadonlyArray<RuleRecipient & { signingStatus?: string }>,
): Promise<RuleRecipient[]> {
  if (!recipients.some((r) => r.signingStatus === 'SIGNED')) return [...recipients];
  const events = await prisma.auditEvent.findMany({
    where: { envelopeId, type: 'recipient.signed' },
    select: { type: true, actorRecipientId: true, data: true },
  });
  const legacy = legacySignerIds(recipients, events);
  return recipients.map((r) => (legacy.has(r.id) ? { ...r, legacy: true } : r));
}

/**
 * What one recipient's conditions and formulas read from other recipients'
 * fields (`OutsideSources`), worked out from the rows as stored by the same
 * rules the signing page and the submission apply to the recipient's own
 * fields. The signing page is handed this, and the submission works it out
 * again, so the two agree on what is shown and enforced.
 *
 * Reads only the fields those rules name and, from them, the fields their
 * own rules name in turn: never the envelope's other values. Of what it
 * reads it hands on only whether each condition is met, and the values the
 * recipient's formulas take from those fields (a formula's result shows
 * them anyway), not the values a condition compared.
 */
export async function loadOutsideSources(args: {
  envelopeId: string;
  recipient: RuleRecipient;
  ownFields: readonly RuleField[];
  recipients: ReadonlyArray<RuleRecipient & { signingStatus?: string }>;
  routingMode: string;
}): Promise<OutsideSources> {
  const ownIds = new Set(args.ownFields.map((f) => f.id));
  const named = [...referencedFieldIds(args.ownFields)].filter((id) => !ownIds.has(id));
  if (named.length === 0) return {};
  const loaded = await loadReferencedFields(args.envelopeId, named, ownIds);

  // Their fields as the seal will read them: a recipient who signed before
  // the current rules keeps the rule they signed under.
  const recipients = await withLegacySigners(args.envelopeId, args.recipients);
  const states = resolveFieldStates({ fields: [...loaded.values()], recipients, routingMode: args.routingMode });
  const recipientById = new Map(args.recipients.map((r) => [r.id, r]));
  const read = (id: string): { type: string | undefined; value: string } => {
    const src = loaded.get(id);
    if (!src) return { type: undefined, value: '' };
    const counts = sourceCounts(recipientById.get(src.recipientId), args.recipient, args.routingMode);
    return { type: src.type, value: counts ? states.valueOf(id) : '' };
  };
  const met: Record<string, boolean> = {};
  const values: Record<string, string> = {};
  for (const f of args.ownFields) {
    const cond = fieldCondition(f.meta);
    if (cond && !ownIds.has(cond.whenFieldId)) {
      const src = read(cond.whenFieldId);
      met[f.id] = conditionMet(src.type, src.value, cond.equals);
    }
    const formula = fieldFormula(f);
    if (formula) {
      for (const ref of formulaRefs(formula)) if (!ownIds.has(ref) && ref !== '__proto__') values[ref] = read(ref).value;
    }
  }
  return { met, values };
}
