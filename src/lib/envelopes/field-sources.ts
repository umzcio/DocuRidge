import { prisma } from '../prisma';
import {
  conditionMet,
  fieldCondition,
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
      select: { id: true, type: true, recipientId: true, value: true, meta: true },
    });
    for (const row of rows) loaded.set(row.id, row);
    pending = [...referencedFieldIds(rows)].filter((id) => !exclude.has(id) && !asked.has(id));
  }
  return loaded;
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
  recipients: readonly RuleRecipient[];
  routingMode: string;
}): Promise<OutsideSources> {
  const ownIds = new Set(args.ownFields.map((f) => f.id));
  const named = [...referencedFieldIds(args.ownFields)].filter((id) => !ownIds.has(id));
  if (named.length === 0) return {};
  const loaded = await loadReferencedFields(args.envelopeId, named, ownIds);

  const states = resolveFieldStates({ fields: [...loaded.values()], recipients: args.recipients, routingMode: args.routingMode });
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
