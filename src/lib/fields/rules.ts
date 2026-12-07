/**
 * The conditions and formulas an envelope may be saved or sent with: only
 * ones the server can enforce from values it settles itself (visibility.ts).
 * Checked by the builder's save action, before anything is written, and
 * again by `sendEnvelope`, which every envelope goes through however it was
 * made (builder, clone, template, public form, bulk send, API).
 *
 * Refused:
 *  - a formula the evaluator cannot read (formula/eval.ts
 *    `formulaSyntaxError`: longer than MAX_FORMULA_LENGTH, an unclosed or
 *    empty `{}`, a character it does not know), which would never work out
 *    to a value, and formulas holding more than MAX_ENVELOPE_FORMULA_CHARS
 *    of text in all (`formulasProblem`; template instantiation and clones
 *    check these alone, before they copy anything);
 *  - a condition or formula reference naming a field of a type that holds
 *    no value to compare (VALUELESS_FIELD_TYPES);
 *  - a field's condition or formula naming another recipient's field that is
 *    not settled when this field's recipient signs (`sourceCounts`): it would
 *    always read as empty;
 *  - conditions and formulas that refer to one another in a loop;
 *  - a condition on a CHECKBOX other than "Checked" (`'true'`) or
 *    "Unchecked" (`'false'`, or the empty string older builders stored),
 *    which no box could meet;
 *  - a routing condition naming a field of the same recipient or of one who
 *    does not sign before them;
 *  - a chain of references longer than MAX_RULE_CHAIN_LINKS (a field whose
 *    condition or formula reads a field that reads another, and so on).
 *    Only fields' references are counted: a routing condition is no link of
 *    a chain, so routing may read the last field of the longest chain
 *    allowed (resolving it reads that field's chain, which the limit already
 *    bounds).
 *
 * A reference to a field the envelope does not hold is left alone, as it
 * always was (a template's fields keep their source envelope's references):
 * it reads as empty.
 *
 * Envelopes already sent are never checked again. A rule refused here that
 * one of them holds is resolved as visibility.ts says, so it is enforced
 * the same way at every step and never waits on a value that cannot come.
 * One with a longer chain than MAX_RULE_CHAIN_LINKS (sent before the limit)
 * is resolved in full, with nothing cut off: the server reads any chain in
 * the same few queries (envelopes/field-sources.ts), so the limit keeps new
 * envelopes to what a person builds by hand and is not what bounds that work.
 */
import { MAX_FORMULA_LENGTH, formulaSyntaxError } from '../formula/eval';
import { fieldDefaultsProblem, storedFieldDefaults } from './defaults';
import {
  CHECKBOX_CONDITION_VALUES,
  MAX_ENVELOPE_FORMULA_CHARS,
  VALUELESS_FIELD_TYPES,
  envelopeFormulasRead,
  fieldCondition,
  fieldFormula,
  formulaRefs,
  isSigningRole,
  referenceOrder,
  sourceCounts,
  type FieldCondition,
  type RuleRecipient,
} from './visibility';

export interface RuleCheckField {
  id: string;
  type: string;
  recipientId: string;
  condition?: FieldCondition;
  /** A FORMULA field's formula, as written (`formulasProblem`). */
  formula?: string;
  /** A FORMULA field's references, as field ids of this same set (unknown ones are ignored). */
  formulaRefs?: readonly string[];
}

export interface RuleCheckRecipient extends RuleRecipient {
  /** Its routing condition, if any. */
  condition?: FieldCondition;
}

/** An envelope's conditions or formulas cannot be enforced as written. */
export class FieldRuleError extends Error {
  readonly code = 'field_rule';
  constructor(message: string) {
    super(message);
    this.name = 'FieldRuleError';
  }
}

const label = (type: string) => type.toLowerCase().replace(/_/g, ' ');

/**
 * The longest chain of references an envelope may be saved or sent with,
 * in references followed: a field whose condition or formula reads another
 * field is one, and that field reading a third makes two. Far beyond a
 * hand-built form (a running total over every row of a long table is the
 * likeliest way to approach it), and far short of the fields an envelope
 * may hold (2,000 by default, envelopes/field-caps.ts).
 */
export const MAX_RULE_CHAIN_LINKS = 100;

/**
 * What is wrong with these fields' formulas as text (module comment), as a
 * message for the sender; null if nothing. `fields` are all of an
 * envelope's, as stored (a FORMULA's formula in its meta, `fieldFormula`).
 * Reads no more of their text than the limits it checks allow.
 */
export function formulasProblem(fields: ReadonlyArray<{ type: string; meta?: unknown }>): string | null {
  if (!envelopeFormulasRead(fields)) {
    return `The formulas of one envelope can hold at most ${MAX_ENVELOPE_FORMULA_CHARS.toLocaleString('en-US')} characters in all. Shorten or remove some of them.`;
  }
  for (const f of fields) {
    const formula = fieldFormula(f);
    if (!formula) continue;
    if (formula.length > MAX_FORMULA_LENGTH) return `A formula can be at most ${MAX_FORMULA_LENGTH.toLocaleString('en-US')} characters.`;
    const error = formulaSyntaxError(formula);
    if (error) return `A formula cannot be read as written (${error.message}). Correct the formula, or clear it.`;
  }
  return null;
}

/** Throws FieldRuleError if these fields' formulas are refused as text (`formulasProblem`). */
export function assertFormulasReadable(fields: ReadonlyArray<{ type: string; meta?: unknown }>): void {
  const problem = formulasProblem(fields);
  if (problem) throw new FieldRuleError(problem);
}

/** The first rule of these fields and recipients that cannot be enforced, as a message for the sender; null if none. */
export function fieldRuleProblem(args: {
  fields: readonly RuleCheckField[];
  recipients: readonly RuleCheckRecipient[];
  routingMode: string;
}): string | null {
  const formulaProblem = formulasProblem(args.fields.map((f) => ({ type: f.type, meta: { formula: f.formula } })));
  if (formulaProblem) return formulaProblem;
  const byId = new Map(args.fields.map((f) => [f.id, f]));
  const recipientById = new Map(args.recipients.map((r) => [r.id, r]));
  const counts = (source: RuleCheckField, dependent: RuleCheckField) =>
    sourceCounts(recipientById.get(source.recipientId), recipientById.get(dependent.recipientId), args.routingMode);

  const edges = new Map<string, string[]>();
  for (const f of args.fields) {
    const out: string[] = [];
    edges.set(f.id, out);
    if (f.condition) {
      const src = byId.get(f.condition.whenFieldId);
      if (src) {
        if (VALUELESS_FIELD_TYPES.has(src.type)) {
          return `A ${label(f.type)} field is shown only when a ${label(src.type)} field has a given value, but a ${label(src.type)} field holds no value to compare. Choose another field for its condition.`;
        }
        if (src.type === 'CHECKBOX' && !CHECKBOX_CONDITION_VALUES.has(f.condition.equals)) {
          return `A ${label(f.type)} field's condition on a checkbox must be "Checked" or "Unchecked".`;
        }
        if (!counts(src, f)) {
          return `A ${label(f.type)} field's condition reads a field of a recipient who does not sign before the field's own recipient, so its value is not known when the field is shown. Choose a field of the same recipient, or of one who signs earlier in a sequential envelope.`;
        }
        out.push(src.id);
      }
    }
    if (f.type === 'FORMULA') {
      for (const ref of f.formulaRefs ?? []) {
        const src = byId.get(ref);
        if (!src) continue;
        if (VALUELESS_FIELD_TYPES.has(src.type)) {
          return `A formula refers to a ${label(src.type)} field, which holds no value to calculate with. Remove that reference.`;
        }
        if (!counts(src, f)) {
          return `A formula refers to a field of a recipient who does not sign before the formula's own recipient, so its value is not known when the formula is worked out. Refer to fields of the same recipient, or of one who signs earlier in a sequential envelope.`;
        }
        out.push(src.id);
      }
    }
  }
  const { looped, order } = referenceOrder(edges);
  if (looped.size > 0) {
    return 'Some conditions or formulas refer to one another in a loop (or a field to itself), so none of them can be worked out. Remove one of the references.';
  }
  // The references followed from each field to the end of its longest
  // chain: every field comes after the fields it reads (`order`).
  const links = new Map<string, number>();
  for (const id of order) {
    let n = 0;
    for (const to of edges.get(id) ?? []) n = Math.max(n, links.get(to)! + 1);
    links.set(id, n);
  }
  const chainTooLong = `Some conditions or formulas rest on a chain of more than ${MAX_RULE_CHAIN_LINKS} references (a field that reads a field that reads another, and so on). Shorten the chain.`;
  for (const n of links.values()) if (n > MAX_RULE_CHAIN_LINKS) return chainTooLong;

  for (const r of args.recipients) {
    // Routing only ever skips a recipient who acts in turn.
    if (!r.condition || !isSigningRole(r.recipientRole)) continue;
    const src = byId.get(r.condition.whenFieldId);
    if (!src) continue;
    const who = r.name || 'a recipient';
    if (VALUELESS_FIELD_TYPES.has(src.type)) {
      return `Conditional routing for ${who} reads a ${label(src.type)} field, which holds no value to compare. Choose another field.`;
    }
    if (src.type === 'CHECKBOX' && !CHECKBOX_CONDITION_VALUES.has(r.condition.equals)) {
      return `Conditional routing for ${who} on a checkbox must be "Checked" or "Unchecked".`;
    }
    const owner = recipientById.get(src.recipientId);
    // Settled once its recipient has signed or been skipped, whatever the
    // routing mode; a later recipient's field would not be.
    if (!owner || owner.id === r.id || !sourceCounts(owner, r, 'SEQUENTIAL')) {
      return `Conditional routing for ${who} reads a field of a recipient who does not sign before them. Choose a field of an earlier recipient.`;
    }
  }
  return null;
}

/** `fieldRuleProblem`'s input from stored rows, whose conditions and formulas name fields by id. */
export function storedFieldRules(args: {
  fields: ReadonlyArray<{ id: string; type: string; recipientId: string; meta: unknown }>;
  recipients: ReadonlyArray<{ id: string; name: string; recipientRole: string; signingOrder: number; meta: unknown }>;
  routingMode: string;
}): Parameters<typeof fieldRuleProblem>[0] {
  // Over the limit, no formula is read: `fieldRuleProblem` refuses them first.
  const formulasRead = envelopeFormulasRead(args.fields);
  return {
    fields: args.fields.map((f) => {
      const formula = fieldFormula(f);
      return {
        id: f.id, type: f.type, recipientId: f.recipientId,
        condition: fieldCondition(f.meta),
        ...(formula ? { formula, ...(formulasRead ? { formulaRefs: formulaRefs(formula) } : {}) } : {}),
      };
    }),
    recipients: args.recipients.map((r) => ({
      id: r.id, name: r.name, recipientRole: r.recipientRole, signingOrder: r.signingOrder,
      condition: fieldCondition(r.meta),
    })),
    routingMode: args.routingMode,
  };
}

/** Throws FieldRuleError for the first rule that cannot be enforced (`fieldRuleProblem`). */
export function assertFieldRulesEnforceable(args: Parameters<typeof fieldRuleProblem>[0]): void {
  const problem = fieldRuleProblem(args);
  if (problem) throw new FieldRuleError(problem);
}

/**
 * Throws FieldRuleError for the first stored field whose default value or
 * read-only flag is refused (fields/defaults.ts `fieldDefaultsProblem`).
 */
export function assertFieldDefaultsAllowed(fields: ReadonlyArray<{ type: string; defaultValue: string | null; meta: unknown }>): void {
  const problem = fieldDefaultsProblem(storedFieldDefaults(fields));
  if (problem) throw new FieldRuleError(problem);
}
