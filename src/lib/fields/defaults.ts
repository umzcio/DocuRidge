/**
 * A sender's default value and read-only flag, and the field types they may
 * be given. A default is what the signing page starts a field with, and a
 * read-only field keeps it: the signer submits it as their own value, the
 * chain records it as theirs (`recipient.field_filled`) and the seal draws
 * it. So a default is allowed only where the signing page shows the value as
 * the very text that is stored and drawn: a field the signer types into or
 * picks from (DEFAULT_FIELD_TYPES). Anywhere else the page shows something
 * other than the string (an upload box, a check mark, a signature, the
 * signer's own name, a worked-out formula), and a signer would submit text
 * they were never shown.
 *
 * A DATE is shown and drawn as stored, `YYYY-MM-DD` (`isStoredDate`); its
 * default is one such date, which, read-only, is the date the field keeps.
 * Without the flag the server dates the field itself when it is signed, so
 * the signing page does not start it with the default.
 *
 * Refused when an envelope is saved, and when it is sent (`fieldDefaultsProblem`),
 * which every envelope goes through however it was made (builder, clone,
 * template, public form, bulk send, API). An envelope sent before that may
 * hold either anywhere: its signing page and the signing commit read them as
 * `fieldDefault` and `fieldReadOnly` do (none where not allowed), and the
 * seal draws no text for a type whose value the page never shows as text.
 *
 * Imports nothing at runtime: the signing page uses it.
 */

/** The field types a default and the read-only flag may be given: the signer types or picks their value, which the page shows as stored. */
export const DEFAULT_FIELD_TYPES: ReadonlySet<string> = new Set([
  'TEXT', 'NUMBER', 'JOB_TITLE', 'PHONE', 'COMPANY', 'ADDRESS', 'DROPDOWN', 'RADIO', 'DATE',
]);

/** Whether `value` is a date as a DATE field stores, shows and seals it: `YYYY-MM-DD`, a day the calendar has. */
export function isStoredDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The default a field of `type` is read with: none for a type that takes none, or a DATE's that is not a stored date. */
export function fieldDefault(type: string, defaultValue: string | null | undefined): string | undefined {
  if (!defaultValue || !DEFAULT_FIELD_TYPES.has(type)) return undefined;
  if (type === 'DATE' && !isStoredDate(defaultValue)) return undefined;
  return defaultValue;
}

/**
 * Whether a field is read-only as the signing page and the signing commit
 * read it: the flag, on a type that takes it. A read-only DATE keeps its
 * default, so one without a default `fieldDefault` reads is dated as any
 * other DATE is.
 */
export function fieldReadOnly(type: string, meta: unknown, defaultValue: string | null | undefined): boolean {
  if (!meta || typeof meta !== 'object' || (meta as { readOnly?: unknown }).readOnly !== true) return false;
  if (!DEFAULT_FIELD_TYPES.has(type)) return false;
  return type !== 'DATE' || fieldDefault(type, defaultValue) !== undefined;
}

const label = (type: string) => type.toLowerCase().replace(/_/g, ' ');

/**
 * The first field of these whose default or read-only flag is refused, as a
 * message for the sender; null if none. `readOnly` is the flag as stored in
 * the field's meta, or as the builder posts it.
 */
export function fieldDefaultsProblem(
  fields: ReadonlyArray<{ type: string; defaultValue?: string | null; readOnly?: unknown }>,
): string | null {
  for (const f of fields) {
    const hasDefault = typeof f.defaultValue === 'string' && f.defaultValue !== '';
    if ((hasDefault || f.readOnly === true) && !DEFAULT_FIELD_TYPES.has(f.type)) {
      return `A ${label(f.type)} field cannot have a default value or be read-only: the signing page does not show its value as text. Clear its default value and read-only setting.`;
    }
    if (hasDefault && f.type === 'DATE' && !isStoredDate(f.defaultValue!)) {
      return 'A date field\'s default value must be a date written as YYYY-MM-DD.';
    }
  }
  return null;
}

/** `fieldDefaultsProblem`'s input from stored rows (the flag in each field's meta). */
export function storedFieldDefaults(
  fields: ReadonlyArray<{ type: string; defaultValue: string | null; meta: unknown }>,
): Array<{ type: string; defaultValue: string | null; readOnly: unknown }> {
  return fields.map((f) => ({
    type: f.type,
    defaultValue: f.defaultValue,
    readOnly: f.meta && typeof f.meta === 'object' ? (f.meta as { readOnly?: unknown }).readOnly : undefined,
  }));
}
