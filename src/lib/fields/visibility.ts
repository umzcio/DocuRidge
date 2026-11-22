/**
 * Which fields are shown, and what value each field gives the conditions and
 * formulas that name it. One computation, run by the signing page (what the
 * signer is shown and asked for), by `completeRecipientSigning` (what is
 * enforced and stored) and by routing (who is skipped), so the three cannot
 * disagree.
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
 *
 * Pure and dependency-light (the formula evaluator only): the signing page
 * imports it.
 */
import { evaluateFormula, formatFormulaValue } from '../formula/eval';

/**
 * Field types whose value is not one a signer gives and a rule could
 * compare: marks kept apart from field values (SIGNATURE, INITIALS), a file
 * (ATTACHMENT), an image (DRAWING), the sender's own annotations (NOTE,
 * LINE, STAMP) and the decline shortcut, which is never submitted. A
 * condition or formula reference to one is refused when an envelope is
 * saved or sent (fields/rules.ts); one already stored reads as empty.
 */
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
}

/** A recipient as these rules read it. A missing role counts as a signer. */
export interface RuleRecipient {
  id: string;
  name?: string;
  email?: string;
  recipientRole?: string;
  signingOrder?: number;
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

/** The field ids a formula names, as the evaluator reads them (`{ref}`, trimmed). */
export function formulaRefs(formula: string): string[] {
  const refs: string[] = [];
  for (const m of formula.matchAll(/\{([^}]*)\}/g)) {
    const ref = m[1]!.trim();
    if (ref) refs.push(ref);
  }
  return refs;
}

/** Whether a source's value meets a condition's `equals`. */
export function conditionMet(_sourceType: string | undefined, value: string, equals: string): boolean {
  return value === equals;
}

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
 * What the rules of one recipient's fields read from fields not among those
 * handed to `resolveFieldStates` (other recipients' fields, which the
 * signing page does not hold), worked out by the server from what it
 * stores: `met`, keyed by dependent field id, whether a condition naming
 * such a field is met; `values`, keyed by source field id, the value a
 * formula reads from it.
 */
export interface OutsideSources {
  met?: Readonly<Record<string, boolean>>;
  values?: Readonly<Record<string, string>>;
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
 */
export function resolveFieldStates(args: {
  fields: readonly RuleField[];
  recipients: readonly RuleRecipient[];
  routingMode: string;
  outside?: OutsideSources;
}): FieldStates {
  const { routingMode, outside } = args;
  const byId = new Map<string, RuleField>();
  for (const f of args.fields) byId.set(f.id, f);
  const recipientById = new Map<string, RuleRecipient>();
  for (const r of args.recipients) recipientById.set(r.id, r);

  const counts = (source: RuleField, dependent: RuleField) =>
    sourceCounts(recipientById.get(source.recipientId), recipientById.get(dependent.recipientId), routingMode);

  // The references each field's result rests on, among `fields`: the
  // condition's source and a formula's refs, where they count.
  const edges = new Map<string, string[]>();
  for (const f of byId.values()) {
    const out: string[] = [];
    const cond = fieldCondition(f.meta);
    if (cond) {
      const src = byId.get(cond.whenFieldId);
      if (src && counts(src, f)) out.push(src.id);
    }
    const formula = fieldFormula(f);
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
      if (looped.has(f.id)) {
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
        const formula = fieldFormula(f);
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
