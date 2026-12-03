import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { lockEnvelopeChain } from '../audit/envelope';
import {
  MAX_ENVELOPE_FORMULA_CHARS,
  conditionMet,
  fieldCondition,
  legacySignerIds,
  fieldFormula,
  formulaRefs,
  resolveFieldStates,
  sourceCounts,
  type FieldStates,
  type OutsideSources,
  type RuleField,
  type RuleRecipient,
} from '../fields/visibility';

/**
 * Where the rows are read from: the global client, or a transaction's, so a
 * caller holding the chain lock reads them as that transaction sees them.
 */
export type FieldSourceDb = Pick<Prisma.TransactionClient, 'field' | 'auditEvent' | 'recipient' | 'envelope' | '$queryRaw'>;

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
 * Whether the envelope's formulas are read (`envelopeFormulasRead` in
 * fields/visibility.ts, which the seal asks of the rows it holds): whether
 * its FORMULA fields hold no more than MAX_ENVELOPE_FORMULA_CHARS of formula
 * text in all. Postgres counts it, so the formulas are not read here to find
 * out whether to read them.
 */
export async function storedFormulasRead(envelopeId: string, db: FieldSourceDb = prisma): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ read: boolean }>>`
    SELECT COALESCE(SUM(char_length("meta" ->> 'formula')), 0) <= ${MAX_ENVELOPE_FORMULA_CHARS} AS "read"
    FROM "field"
    WHERE "envelopeId" = ${envelopeId} AND "type" = 'FORMULA' AND jsonb_typeof("meta" -> 'formula') = 'string'`;
  return rows[0]?.read !== false;
}

/** The field as the rules read it when its envelope's formulas are not: with no formula. */
function withoutFormula<T extends { meta?: unknown }>(field: T): T {
  const meta = field.meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !('formula' in meta)) return field;
  const { formula: _formula, ...rest } = meta as Record<string, unknown>;
  return { ...field, meta: rest };
}

/**
 * The most ids `loadReferencedFields` asks for by name before it reads the
 * envelope's rules whole instead. Stored formulas can name any number of
 * ids, most of them fields the envelope does not hold; past this many the
 * ids are matched against the envelope's own fields rather than sent.
 */
export const DIRECT_READ_MAX_IDS = 100;

// The default too: a field of a recipient who signed under the earlier rule
// reads its source as that signing page held it (fields/visibility.ts).
const FIELD_RULE_SELECT = { id: true, type: true, recipientId: true, value: true, defaultValue: true, meta: true } as const;

/**
 * The envelope's fields with these ids and, from them, the fields their
 * conditions and formulas name in turn, as stored; never `exclude` (nor a
 * field reached only through one).
 *
 * At most three queries, however long the chain or many the ids: the fields
 * named (one query, when there are at most DIRECT_READ_MAX_IDS of them); if
 * their rules name further fields, or there are more ids than that, the
 * envelope's rules alone (each field's id, type, condition and formula, no
 * values), which the chain is followed through here; then the values of the
 * fields it reaches. The sender builds the chain, and it could otherwise
 * cost a query per link on every signing page load. The fields loaded are
 * the ones a query per link would load, so every rule reads the same.
 *
 * When the envelope's formulas are not read (`formulasRead`; when not
 * given, worked out only once a field with a formula is loaded: from the
 * envelope's rules if those were read, else by `storedFormulasRead`, one
 * query more), the fields come back with no formula, and the chain is
 * followed through conditions alone.
 */
export async function loadReferencedFields(
  envelopeId: string,
  ids: readonly string[],
  exclude: ReadonlySet<string> = new Set(),
  formulasRead?: boolean,
  db: FieldSourceDb = prisma,
): Promise<Map<string, RuleField>> {
  const loaded = new Map<string, RuleField>();
  const asked = new Set<string>();
  let pending = [...new Set(ids)].filter((id) => !exclude.has(id));
  if (pending.length === 0) return loaded;
  let read = formulasRead;
  const asRead = <T extends { meta?: unknown }>(field: T): T => (read === false ? withoutFormula(field) : field);

  if (pending.length <= DIRECT_READ_MAX_IDS) {
    for (const id of pending) asked.add(id);
    let rows = await db.field.findMany({ where: { envelopeId, id: { in: pending } }, select: FIELD_RULE_SELECT });
    if (read === undefined && rows.some((row) => fieldFormula(row))) read = await storedFormulasRead(envelopeId, db);
    rows = rows.map(asRead);
    for (const row of rows) loaded.set(row.id, row);
    pending = [...referencedFieldIds(rows)].filter((id) => !exclude.has(id) && !asked.has(id));
    if (pending.length === 0) return loaded;
  }

  const { rules, formulasRead: rulesRead } = await loadFieldRules(envelopeId, db);
  read ??= rulesRead;
  const reached: string[] = [];
  for (const id of pending) asked.add(id);
  while (pending.length > 0) {
    const id = pending.pop()!;
    const field = rules.get(id);
    // Not a field of this envelope: it reads as empty, and names nothing.
    if (!field) continue;
    reached.push(id);
    for (const ref of referencedFieldIds([asRead(field)])) {
      if (exclude.has(ref) || asked.has(ref)) continue;
      asked.add(ref);
      pending.push(ref);
    }
  }
  if (reached.length === 0) return loaded;
  // Only fields this envelope holds, so no more ids than its field cap.
  const rows = await db.field.findMany({ where: { envelopeId, id: { in: reached } }, select: FIELD_RULE_SELECT });
  for (const row of rows) loaded.set(row.id, asRead(row));
  return loaded;
}

/**
 * Every field of the envelope with only what `referencedFieldIds` reads of
 * it: its type, and its meta's `condition` and (for a FORMULA) `formula`.
 * Not the rest of its meta (a stamp's image), nor its value or default.
 * With them, whether the envelope's formulas are read (`storedFormulasRead`,
 * worked out in the same query): when they are not, no formula text is
 * fetched at all.
 */
async function loadFieldRules(
  envelopeId: string,
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = prisma,
): Promise<{ rules: Map<string, { type: string; meta: unknown }>; formulasRead: boolean }> {
  const rows = await db.$queryRaw<Array<{ id: string; type: string; condition: unknown; formula: unknown; formulasRead: boolean }>>`
    WITH "total" AS (
      SELECT COALESCE(SUM(char_length("meta" ->> 'formula')), 0) AS "chars"
      FROM "field"
      WHERE "envelopeId" = ${envelopeId} AND "type" = 'FORMULA' AND jsonb_typeof("meta" -> 'formula') = 'string'
    )
    SELECT f."id", f."type"::text AS "type", f."meta" -> 'condition' AS "condition",
           CASE WHEN f."type" = 'FORMULA' AND t."chars" <= ${MAX_ENVELOPE_FORMULA_CHARS} THEN f."meta" -> 'formula' END AS "formula",
           t."chars" <= ${MAX_ENVELOPE_FORMULA_CHARS} AS "formulasRead"
    FROM "field" f CROSS JOIN "total" t WHERE f."envelopeId" = ${envelopeId}`;
  return {
    rules: new Map(rows.map((r) => [r.id, { type: r.type, meta: { condition: r.condition, formula: r.formula } }])),
    formulasRead: rows[0]?.formulasRead !== false,
  };
}

/**
 * These recipients, with those who signed before the current field rules
 * marked `legacy` (fields/visibility.ts): their `recipient.signed` event
 * lacks the marker. Reads those events only when someone has signed.
 */
export async function withLegacySigners(
  envelopeId: string,
  recipients: ReadonlyArray<RuleRecipient & { signingStatus?: string }>,
  db: FieldSourceDb = prisma,
): Promise<RuleRecipient[]> {
  if (!recipients.some((r) => r.signingStatus === 'SIGNED')) return [...recipients];
  const events = await db.auditEvent.findMany({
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
 * own rules name in turn: never the envelope's other values (a long chain
 * is followed through the envelope's rules alone, `loadReferencedFields`,
 * so it costs the same few queries as a short one). Of what it
 * reads it hands on only whether each condition is met, and the values the
 * recipient's formulas take from those fields (a formula's result shows
 * them anyway), not the values a condition compared.
 *
 * Whether the envelope's formulas are read at all (`storedFormulasRead`) is
 * asked before any formula is read: first, if the recipient's fields hold
 * one; when they are not, `formulasUnread` says so, and the rules of the
 * recipient's own fields read none either (`resolveFieldStates`). The
 * formula text read here, and by the caller's `resolveFieldStates`, is then
 * at most MAX_ENVELOPE_FORMULA_CHARS, each part of it read a fixed number of
 * times, however much a sender stored.
 */
export async function loadOutsideSources(args: {
  envelopeId: string;
  recipient: RuleRecipient;
  ownFields: readonly RuleField[];
  recipients: ReadonlyArray<RuleRecipient & { signingStatus?: string }>;
  routingMode: string;
  db?: FieldSourceDb;
  /** `storedFormulasRead`'s answer, when the caller asked it already. */
  formulasRead?: boolean;
}): Promise<OutsideSources> {
  const db = args.db ?? prisma;
  // Asked before any of the recipient's own formulas is read; with none,
  // `loadReferencedFields` asks if it loads one.
  const formulasRead = args.formulasRead
    ?? (args.ownFields.some((f) => fieldFormula(f)) ? await storedFormulasRead(args.envelopeId, db) : undefined);
  const unread: OutsideSources = formulasRead === false ? { formulasUnread: true } : {};
  const ownFields = formulasRead === false ? args.ownFields.map(withoutFormula) : args.ownFields;
  const ownIds = new Set(ownFields.map((f) => f.id));
  const named = [...referencedFieldIds(ownFields)].filter((id) => !ownIds.has(id));
  if (named.length === 0) return unread;
  const loaded = await loadReferencedFields(args.envelopeId, named, ownIds, formulasRead, db);

  // Their fields as the seal will read them: a recipient who signed before
  // the current rules keeps the rule they signed under.
  const recipients = await withLegacySigners(args.envelopeId, args.recipients, db);
  const states = resolveFieldStates({ fields: [...loaded.values()], recipients, routingMode: args.routingMode, outside: unread });
  const recipientById = new Map(args.recipients.map((r) => [r.id, r]));
  const read = (id: string): { type: string | undefined; value: string } => {
    const src = loaded.get(id);
    if (!src) return { type: undefined, value: '' };
    const counts = sourceCounts(recipientById.get(src.recipientId), args.recipient, args.routingMode);
    return { type: src.type, value: counts ? states.valueOf(id) : '' };
  };
  const met: Record<string, boolean> = {};
  const values: Record<string, string> = {};
  for (const f of ownFields) {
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
  return { met, values, ...unread };
}

/**
 * One recipient's field states (fields/visibility.ts), as the submission
 * works them out, but with what other recipients' rows give read again
 * through `db` now: the envelope's routing mode, every recipient's role,
 * turn, name and email, and the fields of others that their rules name.
 * Their own fields are taken as given (`ownFields`, with the values the
 * submission settled: nobody else writes them). Null when their rules name
 * no field of anyone else, so nothing outside their own row decides them.
 *
 * It takes the envelope's chain lock in `tx` first (a replacement or removal
 * of a recipient holds it while it reads who has signed: signing-binding.ts
 * `assertNotASettledRuleInputInTx`). The signing runs it in its own
 * transaction and refuses when it differs from what the submission was
 * checked against: a change of recipients that committed after the page's
 * values were read would otherwise have the signing record, as what it
 * showed, a set of fields the rows no longer give (audit/binding.ts `shown`).
 */
export async function fieldStatesFromStoredSources(
  tx: Prisma.TransactionClient,
  args: { envelopeId: string; recipientId: string; ownFields: readonly RuleField[] },
): Promise<FieldStates | null> {
  // Whether the envelope's formulas are read, asked before any of their own
  // is (and so before the lock is taken), as `loadOutsideSources` asks it.
  const formulasRead = args.ownFields.some((f) => fieldFormula(f)) ? await storedFormulasRead(args.envelopeId, tx) : undefined;
  const ownFields = formulasRead === false ? args.ownFields.map(withoutFormula) : args.ownFields;
  const ownIds = new Set(ownFields.map((f) => f.id));
  if (![...referencedFieldIds(ownFields)].some((id) => !ownIds.has(id))) return null;
  await lockEnvelopeChain(tx, args.envelopeId);
  const db: FieldSourceDb = tx;
  const envelope = await db.envelope.findUnique({ where: { id: args.envelopeId }, select: { routingMode: true } });
  if (!envelope) throw new Error('Envelope not found');
  const recipients = await db.recipient.findMany({
    where: { envelopeId: args.envelopeId },
    select: { id: true, name: true, email: true, recipientRole: true, signingOrder: true, signingStatus: true },
  });
  const self = recipients.find((r) => r.id === args.recipientId);
  if (!self) throw new Error('Recipient not found');
  const routingMode = envelope.routingMode ?? 'SEQUENTIAL';
  const recipient: RuleRecipient = {
    id: self.id, name: self.name, email: self.email, recipientRole: self.recipientRole, signingOrder: self.signingOrder,
  };
  const outside = await loadOutsideSources({
    envelopeId: args.envelopeId, recipient, ownFields: args.ownFields, recipients, routingMode, db, formulasRead,
  });
  return resolveFieldStates({ fields: args.ownFields, recipients: [recipient], routingMode, outside });
}
