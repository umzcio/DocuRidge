/**
 * Reading the JSON sections of a builder Save/Send (`documents`, `recipients`,
 * `fields`) without letting the request choose how much work that is.
 *
 * The request body may be 50 MiB (BUILDER_BODY_LIMIT), most of it documents,
 * and a section was parsed and then validated by zod element by element. A
 * zod `.max()` on an array does not stop it validating every element (and
 * keeping an issue for each that fails), so a section of millions of small
 * elements held the event loop and the heap for as long as it was long,
 * valid elements or not. Here each section is held to what the envelope's
 * own caps let it carry, in that order, before anything looks at an element:
 *
 *   1. its length in characters (`maxChars`);
 *   2. how many values `JSON.parse` would build from it (`maxValues`),
 *      counted by a scan of the text that allocates nothing;
 *   3. after the parse, the length of each array the schema caps, by the
 *      caller (`documents` against the files sent, `recipients` against
 *      BUILDER_MAX_RECIPIENTS, `fields` against ENVELOPE_MAX_FIELDS and each
 *      field's `options` against MAX_FIELD_OPTIONS).
 *
 * So a section over a cap is refused with work and memory in proportion to
 * the cap, not to the body.
 */

import { BUILDER_BODY_LIMIT } from '../net/body-limits';
import { MAX_DOCUMENT_TITLE_LENGTH } from './document-title';

/** Recipients one builder envelope may have (its schema's `.max`). */
export const BUILDER_MAX_RECIPIENTS = 50;
/** Choices one DROPDOWN or RADIO field may have (its schema's `.max`). */
export const MAX_FIELD_OPTIONS = 50;

export const TOO_MANY_BUILDER_RECIPIENTS_MESSAGE = `An envelope can have at most ${BUILDER_MAX_RECIPIENTS} recipients.`;
export const TOO_MANY_OPTIONS_MESSAGE = `A field can have at most ${MAX_FIELD_OPTIONS} options.`;

export interface JsonSectionBudget {
  /** Most characters (UTF-16 units) the section's text may have. */
  maxChars: number;
  /** Most values (elements and properties, at every depth) it may hold. */
  maxValues: number;
}

/**
 * Room for one element of a section in characters: every string at its
 * schema's limit, written by JSON.stringify (a string's characters as they
 * are, a control character as six), with the keys and punctuation; then
 * twice that, so no element a sender can make comes near it.
 */
// The client id 128, the name (a file's: Linux allows control characters in
// one), the sha256 64, the order and the keys.
const DOCUMENT_CHARS = 2 * (128 + 6 * MAX_DOCUMENT_TITLE_LENGTH + 64 + 200);
// The name 120, the email 320, the access code 12 (and spaces around it), a
// condition's field id 128 and value 2,000, the client id 128, the role and
// the keys.
const RECIPIENT_CHARS = 2 * (120 + 320 + 64 + 128 + 2000 + 128 + 300);
/**
 * Values one element may hold: its keys (the schema's, and a few more the
 * client may add), a condition's two, and for a field its options.
 */
const DOCUMENT_VALUES = 16;
const RECIPIENT_VALUES = 24;
const FIELD_VALUES = 48 + MAX_FIELD_OPTIONS;

/** The `documents` section of a request sending `files` documents. */
export function documentsBudget(files: number): JsonSectionBudget {
  return { maxChars: 2 + files * DOCUMENT_CHARS, maxValues: 1 + files * DOCUMENT_VALUES };
}

export function recipientsBudget(): JsonSectionBudget {
  return {
    maxChars: 2 + BUILDER_MAX_RECIPIENTS * RECIPIENT_CHARS,
    maxValues: 1 + BUILDER_MAX_RECIPIENTS * RECIPIENT_VALUES,
  };
}

/**
 * The `fields` section, for an envelope of at most `maxFields` fields. Its
 * text is not held below the body's limit: STAMP images travel in it, a copy
 * on every field that has one, and those are bounded together, by their
 * stored size, after this parse (stamp-images.ts). Its values are.
 */
export function fieldsBudget(maxFields: number): JsonSectionBudget {
  return { maxChars: BUILDER_BODY_LIMIT, maxValues: 1 + maxFields * FIELD_VALUES };
}

/**
 * An upper bound on the values `JSON.parse(text)` would build: one, and one
 * more for every comma and every `[` or `{` outside a string. Stops as soon
 * as the count passes `stopAfter` (and returns it then). The text between is
 * skipped by native searches (a regular expression, `indexOf`), so a long
 * string (a stamp image) or a run of white space costs one each. A string is
 * a key or a value, so JSON holds at most twice as many strings as values;
 * text with more (not JSON: the parse would refuse it) is counted as over.
 */
export function countJsonValues(text: string, stopAfter: number): number {
  // A literal here is a new object on every call: its lastIndex is this call's.
  const structure = /[",[{]/g;
  let count = 1;
  let strings = 0;
  while (structure.test(text)) {
    const i = structure.lastIndex - 1;
    if (text.charCodeAt(i) === 0x22 /* " */) {
      if (++strings > 2 * stopAfter) return stopAfter + 1;
      // The closing quote: the next one not escaped, i.e. after an even
      // number of backslashes. Each run of backslashes is counted once.
      let from = i + 1;
      for (;;) {
        const quote = text.indexOf('"', from);
        if (quote < 0) return count; // unterminated: the parse refuses it
        let slashes = 0;
        for (let b = quote - 1; b > i && text.charCodeAt(b) === 0x5c /* \ */; b--) slashes++;
        from = quote + 1;
        if (slashes % 2 === 0) break;
      }
      structure.lastIndex = from;
      continue;
    }
    if (++count > stopAfter) return count;
  }
  return count;
}

/** A section is larger than an envelope's caps let it be. */
export class BuilderSectionTooLargeError extends Error {
  readonly code = 'builder_section_too_large';
  constructor(readonly section: string) {
    super(`${section} holds more than an envelope can. Review this section before trying again.`);
    this.name = 'BuilderSectionTooLargeError';
  }
}

/**
 * `JSON.parse(text)`, once the text is within `budget`; throws
 * BuilderSectionTooLargeError (naming `section`) when it is not, and the
 * parse's SyntaxError for text that is not JSON.
 */
export function parseBoundedJson(section: string, text: string, budget: JsonSectionBudget): unknown {
  if (text.length > budget.maxChars) throw new BuilderSectionTooLargeError(section);
  if (countJsonValues(text, budget.maxValues) > budget.maxValues) throw new BuilderSectionTooLargeError(section);
  return JSON.parse(text);
}

/**
 * The first field (by index) whose `options` array is longer than
 * MAX_FIELD_OPTIONS, or -1. One look at each field, whose count the caller
 * has already capped: zod's `.max` would validate every option first.
 */
export function fieldWithTooManyOptions(fields: readonly unknown[]): number {
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (typeof f !== 'object' || f === null) continue;
    const options = (f as { options?: unknown }).options;
    if (Array.isArray(options) && options.length > MAX_FIELD_OPTIONS) return i;
  }
  return -1;
}
