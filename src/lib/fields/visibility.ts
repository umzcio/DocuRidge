/**
 * Which fields are shown, and what value each field gives the conditions and
 * formulas that name it. One computation, run by the signing page (what the
 * signer is shown and asked for), by `completeRecipientSigning` (what is
 * enforced and stored), by routing (who is skipped) and by the seal (what
 * is drawn: a hidden field draws nothing), so none of them can disagree.
 * The seal works it out again from the stored rows, which give the same
 * answer the signing did: a hidden field's value was never stored, and
 * every value a rule may read was settled before the dependent signed.
 * That is held, not assumed (since 2026-12-02): a signing records which of
 * its fields it showed (audit/binding.ts `shown`), worked out in its own
 * transaction, and the seal refuses rows that give another answer
 * (audit/seal-binding.ts); a replacement, reassignment or removal of a
 * recipient that would change what a settled recipient's rules show (a copy
 * recipient renamed under a condition on their NAME, for one) is refused
 * (envelopes/signing-binding.ts `assertNotASettledRuleInputInTx`). A
 * signing recorded before then, which recorded no `shown`, is refused a
 * seal where its conditions rest on a formula that release reads
 * differently (`fieldsReadDifferentlyBeforeFormulaLimits`).
 *
 * Only values the server itself settles or stores decide anything:
 *
 *  - A hidden field gives every condition and formula that names it an
 *    empty value, whatever it held or was posted with.
 *  - NAME and EMAIL give their recipient's name and email, as the seal draws
 *    them. FORMULA gives what its formula works out to from these same
 *    values: never a posted or stored number, its own or another formula's.
 *  - Types that hold nothing a rule can compare (VALUELESS_FIELD_TYPES) give
 *    an empty value, whatever was posted for them.
 *  - Another recipient's field counts only once its value is settled for
 *    good when the dependent's recipient signs (`sourceCounts`): the
 *    dependent's own recipient, a recipient who never signs (CC, VIEWER),
 *    or, in a sequential envelope, a signer whose turn comes strictly
 *    before. Anything else gives an empty value, so a field's visibility
 *    cannot depend on who happened to sign first.
 *  - A field caught in a loop of references (a formula naming itself, two
 *    conditions naming each other) gives an empty value and, if it has a
 *    condition, is hidden: a fixed answer rather than one that depends on
 *    the order fields are looked at.
 *  - A formula names exactly the fields the evaluator reads it by
 *    (`formulaRefs`); one it cannot read names none and works out to
 *    nothing. An envelope holding more formula text than
 *    MAX_ENVELOPE_FORMULA_CHARS has none of its formulas read
 *    (`OutsideSources.formulasUnread`), so what they cost every step is
 *    bounded whatever was stored.
 *  - A CHECKBOX is checked ('true') or not (empty or missing). A condition
 *    on one is met by "Checked" (`equals: 'true'`) when it is checked and by
 *    "Unchecked" (`'false'`, or the empty string older builders stored) when
 *    it is not; any other `equals` is refused on save and never met.
 *
 * Recipients who signed before these rules (`legacy`, told apart by the
 * marker their `recipient.signed` event lacks: FIELD_VISIBILITY_VERSION)
 * keep, at the seal and wherever their fields are read later, the rule the
 * signing page showed them their fields under: a field is shown when the
 * value that page held for its source, one of their own fields, equals the
 * condition's `equals` exactly (that page held no other recipient's
 * values, so a source of another recipient read as empty). What the page
 * held is worked out from the rows as it was built:
 *   - NAME and EMAIL: the recipient's name and email, which it started them
 *     with and which could not be changed;
 *   - FORMULA: empty (or the sender's default, which it started every field
 *     with): its result was kept apart from the values conditions read, and
 *     only the server stored one;
 *   - anything else: the stored value, which is what the page posted for a
 *     field it showed; with nothing stored, the sender's default, which the
 *     page started the field with and which a field it hid (never posted)
 *     kept. A signer who cleared a defaulted field, or typed into one the
 *     page then hid, left no trace of it; the default is the best reading.
 * (The page also started some fields from the signer's account profile,
 * which the rows do not keep.) So this is what they were shown: a field
 * they were not shown is not drawn, and one they filled is not dropped.
 * (The server then compared other recipients' stored values where the page
 * did not; a field it held shown that the page hid was never filled, and is
 * not drawn.)
 *
 * Pure and dependency-light (the formula evaluator only): the signing page
 * imports it.
 */
import { evaluateFormula, formatFormulaValue, formulaReadAsBefore, formulaReferences } from '../formula/eval';

/**
 * Field types whose value is not one a signer gives and a rule could
 * compare: marks kept apart from field values (SIGNATURE, INITIALS), a file
 * (ATTACHMENT), an image (DRAWING), the sender's own annotations (NOTE,
 * LINE, STAMP) and the decline shortcut, which is never submitted. A
 * condition or formula reference to one is refused when an envelope is
 * saved or sent (fields/rules.ts); one already stored reads as empty.
 */
/**
 * The rules a signing was checked under, recorded in its `recipient.signed`
 * event (`visibility`). A signing without it was checked under the earlier
 * rule (`legacy` above).
 */
export const FIELD_VISIBILITY_VERSION = 1;

export const VALUELESS_FIELD_TYPES: ReadonlySet<string> = new Set([
  'SIGNATURE', 'INITIALS', 'ATTACHMENT', 'DRAWING', 'NOTE', 'LINE', 'STAMP', 'DECLINE',
]);

/** Recipients who act in turn; the others (CC, VIEWER) never sign, so their fields never change after sending. */
const SIGNING_ROLES: ReadonlySet<string> = new Set(['SIGNER', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER']);

export interface FieldCondition {
  whenFieldId: string;
  equals: string;
}

/** A field as these rules read it. `value` is what the server stores (or, while signing, has settled) for it. */
export interface RuleField {
  id: string;
  type: string;
  recipientId: string;
  meta?: unknown;
  value?: string | null;
  /** The sender's default: read only for a recipient who signed under the earlier rule (module comment). */
  defaultValue?: string | null;
}

/** A recipient as these rules read it. A missing role counts as a signer. */
export interface RuleRecipient {
  id: string;
  name?: string;
  email?: string;
  recipientRole?: string;
  signingOrder?: number;
  /** Signed before these rules: their fields keep the rule they were shown them under (module comment). */
  legacy?: boolean;
}

/** The recipients of these events who signed without the FIELD_VISIBILITY_VERSION marker. */
export function legacySignerIds(
  signed: Iterable<{ id: string; signingStatus?: string }>,
  events: Iterable<{ type: string; actorRecipientId?: string | null; data?: unknown }>,
): Set<string> {
  const current = new Set<string>();
  for (const e of events) {
    if (e.type !== 'recipient.signed' || !e.actorRecipientId) continue;
    const marker = e.data && typeof e.data === 'object' ? (e.data as { visibility?: unknown }).visibility : undefined;
    if (marker === FIELD_VISIBILITY_VERSION) current.add(e.actorRecipientId);
  }
  const legacy = new Set<string>();
  for (const r of signed) if (r.signingStatus === 'SIGNED' && !current.has(r.id)) legacy.add(r.id);
  return legacy;
}

/** A field's condition, if its meta holds a well-formed one. */
export function fieldCondition(meta: unknown): FieldCondition | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const c = (meta as { condition?: unknown }).condition;
  if (!c || typeof c !== 'object') return undefined;
  const { whenFieldId, equals } = c as { whenFieldId?: unknown; equals?: unknown };
  if (typeof whenFieldId !== 'string') return undefined;
  return { whenFieldId, equals: typeof equals === 'string' ? equals : '' };
}

/** A FORMULA field's expression, if it has one. */
export function fieldFormula(field: { type: string; meta?: unknown }): string | undefined {
  if (field.type !== 'FORMULA' || !field.meta || typeof field.meta !== 'object') return undefined;
  const f = (field.meta as { formula?: unknown }).formula;
  return typeof f === 'string' && f ? f : undefined;
}

/**
 * The field ids a formula names: exactly the references the evaluator reads
 * it by (`formulaReferences`, from its own tokenizer, so the same trimming
 * and the same unclosed or empty `{}`), and none for a formula it refuses to
 * read. Such a formula works out to nothing whatever it names, so it reads
 * no field and is in no chain or loop. Linear in the formula's length, and
 * a formula longer than MAX_FORMULA_LENGTH is not read at all.
 */
export function formulaRefs(formula: string): string[] {
  return formulaReferences(formula);
}

/** Whether a source's value meets a condition's `equals` (a CHECKBOX as the module comment says). */
export function conditionMet(sourceType: string | undefined, value: string, equals: string): boolean {
  if (sourceType === 'CHECKBOX') {
    const checked = value === 'true';
    if (equals === 'true') return checked;
    if (equals === 'false' || equals === '') return !checked;
    return false;
  }
  return value === equals;
}

/** The `equals` values a condition on a CHECKBOX may hold: "Checked", "Unchecked", and the empty "Unchecked" of older builders. */
export const CHECKBOX_CONDITION_VALUES: ReadonlySet<string> = new Set(['true', 'false', '']);

/** Whether a recipient of this role acts in turn (a missing role counts as a signer). */
export function isSigningRole(role: string | undefined): boolean {
  return role === undefined || SIGNING_ROLES.has(role);
}

function rank(r: RuleRecipient, routingMode: string): number {
  if (!isSigningRole(r.recipientRole)) return 0;
  return routingMode === 'PARALLEL' ? 1 : 1 + (r.signingOrder ?? 0);
}

/**
 * Whether a field of `source`'s recipient is settled for good by the time
 * `dependent`'s recipient signs, so a rule of the dependent may read it: the
 * same recipient, a recipient who never signs, or a signer whose turn comes
 * strictly before in a sequential envelope (the signing page refuses a
 * signer while one of those is still pending).
 */
export function sourceCounts(
  source: RuleRecipient | undefined,
  dependent: RuleRecipient | undefined,
  routingMode: string,
): boolean {
  if (!source || !dependent) return false;
  if (source.id === dependent.id) return true;
  return rank(source, routingMode) < rank(dependent, routingMode);
}

/**
 * The most formula text one envelope's FORMULA fields may hold in all, in
 * Unicode code points (as Postgres's `char_length` counts them). Reading an
 * envelope's formulas (their references, and working them out) is linear in
 * their text, and a signing page, a submission, routing and the seal each
 * read them; this keeps that work small whatever a sender stored. A
 * hand-built form holds a small fraction of it: a formula per row of a long
 * table, each a few references long, is some tens of characters a row.
 *
 * Refused when an envelope is saved or sent (fields/rules.ts). An envelope
 * sent before that with more (`envelopeFormulasRead` false) has none of its
 * formulas read, at every step alike: each FORMULA field works out to
 * nothing and names no field.
 */
export const MAX_ENVELOPE_FORMULA_CHARS = 100_000;

/** `text`'s length in code points: its UTF-16 length less one per surrogate pair. */
function codePoints(text: string): number {
  let pairs = 0;
  for (let i = 0; i < text.length - 1; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { pairs++; i++; }
    }
  }
  return text.length - pairs;
}

/**
 * Whether an envelope's formulas are read: whether these, all of its
 * fields, hold no more than MAX_ENVELOPE_FORMULA_CHARS of formula text
 * (`fieldFormula`, counted in code points). Stops counting once past it, so
 * it reads little more than that much text whatever was stored. The server
 * asks Postgres the same of the stored rows (envelopes/field-sources.ts).
 */
export function envelopeFormulasRead(fields: Iterable<{ type: string; meta?: unknown }>): boolean {
  let units = 0;
  const formulas: string[] = [];
  for (const f of fields) {
    const formula = fieldFormula(f);
    if (!formula) continue;
    units += formula.length;
    formulas.push(formula);
  }
  // A code point is one or two UTF-16 units, so within the limit in units is within it.
  if (units <= MAX_ENVELOPE_FORMULA_CHARS) return true;
  let chars = 0;
  for (const formula of formulas) {
    chars += codePoints(formula);
    if (chars > MAX_ENVELOPE_FORMULA_CHARS) return false;
  }
  return true;
}

/**
 * What the rules of one recipient's fields read from fields not among those
 * handed to `resolveFieldStates` (other recipients' fields, which the
 * signing page does not hold), worked out by the server from what it
 * stores: `met`, keyed by dependent field id, whether a condition naming
 * such a field is met; `values`, keyed by source field id, the value a
 * formula reads from it; `formulasUnread`, that the envelope's formulas are
 * not read at all (MAX_ENVELOPE_FORMULA_CHARS), which the server alone can
 * tell, since only it holds every field.
 */
export interface OutsideSources {
  met?: Readonly<Record<string, boolean>>;
  values?: Readonly<Record<string, string>>;
  formulasUnread?: boolean;
}

export interface FieldStates {
  /** Whether the field is shown to its recipient (unknown ids: true). */
  isVisible(fieldId: string): boolean;
  /** The value the field gives a condition or formula naming it ('' for unknown ids). */
  valueOf(fieldId: string): string;
}

/**
 * Resolve visibility and rule values for `fields` (module comment). Every
 * field's result is fixed by the rows alone, whatever order they come in.
 * With `outside.formulasUnread`, no formula is read: each FORMULA works out
 * to nothing and names no field.
 */
export function resolveFieldStates(args: {
  fields: readonly RuleField[];
  recipients: readonly RuleRecipient[];
  routingMode: string;
  outside?: OutsideSources;
}): FieldStates {
  const { routingMode, outside } = args;
  const formulaOf = (f: RuleField) => (outside?.formulasUnread ? undefined : fieldFormula(f));
  const byId = new Map<string, RuleField>();
  for (const f of args.fields) byId.set(f.id, f);
  const recipientById = new Map<string, RuleRecipient>();
  for (const r of args.recipients) recipientById.set(r.id, r);

  const counts = (source: RuleField, dependent: RuleField) =>
    sourceCounts(recipientById.get(source.recipientId), recipientById.get(dependent.recipientId), routingMode);

  // The references each field's result rests on, among `fields`: the
  // condition's source and a formula's refs, where they count.
  const isLegacy = (f: RuleField) => recipientById.get(f.recipientId)?.legacy === true;
  // The earlier rule: a source of the field's own recipient by the value that
  // signing page held for it (module comment), any other as empty, compared
  // exactly.
  const legacyPageValue = (src: RuleField): string => {
    const owner = recipientById.get(src.recipientId);
    if (src.type === 'NAME' && owner?.name !== undefined) return owner.name;
    if (src.type === 'EMAIL' && owner?.email !== undefined) return owner.email;
    // Its result was held apart from the values conditions read.
    if (src.type === 'FORMULA') return src.defaultValue || '';
    return src.value || src.defaultValue || '';
  };
  const legacyVisible = (f: RuleField, cond: FieldCondition): boolean => {
    const src = byId.get(cond.whenFieldId);
    const raw = src && src.recipientId === f.recipientId ? legacyPageValue(src) : '';
    return raw === cond.equals;
  };

  const edges = new Map<string, string[]>();
  for (const f of byId.values()) {
    const out: string[] = [];
    const cond = isLegacy(f) ? undefined : fieldCondition(f.meta);
    if (cond) {
      const src = byId.get(cond.whenFieldId);
      if (src && counts(src, f)) out.push(src.id);
    }
    const formula = formulaOf(f);
    if (formula) {
      for (const ref of formulaRefs(formula)) {
        const src = byId.get(ref);
        if (src && counts(src, f)) out.push(src.id);
      }
    }
    edges.set(f.id, out);
  }
  const { looped, order } = referenceOrder(edges);

  const visible = new Map<string, boolean>();
  const values = new Map<string, string>();

  const sourceValue = (srcId: string, dependent: RuleField): { type: string | undefined; value: string } => {
    const src = byId.get(srcId);
    if (src) return { type: src.type, value: counts(src, dependent) ? valueOf(src) : '' };
    return { type: undefined, value: ownEntry(outside?.values, srcId) ?? '' };
  };

  function isVisible(f: RuleField): boolean {
    const known = visible.get(f.id);
    if (known !== undefined) return known;
    let result = true;
    const cond = fieldCondition(f.meta);
    if (cond) {
      if (isLegacy(f)) {
        result = legacyVisible(f, cond);
      } else if (looped.has(f.id)) {
        result = false;
      } else if (byId.has(cond.whenFieldId)) {
        const src = sourceValue(cond.whenFieldId, f);
        result = conditionMet(src.type, src.value, cond.equals);
      } else {
        result = ownEntry(outside?.met, f.id) ?? conditionMet(undefined, '', cond.equals);
      }
    }
    visible.set(f.id, result);
    return result;
  }

  function valueOf(f: RuleField): string {
    const known = values.get(f.id);
    if (known !== undefined) return known;
    let result = '';
    if (isVisible(f)) {
      if (f.type === 'NAME') result = recipientById.get(f.recipientId)?.name ?? '';
      else if (f.type === 'EMAIL') result = recipientById.get(f.recipientId)?.email ?? '';
      else if (f.type === 'FORMULA') {
        const formula = formulaOf(f);
        if (formula && !looped.has(f.id)) {
          const refs: Record<string, string> = Object.create(null);
          for (const ref of formulaRefs(formula)) refs[ref] = sourceValue(ref, f).value;
          const r = evaluateFormula(formula, refs);
          result = r.ok ? formatFormulaValue(r.value) : '';
        }
      } else if (!VALUELESS_FIELD_TYPES.has(f.type)) {
        result = f.value ?? '';
      }
    }
    values.set(f.id, result);
    return result;
  }

  // Every field after the ones it rests on, so the memoised lookups above
  // never recurse more than a step (a chain can be thousands of fields long).
  for (const id of order) valueOf(byId.get(id)!);

  return {
    isVisible: (id) => {
      const f = byId.get(id);
      return f ? isVisible(f) : true;
    },
    valueOf: (id) => {
      const f = byId.get(id);
      return f ? valueOf(f) : '';
    },
  };
}

/**
 * `resolveFieldStates` over `fields`, every field of an envelope, which is
 * all it takes to tell whether its formulas are read
 * (`envelopeFormulasRead`): the seal's reading. The render
 * (pdf/seal-render.ts `shownFields`) and the seal's check of what each
 * signing showed (audit/seal-binding.ts) both take it from here, over the
 * same fields, so the two cannot differ on an envelope over
 * MAX_ENVELOPE_FORMULA_CHARS, and both agree with what its signing pages
 * and routing read (envelopes/field-sources.ts).
 */
export function resolveEnvelopeFieldStates(args: {
  fields: readonly RuleField[];
  recipients: readonly RuleRecipient[];
  routingMode: string;
}): FieldStates {
  return resolveFieldStates({
    ...args,
    ...(envelopeFormulasRead(args.fields) ? {} : { outside: { formulasUnread: true } }),
  });
}

/**
 * The fields among `fields` (every field of an envelope) whose visibility
 * or value may have come out differently under the formula reading before
 * 2026-12-02 than under today's. That release stopped reading formulas
 * longer than MAX_FORMULA_LENGTH or nested deeper than MAX_FORMULA_NESTING,
 * and every formula of an envelope over MAX_ENVELOPE_FORMULA_CHARS, and
 * took a formula's references from the evaluator's tokenizer
 * (formula/eval.ts `formulaReadAsBefore`). Such a formula is read
 * differently; so may be any field whose condition or formula reaches one,
 * by any chain of references. Everything else is read alike: a field that
 * reaches no such formula rests only on references both readings follow,
 * and on values and rules that did not change.
 *
 * A signing recorded before 2026-12-02 did not record which of its fields
 * it showed (audit/binding.ts `shown`), so nothing can tell which reading it
 * showed them by: the seal refuses rather than draw such a signer's
 * conditional field from this set (audit/seal-binding.ts).
 *
 * Empty, after reading no formula text, for an envelope with no formula
 * the 2026-12-02 release reads differently, which is every envelope sent
 * since. Otherwise linear in the fields and their references, and it reads
 * no more formula text than `envelopeFormulasRead` and
 * `formulaReadAsBefore` do.
 */
export function fieldsReadDifferentlyBeforeFormulaLimits(
  fields: readonly { id: string; type: string; meta?: unknown }[],
): Set<string> {
  const allRead = envelopeFormulasRead(fields);
  const changed = new Set<string>();
  for (const f of fields) {
    const formula = fieldFormula(f);
    if (formula && (!allRead || !formulaReadAsBefore(formula))) changed.add(f.id);
  }
  if (changed.size === 0) return changed;
  // Who reads each field: a condition naming it, or a formula read alike
  // that names it (a formula read differently is in the set already, so
  // what it names does not matter). Edges counted or not, legacy or not:
  // more than either reading follows, which only adds to the set.
  const readers = new Map<string, string[]>();
  const reads = (source: string, reader: string) => {
    const list = readers.get(source);
    if (list) list.push(reader);
    else readers.set(source, [reader]);
  };
  for (const f of fields) {
    const cond = fieldCondition(f.meta);
    if (cond) reads(cond.whenFieldId, f.id);
    const formula = changed.has(f.id) ? undefined : fieldFormula(f);
    if (formula) for (const ref of formulaRefs(formula)) reads(ref, f.id);
  }
  const reached = new Set(changed);
  const queue = [...changed];
  while (queue.length > 0) {
    for (const reader of readers.get(queue.pop()!) ?? []) {
      if (reached.has(reader)) continue;
      reached.add(reader);
      queue.push(reader);
    }
  }
  return reached;
}

/** `record[key]` if the record holds it itself (a ref may be spelled `constructor`). */
function ownEntry<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/**
 * `looped`: the fields that can reach themselves by following `edges`.
 * `order`: every field, each after all those it reaches. Tarjan's strongly
 * connected components, which come out in that order; iterative, since an
 * envelope holds up to thousands of fields.
 */
export function referenceOrder(edges: ReadonlyMap<string, readonly string[]>): { looped: Set<string>; order: string[] } {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const looped = new Set<string>();
  const order: string[] = [];
  let next = 0;
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work: Array<{ id: string; i: number }> = [{ id: root, i: 0 }];
    index.set(root, next); low.set(root, next); next++;
    stack.push(root); onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const out = edges.get(frame.id) ?? [];
      if (frame.i < out.length) {
        const to = out[frame.i++]!;
        if (to === frame.id) looped.add(to);
        if (!edges.has(to)) continue;
        if (!index.has(to)) {
          index.set(to, next); low.set(to, next); next++;
          stack.push(to); onStack.add(to);
          work.push({ id: to, i: 0 });
        } else if (onStack.has(to)) {
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(to)!));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.id, Math.min(low.get(parent.id)!, low.get(frame.id)!));
      if (low.get(frame.id) === index.get(frame.id)) {
        const component: string[] = [];
        let id: string;
        do {
          id = stack.pop()!;
          onStack.delete(id);
          component.push(id);
          order.push(id);
        } while (id !== frame.id);
        if (component.length > 1) for (const c of component) looped.add(c);
      }
    }
  }
  return { looped, order };
}
