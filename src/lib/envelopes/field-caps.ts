/**
 * Ceilings on how many fields one envelope carries. Sealing stamps every
 * field inline in the last signer's request, so an envelope with an unbounded
 * number of fields is unbounded seal work. Enforced wherever fields enter an
 * envelope (builder action, `addField`, template instantiation) and again at
 * send, which also covers rows inserted by any other path.
 *
 * Leaf module: reads its caps from `process.env` directly (as
 * `src/lib/signing/signature-image.ts` does) so it works in tests and scripts
 * without a fully validated app env.
 */

/** Default ceiling on fields in one envelope. */
export const DEFAULT_ENVELOPE_MAX_FIELDS = 2000;
/** Default ceiling on fields on one page of one document. */
export const DEFAULT_ENVELOPE_MAX_FIELDS_PER_PAGE = 200;
/**
 * Default ceiling on one recipient's fields that carry a validation pattern.
 * Their patterns all run in that recipient's signing submission, inside one
 * time budget (src/lib/fields/pattern-server.ts); this keeps what a sender
 * can queue up for it small. A page's worth: a form with a format rule on
 * every one of a page's fields still fits.
 */
export const DEFAULT_ENVELOPE_MAX_PATTERN_FIELDS_PER_RECIPIENT = 200;

export interface FieldCaps {
  perEnvelope: number;
  perPage: number;
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = typeof process === 'undefined' ? undefined : process.env?.[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getFieldCaps(): FieldCaps {
  return {
    perEnvelope: positiveIntFromEnv('ENVELOPE_MAX_FIELDS', DEFAULT_ENVELOPE_MAX_FIELDS),
    perPage: positiveIntFromEnv('ENVELOPE_MAX_FIELDS_PER_PAGE', DEFAULT_ENVELOPE_MAX_FIELDS_PER_PAGE),
  };
}

/** An envelope has more fields than the configured caps allow. */
export class FieldCapError extends Error {
  readonly code = 'field_cap_exceeded';
  constructor(message: string) {
    super(message);
    this.name = 'FieldCapError';
  }
}

function envelopeMessage(caps: FieldCaps): string {
  return `An envelope can have at most ${caps.perEnvelope} fields.`;
}

function pageMessage(caps: FieldCaps): string {
  return `A page can have at most ${caps.perPage} fields.`;
}

/**
 * Refuse `count` fields when that is over the per-envelope cap: the check to
 * make on a submitted array's length before anything looks at its elements.
 */
export function assertFieldCount(count: number, caps: FieldCaps = getFieldCaps()): void {
  if (count > caps.perEnvelope) throw new FieldCapError(envelopeMessage(caps));
}

/**
 * Refuse a field set over the per-envelope or per-page cap. A page is
 * identified by its document and page number together.
 */
export function assertFieldCaps(
  fields: ReadonlyArray<{ document: string | number; page: number }>,
  caps: FieldCaps = getFieldCaps(),
): void {
  if (fields.length > caps.perEnvelope) throw new FieldCapError(envelopeMessage(caps));
  const perPage = new Map<string, number>();
  for (const f of fields) {
    const key = `${String(f.document).length}:${String(f.document)}:${f.page}`;
    const n = (perPage.get(key) ?? 0) + 1;
    if (n > caps.perPage) throw new FieldCapError(pageMessage(caps));
    perPage.set(key, n);
  }
}

/**
 * Refuse adding one more field to an envelope that already holds
 * `envelopeCount` fields, `pageCount` of them on the target page.
 */
export function assertCanAddField(
  counts: { envelopeCount: number; pageCount: number },
  caps: FieldCaps = getFieldCaps(),
): void {
  if (counts.envelopeCount + 1 > caps.perEnvelope) throw new FieldCapError(envelopeMessage(caps));
  if (counts.pageCount + 1 > caps.perPage) throw new FieldCapError(pageMessage(caps));
}

/** The validation pattern a field's stored `meta` carries, if any. */
export function fieldMetaPattern(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const pattern = (meta as { pattern?: unknown }).pattern;
  return typeof pattern === 'string' && pattern !== '' ? pattern : undefined;
}

export function getPatternFieldCap(): number {
  return positiveIntFromEnv(
    'ENVELOPE_MAX_PATTERN_FIELDS_PER_RECIPIENT',
    DEFAULT_ENVELOPE_MAX_PATTERN_FIELDS_PER_RECIPIENT,
  );
}

/**
 * Refuse a field set that gives one recipient more patterned fields than the
 * cap. Enforced where a sender saves fields and again at send, which covers
 * fields that arrive by clone, template or any other path.
 */
export function assertPatternFieldCap(
  fields: ReadonlyArray<{ recipient: string | null | undefined; pattern: string | undefined }>,
  cap: number = getPatternFieldCap(),
): void {
  const perRecipient = new Map<string, number>();
  for (const f of fields) {
    if (!f.pattern || !f.recipient) continue;
    const n = (perRecipient.get(f.recipient) ?? 0) + 1;
    if (n > cap) {
      throw new FieldCapError(`A recipient can have at most ${cap} fields with a validation pattern.`);
    }
    perRecipient.set(f.recipient, n);
  }
}

/**
 * Whether a signing submission's values are all for fields in `ownFieldIds`
 * (the submitting recipient's). Stops at the first key that is not, or once
 * there are more keys than fields, so a huge or foreign key set costs no
 * more than reading it did.
 */
export function submittedKeysAreOwnFields(
  fieldValues: Record<string, unknown>,
  ownFieldIds: ReadonlySet<string>,
): boolean {
  let keys = 0;
  for (const key in fieldValues) {
    if (!Object.hasOwn(fieldValues, key)) continue;
    if (++keys > ownFieldIds.size || !ownFieldIds.has(key)) return false;
  }
  return true;
}

/** What a signer is told when `submittedKeysAreOwnFields` is false. */
export const FOREIGN_FIELD_VALUES_MESSAGE =
  'This submission holds values for fields that are not yours to fill. Reload the page and try again.';
