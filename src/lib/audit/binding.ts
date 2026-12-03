import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical';

/**
 * What the audit chain commits to about a signing, so the seal can be held
 * to it.
 *
 * The seal stamps what the `field`, `signature` and `recipient` rows hold
 * when it runs, and those are ordinary rows: nothing but the audit tables is
 * append-only. So when a recipient signs (or is skipped), the event recorded
 * in the same transaction carries digests of exactly what the seal will draw
 * for them, taken from the rows as stored:
 *
 *  - `recipient.field_filled`: `valueSha256`, the SHA-256 of the field's
 *    stored value (for a DRAWING, its stored image value), or null for none.
 *  - `recipient.signed` / `recipient.skipped_by_condition`: `bound`, with
 *    `signer` (the recipient's name and email), `signedAt`, and `content`:
 *    one digest over every field of the recipient as the seal reads it
 *    (place, type, value, meta with any stamp image, attachment) and over
 *    their adopted signature and initials (image and typed text). A signing
 *    (not a skip) recorded since 2026-12-02 also has `shown`: the digest of
 *    which of their fields the field rules showed them (fields/visibility.ts),
 *    which the seal's own working-out must give again.
 *  - `envelope.sent`: `documents` (each item's canonical copy, recorded
 *    since 2026-10-24) and `binding`, which says that every signing and skip
 *    of this envelope carries `bound`. With `binding` it also carries what
 *    no signer's binding covers: `layout` (who the recipients are, where
 *    every field sits, what the fields of recipients who never sign hold,
 *    and, since 2026-11-29, the routing, turns and field defaults that
 *    decide which fields are shown), `title`, and the sender and
 *    organisation names as the audit page prints them.
 *    Since 2026-12-02 the layout also records every recipient's routing
 *    condition (`routing`), which decides who is skipped.
 *  - `envelope.corrected` (a recipient added, replaced or removed) and
 *    `recipient.reassigned`: `layout` again, as it is after the change, so
 *    the latest one in the chain is the one the rows must match. Before the
 *    change writes anything, the rows must still give the latest layout
 *    already recorded (signing-binding.ts `assertRowsMatchLayoutInTx`), so a
 *    new layout differs from the last only by its event's change.
 *
 * Only digests go into the chain, never an image or a value: an event is
 * kept for good and copied into the manifest, and its size is bounded
 * (chain-budget.ts). The seal recomputes them from the rows it is about to
 * stamp and refuses to sign on any difference (seal-binding.ts); the
 * offline verifier compares the manifest's `recipients` and `documents`
 * with the same events (verify/sealed-pdf.ts).
 *
 * No dependencies beyond the canonical serializer: the offline verifier
 * imports this.
 */
export const SIGNING_BINDING_VERSION = 1;
/** `envelope.sent`'s `binding`: every signing and skip of the envelope carries `bound`. */
export const ENVELOPE_BINDING_VERSION = 1;

const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The digest of a recipient's identity as their row holds it. */
export function signerIdentityDigest(name: string, email: string): string {
  return sha256Text(canonicalJson({ email, name }));
}

/** The digest of a field's stored value; null for a field that holds none. */
export function storedValueDigest(value: string | null | undefined): string | null {
  return typeof value === 'string' ? sha256Text(value) : null;
}

/** A field as the seal reads it: everything of the row that decides what is drawn, and where. */
export interface StampedField {
  id: string;
  type: string;
  envelopeItemId: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  value: string | null;
  meta: unknown;
  required: boolean;
  attachment: { filename: string; sha256: string; sizeBytes: number } | null;
}

/** An adopted signature or initials as the seal reads it. */
export interface StampedSignature {
  fieldId: string | null;
  imagePngBase64: string | null;
  typedSignature: string | null;
}

type Coordinate = { toString(): string } | number;

/** The seal's view of a field row (Prisma `Decimal` coordinates become the numbers the seal draws at). */
export function stampedField(row: {
  id: string; type: string; envelopeItemId: string; page: number;
  x: Coordinate; y: Coordinate; w: Coordinate; h: Coordinate;
  value: string | null; meta?: unknown; required?: boolean;
  attachment?: { filename: string; sha256: string; sizeBytes: number } | null;
}): StampedField {
  return {
    id: row.id,
    type: row.type,
    envelopeItemId: row.envelopeItemId,
    page: row.page,
    x: Number(row.x.toString()),
    y: Number(row.y.toString()),
    w: Number(row.w.toString()),
    h: Number(row.h.toString()),
    value: row.value ?? null,
    meta: row.meta ?? null,
    required: row.required === true,
    attachment: row.attachment
      ? { filename: row.attachment.filename, sha256: row.attachment.sha256, sizeBytes: row.attachment.sizeBytes }
      : null,
  };
}

/**
 * One digest over everything the seal stamps for a recipient: their fields
 * and their adopted marks. Order does not enter it (rows come back from the
 * database in no promised order): fields are taken by id, marks by content.
 * Large values (a drawing, a stamp image in `meta`) are hashed in place, so
 * what is serialized stays small.
 */
export function stampedContentDigest(fields: readonly StampedField[], signatures: readonly StampedSignature[]): string {
  const fieldPart = [...fields]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => ({
      id: f.id, type: f.type, envelopeItemId: f.envelopeItemId, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h,
      value: storedValueDigest(f.value),
      meta: f.meta === null || f.meta === undefined ? null : sha256Text(canonicalJson(f.meta)),
      required: f.required,
      attachment: f.attachment,
    }));
  const markPart = signatures
    .map((s) => canonicalJson({
      fieldId: s.fieldId ?? null,
      image: storedValueDigest(s.imagePngBase64),
      typed: s.typedSignature ?? null,
    }))
    .sort();
  return sha256Text(canonicalJson({ fields: fieldPart, signatures: markPart }));
}

/**
 * The digest of which of a recipient's fields are shown (fields/visibility.ts):
 * their ids, in no particular order. A field not among them draws nothing.
 */
export function shownFieldsDigest(fieldIds: Iterable<string>): string {
  return sha256Text(canonicalJson([...new Set(fieldIds)].sort()));
}

/** `bound`, as a `recipient.signed` or `recipient.skipped_by_condition` event carries it. */
export interface SigningBinding {
  v: typeof SIGNING_BINDING_VERSION;
  signer: string;
  /** The recipient's `signedAt`; absent on a skip. */
  signedAt?: string;
  content: string;
  /**
   * A signing recorded since 2026-12-02: `shownFieldsDigest` of the fields of
   * theirs that the signing showed them and checked (what other recipients'
   * rows gave it read again in its transaction, with the chain lock held:
   * lifecycle.ts `completeRecipientSigning`). The seal draws a signer's
   * fields only if its own working-out gives the same set (seal-binding.ts).
   * Absent on a skip (nobody was shown anything) and on a signing recorded
   * before.
   */
  shown?: string;
}

export function signingBinding(args: {
  name: string; email: string; signedAt?: Date | null;
  fields: readonly StampedField[]; signatures: readonly StampedSignature[];
  /** The ids of the recipient's fields their signing showed them (a signing only). */
  shown?: Iterable<string>;
}): SigningBinding {
  return {
    v: SIGNING_BINDING_VERSION,
    signer: signerIdentityDigest(args.name, args.email),
    ...(args.signedAt ? { signedAt: args.signedAt.toISOString() } : {}),
    content: stampedContentDigest(args.fields, args.signatures),
    ...(args.shown ? { shown: shownFieldsDigest(args.shown) } : {}),
  };
}

/**
 * The binding an event's data carries: null for an event recorded before
 * bindings existed (it has no `bound`), `'unreadable'` for a `bound` that is
 * not a version-1 binding in full (a later version, or one cut short), which
 * a reader must treat as a failure, never as "nothing to check".
 */
export function readSigningBinding(data: unknown): SigningBinding | 'unreadable' | null {
  if (typeof data !== 'object' || data === null || !('bound' in data)) return null;
  const bound = (data as { bound: unknown }).bound;
  if (bound === undefined) return null;
  if (typeof bound !== 'object' || bound === null) return 'unreadable';
  const b = bound as Record<string, unknown>;
  if (b.v !== SIGNING_BINDING_VERSION) return 'unreadable';
  if (typeof b.signer !== 'string' || !SHA256_HEX.test(b.signer)) return 'unreadable';
  if (typeof b.content !== 'string' || !SHA256_HEX.test(b.content)) return 'unreadable';
  if (b.signedAt !== undefined && typeof b.signedAt !== 'string') return 'unreadable';
  // Absent from a signing recorded before it existed; one that is there must be whole.
  if (b.shown !== undefined && (typeof b.shown !== 'string' || !SHA256_HEX.test(b.shown))) return 'unreadable';
  return {
    v: SIGNING_BINDING_VERSION,
    signer: b.signer,
    ...(typeof b.signedAt === 'string' ? { signedAt: b.signedAt } : {}),
    content: b.content,
    ...(typeof b.shown === 'string' ? { shown: b.shown } : {}),
  };
}

/** Recipients with a turn in the routing: they sign (or are skipped), and their own event binds their rows. */
export const ACTIONABLE_ROLES: readonly string[] = ['SIGNER', 'APPROVER', 'WITNESS', 'IN_PERSON_SIGNER'];

/**
 * What the seal draws that no signing commits to, as digests:
 *  - `roster`: every recipient's id, role, name and email;
 *  - `fields`: every field's id, recipient, document, page, place, type,
 *    `meta` and required flag (nothing of a field changes after send but
 *    its value and its attachment);
 *  - `standing`: the value and attachment of every field that belongs to no
 *    signing recipient (a copy recipient's, or one whose recipient is not on
 *    the envelope at all), and any signature row such a recipient has;
 *  - `rules` (recorded since 2026-11-29): the rest of what decides which
 *    fields the seal draws (fields/visibility.ts): the envelope's routing
 *    mode, every recipient's signing order, and every field's default (which
 *    a signer under the earlier field rule had their conditions read from).
 *    A layout recorded before it has none, and its rows are not held to one.
 *  - `routing` (recorded since 2026-12-02): every recipient's routing
 *    condition (`routingCondition` of their `meta`), which decides whether
 *    routing skips them. A layout recorded before has none, and the
 *    conditions of its rows are not held to one.
 * Recorded at send, and again by every event that changes who the
 * recipients are; a signing changes none of them.
 */
export interface EnvelopeLayout {
  v: typeof ENVELOPE_BINDING_VERSION;
  roster: string;
  fields: string;
  standing: string;
  rules?: string;
  routing?: string;
}

/**
 * A recipient's routing condition, as routing reads it (envelopes/lifecycle.ts
 * `advanceOrComplete`) and as the layout records it: its `meta.condition`
 * when that names a field by id, with an `equals` that is not a string read
 * as the empty string. The same reading as fields/visibility.ts
 * `fieldCondition`, written out again here because the offline verifier
 * imports this file and nothing beyond it (a test holds the two together).
 */
export function routingCondition(meta: unknown): { whenFieldId: string; equals: string } | null {
  if (!meta || typeof meta !== 'object') return null;
  const c = (meta as { condition?: unknown }).condition;
  if (!c || typeof c !== 'object') return null;
  const { whenFieldId, equals } = c as { whenFieldId?: unknown; equals?: unknown };
  if (typeof whenFieldId !== 'string') return null;
  return { whenFieldId, equals: typeof equals === 'string' ? equals : '' };
}

/** The roster digest, from rows or from a manifest's `recipients`. */
export function rosterDigest(recipients: Iterable<{ id: string; role: string; name: string; email: string }>): string {
  const list = [...recipients]
    .map((r) => ({ id: r.id, role: r.role, signer: signerIdentityDigest(r.name, r.email) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha256Text(canonicalJson(list));
}

export function envelopeLayout(args: {
  routingMode: string;
  recipients: ReadonlyArray<{
    id: string; recipientRole: string; name: string; email: string; signingOrder: number;
    /** The recipient row's `meta`, which holds its routing condition (absent: none). */
    meta?: unknown;
    signatures?: ReadonlyArray<StampedSignature>;
  }>;
  fields: ReadonlyArray<StampedField & { recipientId: string; defaultValue: string | null }>;
}): EnvelopeLayout {
  const signing = new Set(args.recipients.filter((r) => ACTIONABLE_ROLES.includes(r.recipientRole)).map((r) => r.id));
  const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const fields = [...args.fields].sort(byId);
  return {
    v: ENVELOPE_BINDING_VERSION,
    roster: rosterDigest(args.recipients.map((r) => ({ id: r.id, role: r.recipientRole, name: r.name, email: r.email }))),
    fields: sha256Text(canonicalJson(fields.map((f) => ({
      id: f.id, recipientId: f.recipientId, type: f.type, envelopeItemId: f.envelopeItemId, page: f.page,
      x: f.x, y: f.y, w: f.w, h: f.h,
      meta: f.meta === null || f.meta === undefined ? null : sha256Text(canonicalJson(f.meta)),
      required: f.required,
    })))),
    standing: sha256Text(canonicalJson({
      fields: fields
        .filter((f) => !signing.has(f.recipientId))
        .map((f) => ({ id: f.id, value: storedValueDigest(f.value), attachment: f.attachment })),
      signatures: args.recipients
        .filter((r) => !signing.has(r.id))
        .flatMap((r) => (r.signatures ?? []).map((s) => canonicalJson({
          recipientId: r.id, fieldId: s.fieldId ?? null, image: storedValueDigest(s.imagePngBase64), typed: s.typedSignature ?? null,
        })))
        .sort(),
    })),
    rules: sha256Text(canonicalJson({
      routingMode: args.routingMode,
      turns: [...args.recipients].sort(byId).map((r) => ({ id: r.id, signingOrder: r.signingOrder })),
      defaults: fields.map((f) => ({ id: f.id, defaultValue: storedValueDigest(f.defaultValue) })),
    })),
    routing: sha256Text(canonicalJson(
      [...args.recipients].sort(byId).map((r) => ({ id: r.id, condition: routingCondition(r.meta) })),
    )),
  };
}

/**
 * Which parts of the rows' layout `a` differ from `b`, in fixed words for
 * the log. `rules` and `routing` are each compared only where `b` has it: a
 * layout recorded before one existed holds the rows to the others alone.
 */
export function layoutDifferences(a: EnvelopeLayout, b: EnvelopeLayout): string[] {
  return [
    ...(a.roster !== b.roster ? ['recipients'] : []),
    ...(a.fields !== b.fields ? ['field placement'] : []),
    ...(a.standing !== b.standing ? ['fields of a recipient who does not sign'] : []),
    ...(b.rules !== undefined && a.rules !== b.rules ? ['routing, turns or field defaults'] : []),
    ...(b.routing !== undefined && a.routing !== b.routing ? ['routing conditions'] : []),
  ];
}

/** The `layout` an event's data carries: null for none, `'unreadable'` for one that is not a version-1 layout in full. */
export function readEnvelopeLayout(data: unknown): EnvelopeLayout | 'unreadable' | null {
  if (typeof data !== 'object' || data === null || !('layout' in data)) return null;
  const layout = (data as { layout: unknown }).layout;
  if (layout === undefined) return null;
  if (typeof layout !== 'object' || layout === null) return 'unreadable';
  const l = layout as Record<string, unknown>;
  if (l.v !== ENVELOPE_BINDING_VERSION) return 'unreadable';
  for (const key of ['roster', 'fields', 'standing'] as const) {
    if (typeof l[key] !== 'string' || !SHA256_HEX.test(l[key] as string)) return 'unreadable';
  }
  // `rules` is absent from a layout recorded before it existed; one that is
  // there must be whole, never read as absent.
  if (l.rules !== undefined && (typeof l.rules !== 'string' || !SHA256_HEX.test(l.rules))) return 'unreadable';
  if (l.routing !== undefined && (typeof l.routing !== 'string' || !SHA256_HEX.test(l.routing))) return 'unreadable';
  return {
    v: ENVELOPE_BINDING_VERSION, roster: l.roster as string, fields: l.fields as string, standing: l.standing as string,
    ...(typeof l.rules === 'string' ? { rules: l.rules } : {}),
    ...(typeof l.routing === 'string' ? { routing: l.routing } : {}),
  };
}

/** The digest of an envelope's title, as `envelope.sent` carries it. */
export function titleDigest(title: string): string {
  return sha256Text(title);
}

/** What an `envelope.sent` event says about the envelope's documents and its signings. */
export interface SentBinding {
  /**
   * Each item's canonical copy, in item order; null on an event from before
   * they were recorded, and on one whose data was cut to its size (an
   * envelope of more documents than the event holds: its list is not whole,
   * so nothing is held to it).
   */
  documents: Array<{ itemId: string; canonicalSha256: string }> | null;
  /** The event says every signing and skip of this envelope carries `bound`. */
  everySigningBound: boolean;
  /** A `binding` this reader does not know, or `documents` it cannot read: a failure, never "nothing to check". */
  unreadable: boolean;
  /** With `binding`: the digest of the envelope's title. */
  title: string | null;
  /**
   * With `binding`: the sender and the organisation as they were at send,
   * which is what the sealed audit page prints (a profile renamed since
   * does not change what was sent, and cannot be used to change it).
   */
  shown: { sender: { name: string | null; email: string | null } | null; org: string | null } | null;
  /**
   * With `binding`: the routing mode the envelope was sent with, which every
   * `envelope.sent` has recorded and which nothing in the application
   * changes after send. A layout's `rules` (since 2026-11-29) covers it as
   * well; for a layout recorded before, this is what still holds the mode
   * (`routingModeDifference`). Null without `binding`, where absent, and on
   * an event cut to its size.
   */
  routingMode: string | null;
}

/** The routing modes an envelope is sent with (prisma `RoutingMode`). */
const ROUTING_MODES: readonly string[] = ['SEQUENTIAL', 'PARALLEL'];

export function readSentBinding(data: unknown): SentBinding {
  const d = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  let documents: SentBinding['documents'] = null;
  let unreadable = false;
  if (d.documents !== undefined) {
    if (Array.isArray(d.documents)) {
      documents = [];
      for (const entry of d.documents as unknown[]) {
        const e = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
        if (typeof e.itemId === 'string' && typeof e.canonicalSha256 === 'string') {
          documents.push({ itemId: e.itemId, canonicalSha256: e.canonicalSha256 });
        } else {
          unreadable = true;
        }
      }
    } else {
      unreadable = true;
    }
  }
  if (d.binding !== undefined && d.binding !== ENVELOPE_BINDING_VERSION) unreadable = true;
  const bound = d.binding === ENVELOPE_BINDING_VERSION;
  const title = bound && typeof d.title === 'string' && SHA256_HEX.test(d.title) ? d.title : null;
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  const sender = typeof d.sender === 'object' && d.sender !== null ? (d.sender as Record<string, unknown>) : null;
  const shown = bound ? { sender: sender ? { name: text(sender.name), email: text(sender.email) } : null, org: text(d.org) } : null;
  // An event with `binding` always carries the title's digest and a layout (read apart: `readEnvelopeLayout`).
  if (bound && (title === null || readEnvelopeLayout(d) === null)) unreadable = true;
  // `truncated` is set where an event's data is cut to fit (chain-budget.ts
  // `boundEventData`), and is part of what was signed: the document list of
  // such an event is not whole, so nothing is held to it, nor to a routing
  // mode that may have been cut.
  if (d.truncated === true) return { documents: null, everySigningBound: bound, unreadable, title, shown, routingMode: null };
  // Only a mode the application sends with is held. Every send has written
  // one from the envelope's enum column, under the org key, so anything else
  // cannot be there short of a broken chain; it is read as absent rather than
  // made a failure, which keeps what `npm run verify` says of every sealed
  // file exactly as before (the verifier does not read the mode).
  const routingMode = bound && typeof d.routingMode === 'string' && ROUTING_MODES.includes(d.routingMode) ? d.routingMode : null;
  // Documents were recorded before `binding` was; an event with `binding` always lists them.
  if (bound && documents === null) unreadable = true;
  return { documents, everySigningBound: bound, unreadable, title, shown, routingMode };
}

/**
 * The routing mode of the rows against the one `envelope.sent` recorded,
 * where the latest layout has no `rules` (recorded before 2026-11-29): the
 * mode decides whose fields a condition may read (fields/visibility.ts), so
 * rows changed since would have the seal draw a field hidden from its
 * signer, or leave out one they filled, and a change of recipients would
 * otherwise record the changed mode in the next layout's `rules`. A layout
 * with `rules` holds the mode itself; a send that recorded none is read as
 * before. The signing order and field defaults of such an envelope were
 * never recorded and cannot be held this way.
 */
export function routingModeDifference(rowsMode: string, layout: EnvelopeLayout, sent: SentBinding | null): string[] {
  if (layout.rules !== undefined || !sent?.routingMode) return [];
  return rowsMode !== sent.routingMode ? ['routing mode'] : [];
}

/** The events a reader needs out of a chain to check a seal against it. */
export interface ChainBindings {
  sent: SentBinding | null;
  /** Per recipient id, the binding of their last `recipient.signed`: null for one recorded before bindings. */
  signed: Map<string, SigningBinding | 'unreadable' | null>;
  /** Per recipient id, the binding of their last `recipient.skipped_by_condition`. */
  skipped: Map<string, SigningBinding | 'unreadable' | null>;
  /** The latest `layout` in the chain: `envelope.sent`'s, or that of the last change of recipients after it. */
  layout: EnvelopeLayout | 'unreadable' | null;
  /**
   * Commitments the chain makes more than once where it may make one: a
   * recipient id with more than one signing or skip, or more than one
   * `envelope.sent`. Each is a binding failure for every reader, never "the
   * later one wins": a second commitment would otherwise replace the first,
   * over rows changed in between. Only counted where one of the events
   * commits to something (a `bound`, or `documents` or `binding` on
   * `envelope.sent`), or the envelope was sent with `binding`: a chain from
   * before then committed to nothing, and verifies as it always did.
   */
  repeated: Array<{ event: 'envelope.sent' } | { event: 'recipient'; recipientId: string }>;
}

/** The event types that carry a `layout`. */
export const LAYOUT_EVENTS: readonly string[] =['envelope.sent', 'envelope.corrected', 'recipient.reassigned'];

/** Collect them from a chain in order (stored rows or a manifest's events). */
export function chainBindings(
  events: Iterable<{ type: string; actorRecipientId: string | null; data: unknown }>,
): ChainBindings {
  const found: ChainBindings = { sent: null, signed: new Map(), skipped: new Map(), layout: null, repeated: [] };
  // Per recipient id: how many signings and skips, and whether any carries a binding.
  const outcomes = new Map<string, { count: number; committed: boolean }>();
  let sentCount = 0;
  let sentCommitted = false;
  for (const e of events) {
    if (LAYOUT_EVENTS.includes(e.type)) {
      const layout = readEnvelopeLayout(e.data);
      // One that cannot be read stays: a later, readable one does not paper over it.
      if (layout !== null && found.layout !== 'unreadable') found.layout = layout;
    }
    if (e.type === 'envelope.sent') {
      found.sent = readSentBinding(e.data);
      sentCount += 1;
      const d = (typeof e.data === 'object' && e.data !== null ? e.data : {}) as Record<string, unknown>;
      if (d.documents !== undefined || d.binding !== undefined) sentCommitted = true;
      continue;
    }
    const signed = e.type === 'recipient.signed';
    if ((!signed && e.type !== 'recipient.skipped_by_condition') || !e.actorRecipientId) continue;
    const bound = readSigningBinding(e.data);
    (signed ? found.signed : found.skipped).set(e.actorRecipientId, bound);
    const seen = outcomes.get(e.actorRecipientId) ?? { count: 0, committed: false };
    outcomes.set(e.actorRecipientId, { count: seen.count + 1, committed: seen.committed || bound !== null });
  }
  if (sentCount > 1 && sentCommitted) found.repeated.push({ event: 'envelope.sent' });
  const strict = found.sent?.everySigningBound === true;
  for (const [recipientId, { count, committed }] of outcomes) {
    if (count > 1 && (committed || strict)) found.repeated.push({ event: 'recipient', recipientId });
  }
  return found;
}
