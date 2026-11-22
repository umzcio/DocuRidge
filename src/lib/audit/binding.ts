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
 *    their adopted signature and initials (image and typed text).
 *  - `envelope.sent`: `documents` (each item's canonical copy, recorded
 *    since 2026-10-24) and `binding`, which says that every signing and skip
 *    of this envelope carries `bound`.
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

/** `bound`, as a `recipient.signed` or `recipient.skipped_by_condition` event carries it. */
export interface SigningBinding {
  v: typeof SIGNING_BINDING_VERSION;
  signer: string;
  /** The recipient's `signedAt`; absent on a skip. */
  signedAt?: string;
  content: string;
}

export function signingBinding(args: {
  name: string; email: string; signedAt?: Date | null;
  fields: readonly StampedField[]; signatures: readonly StampedSignature[];
}): SigningBinding {
  return {
    v: SIGNING_BINDING_VERSION,
    signer: signerIdentityDigest(args.name, args.email),
    ...(args.signedAt ? { signedAt: args.signedAt.toISOString() } : {}),
    content: stampedContentDigest(args.fields, args.signatures),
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
  return {
    v: SIGNING_BINDING_VERSION,
    signer: b.signer,
    ...(typeof b.signedAt === 'string' ? { signedAt: b.signedAt } : {}),
    content: b.content,
  };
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
}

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
  // `truncated` is set where an event's data is cut to fit (chain-budget.ts
  // `boundEventData`), and is part of what was signed.
  if (d.truncated === true) {
    return { documents: null, everySigningBound: d.binding === ENVELOPE_BINDING_VERSION, unreadable: d.binding !== undefined && d.binding !== ENVELOPE_BINDING_VERSION };
  }
  // Documents were recorded before `binding` was; an event with `binding` always lists them.
  if (d.binding === ENVELOPE_BINDING_VERSION && documents === null) unreadable = true;
  return { documents, everySigningBound: d.binding === ENVELOPE_BINDING_VERSION, unreadable };
}

/** The events a reader needs out of a chain to check a seal against it. */
export interface ChainBindings {
  sent: SentBinding | null;
  /** Per recipient id, the binding of their last `recipient.signed`: null for one recorded before bindings. */
  signed: Map<string, SigningBinding | 'unreadable' | null>;
  /** Per recipient id, the binding of their last `recipient.skipped_by_condition`. */
  skipped: Map<string, SigningBinding | 'unreadable' | null>;
}

/** Collect them from a chain in order (stored rows or a manifest's events). */
export function chainBindings(
  events: Iterable<{ type: string; actorRecipientId: string | null; data: unknown }>,
): ChainBindings {
  const found: ChainBindings = { sent: null, signed: new Map(), skipped: new Map() };
  for (const e of events) {
    if (e.type === 'envelope.sent') found.sent = readSentBinding(e.data);
    else if (e.type === 'recipient.signed' && e.actorRecipientId) found.signed.set(e.actorRecipientId, readSigningBinding(e.data));
    else if (e.type === 'recipient.skipped_by_condition' && e.actorRecipientId) found.skipped.set(e.actorRecipientId, readSigningBinding(e.data));
  }
  return found;
}
