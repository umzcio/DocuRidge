import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { USER_AGENT_MAX_LENGTH } from '../util';
import { DEFAULT_ENVELOPE_MAX_FIELDS } from '../envelopes/field-caps';
import { canonicalJson } from './canonical';
import type { EnvelopeEventType, RecordEnvelopeEventArgs } from './envelope';

/**
 * How large an envelope's audit chain may get, and which events may repeat
 * in it how often.
 *
 * The chain is append-only and every event is hashed and signed, so nothing
 * recorded can be removed later; and sealing reads the whole chain into the
 * app process, copies it into the signed manifest and stores that manifest.
 * A chain anyone could grow at will would therefore make its envelope
 * unsealable for good, and each attempt to seal it would cost the shared
 * process memory in proportion.
 *
 * The rule the bounds follow: evidence is always recorded; only repeats that
 * add none are thinned out. Every event type has one entry in `EVENT_POLICY`
 * saying which of three kinds it is:
 *
 *  - `always`: recorded whenever it happens. Its number is bounded by the
 *    envelope's own shape (fields, recipients, one terminal transition), by
 *    a check made before the act (`precheck`), or by the row it changes.
 *  - `change`: a deliberate change that only exists once recorded, made in
 *    the same transaction as its event. Refused, with nothing written, once
 *    the chain is at the append ceiling or its actor is past the type's own
 *    limit.
 *  - `thinned`: a record of something that happens anyway (a page is shown,
 *    a file is served). The first one per key is always recorded: a key is
 *    one actor and, for a download, one artifact, so no actor can use up
 *    another's record and no artifact another's. A repeat is recorded when
 *    the key's last recorded event is older than a window that starts at
 *    `baseMs` and doubles with every `THIN_STEP` recorded, up to `maxMs`:
 *    never silent for longer than `maxMs`, and whoever reads the chain
 *    knows the actor was last recorded at most one window before any
 *    repeat it does not show.
 *
 * Until the envelope is sealed the chain must also stay sealable, so three
 * thresholds on its length (`seq`, which costs nothing to read) lie under
 * the seal ceiling:
 *
 *   send < append < signer floor < seal
 *
 *  - A draft over the send ceiling is not sent.
 *  - From the append ceiling on, changes are refused and thinned repeats are
 *    left out; firsts are still recorded.
 *  - From the signer floor on, only what a signer needs to finish and what
 *    ends the envelope is recorded (`reserve: true`); a first download or
 *    export by a dashboard user is refused, not served unrecorded.
 *  - `signerReserveEvents` is the most those reserved events can number for
 *    an envelope's fields and recipients; the room between the signer floor
 *    and the seal ceiling is that number at the caps on both, and send
 *    checks it for the envelope at hand. So a signer is never refused, and a
 *    chain built under these rules never reaches the seal ceiling.
 *
 * Bytes follow from counts: every event's request text is cut to a fixed
 * byte length before it is hashed (`clampAuditText`), changes are admitted
 * against the append ceiling in bytes, and every other event's `data` has a
 * small fixed shape, held to `OTHER_EVENT_MAX_BYTES` where events are made
 * storable (`boundEventData`), so the seal ceiling in bytes is the append
 * ceiling in bytes plus the seal ceiling in events at that size each.
 *
 * After the seal nothing depends on the chain's length, so thinned events
 * are no longer held to the thresholds: their windows alone bound them.
 *
 * A chain over the seal ceiling anyway (grown before these rules) fails the
 * seal at once, from one aggregate query, having loaded nothing.
 */
export interface ChainFootprint {
  events: number;
  bytes: number;
}

const MIB = 1024 * 1024;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Most recipients one envelope may have (send, and a correction that adds one). */
export const ENVELOPE_MAX_RECIPIENTS = 100;

/** Reserved events that belong to the envelope, not a field or recipient: `envelope.seal_failed` (SEAL_FAILED_MAX), completion, seal, void or expiry, and slack for appends racing a check made outside the lock. */
const ENVELOPE_LEVEL_RESERVE = 250;
/** Reserved events per recipient row: first view, first unlock, first lockout, consent, signed or declined, skipped, advanced, the invite's mail. */
const RESERVE_PER_RECIPIENT = 8;
/** Reserved events per field: its `recipient.field_filled`, and the first upload if it is an ATTACHMENT field. */
const RESERVE_PER_FIELD = 2;

/**
 * The most events that can still be appended to an envelope with `fields`
 * fields and `recipients` recipient rows once its chain is at the signer
 * floor: from there on only `reserve` types are recorded, each at most once
 * per field, per recipient row or per envelope (rows cannot change hands or
 * be added any more: that takes a change, and changes stop at the append
 * ceiling below).
 */
export function signerReserveEvents(fields: number, recipients: number): number {
  return RESERVE_PER_FIELD * fields + RESERVE_PER_RECIPIENT * recipients + ENVELOPE_LEVEL_RESERVE;
}

const DEFAULT_SEAL_MAX: ChainFootprint = { events: 10_000, bytes: 32 * MIB };

/**
 * The seal ceiling. An operator can raise it (never lower it) with
 * AUDIT_CHAIN_SEAL_MAX_EVENTS / AUDIT_CHAIN_SEAL_MAX_BYTES, which is the way
 * to seal an envelope whose chain is over it without collecting its
 * signatures again: the cost is the app process's memory during that seal,
 * several times the chain's size. Read from `process.env` directly, like the
 * field caps, so it works without a fully validated app env.
 */
export function getChainSealMax(): ChainFootprint {
  const raised = (name: string, floor: number) => {
    const parsed = Number.parseInt(process.env[name] ?? '', 10);
    return Number.isFinite(parsed) && parsed > floor ? parsed : floor;
  };
  return {
    events: raised('AUDIT_CHAIN_SEAL_MAX_EVENTS', DEFAULT_SEAL_MAX.events),
    bytes: raised('AUDIT_CHAIN_SEAL_MAX_BYTES', DEFAULT_SEAL_MAX.bytes),
  };
}

/** From this length on, an unsealed chain records only `reserve` types: the default seal ceiling less the reserve at the caps on fields and recipients. */
export const CHAIN_SIGNER_FLOOR =
  DEFAULT_SEAL_MAX.events - signerReserveEvents(DEFAULT_ENVELOPE_MAX_FIELDS, ENVELOPE_MAX_RECIPIENTS);
/** Room under the signer floor for first downloads and exports by dashboard users once changes have stopped. */
const USER_FIRSTS_ROOM = 500;
/** From here on changes are refused and thinned repeats are left out, while the envelope is unsealed. */
export const CHAIN_APPEND_MAX: ChainFootprint = { events: CHAIN_SIGNER_FLOOR - USER_FIRSTS_ROOM, bytes: 6 * MIB };
/** A draft over this is not sent. */
export const CHAIN_SEND_MAX: ChainFootprint = { events: 3_000, bytes: 4 * MIB };

/** Longest stored User-Agent, `ipAddress`, and `actorEmail` / `actorName` of an event, in UTF-8 bytes. */
export const AUDIT_USER_AGENT_MAX_BYTES = USER_AGENT_MAX_LENGTH;
export const AUDIT_IP_MAX_BYTES = 64;
export const AUDIT_ACTOR_TEXT_MAX_BYTES = 320;

/**
 * What an event costs beyond its free text, as the manifest carries it: two
 * 64-character hashes, a 128-character signature, ids, type, timestamp and
 * JSON punctuation.
 */
export const EVENT_FIXED_BYTES = 512;
/**
 * The most an event that is not a `change` measures: the fixed part, the
 * four clamped texts, and `data`, whose largest shape among those types is
 * an attachment's (a filename of at most 128 characters, a hash, a MIME
 * type, two ids). The few with free text of their own (a decline or void
 * reason, the documents of `envelope.sent`) happen once per envelope and fit
 * the reserve's slack.
 */
export const OTHER_EVENT_MAX_BYTES = 2_560;
/**
 * Types that happen once per envelope and may carry free text of their own
 * (a decline or void reason of up to 2000 characters, the documents of
 * `envelope.sent`): held to ONCE_EVENT_MAX_BYTES each, which the reserve's
 * slack covers eight times over.
 */
const ONCE_PER_ENVELOPE: ReadonlySet<EnvelopeEventType> = new Set<EnvelopeEventType>([
  'envelope.created', 'envelope.sent', 'envelope.deleted', 'envelope.completed', 'envelope.sealed',
  'envelope.voided_by_sender', 'envelope.expired', 'recipient.declined',
]);
export const ONCE_EVENT_MAX_BYTES = 16 * 1024;

/**
 * No stored event is larger than this, whenever it was written: before the
 * clamps existed a User-Agent could be as long as the server's header limit
 * (16 KiB). A chain of at most this many events is therefore under the
 * append ceiling in bytes without being measured.
 */
const ANY_EVENT_MAX_BYTES = 32 * 1024;
const BYTES_UNMEASURED_UP_TO = Math.floor(CHAIN_APPEND_MAX.bytes / ANY_EVENT_MAX_BYTES);

/** The most an event of `type` may measure, fixed part included; null for a change, which is measured against the append ceiling instead (and refused over ANY_EVENT_MAX_BYTES). */
export function eventMaxBytes(type: EnvelopeEventType): number | null {
  if (EVENT_POLICY[type].kind === 'change') return null;
  return ONCE_PER_ENVELOPE.has(type) ? ONCE_EVENT_MAX_BYTES : OTHER_EVENT_MAX_BYTES;
}

/** The longest string anywhere inside a JSON-like value, with the path to it. */
function longestString(value: unknown, path: Array<string | number> = []): { path: Array<string | number>; text: string } | null {
  if (typeof value === 'string') return { path, text: value };
  if (!value || typeof value !== 'object') return null;
  let best: { path: Array<string | number>; text: string } | null = null;
  for (const [key, child] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    const found = longestString(child, [...path, key]);
    if (found && (!best || found.text.length > best.text.length)) best = found;
  }
  return best;
}

/**
 * The event with its `data` held to its type's size (`eventMaxBytes`), which
 * the chain's byte arithmetic rests on. An event that is always recorded or
 * thinned cannot be refused for its size without losing the record that the
 * thing happened, so its data is cut instead: the longest string in it is
 * shortened, again and again, until the event fits, and `truncated: true`
 * says so. No shape recorded today comes near the size; this is what holds
 * if one ever does. Throws only for data that is over the size with no
 * string left to cut, which is a programming error, not input.
 */
export function boundEventData(args: RecordEnvelopeEventArgs): RecordEnvelopeEventArgs {
  const max = eventMaxBytes(args.type);
  if (max === null || !args.data) return args;
  let over = eventTextBytes(args) + EVENT_FIXED_BYTES - max;
  if (over <= 0) return args;
  const data = structuredClone({ ...args.data, truncated: true }) as Record<string, unknown>;
  for (let pass = 0; pass < 64; pass++) {
    over = eventTextBytes({ ...args, data }) + EVENT_FIXED_BYTES - max;
    if (over <= 0) return { ...args, data };
    const longest = longestString(data);
    if (!longest || longest.text.length === 0) break;
    const keep = Math.max(0, Buffer.byteLength(longest.text, 'utf8') - over);
    let holder: Record<string | number, unknown> = data;
    for (const key of longest.path.slice(0, -1)) holder = holder[key] as Record<string | number, unknown>;
    holder[longest.path.at(-1)!] = clampAuditText(longest.text, keep);
  }
  throw new Error(`Audit event ${args.type} carries data too large to record`);
}

/** The measured bytes of one event's free text: the same sum `envelopeChainFootprint` takes in SQL. */
export function eventTextBytes(args: Pick<RecordEnvelopeEventArgs, 'userAgent' | 'actorEmail' | 'actorName' | 'ipAddress' | 'data'>): number {
  const text = (v: string | null | undefined) => (v ? Buffer.byteLength(v, 'utf8') : 0);
  return (
    text(args.userAgent) + text(args.actorEmail) + text(args.actorName) + text(args.ipAddress) +
    (args.data ? Buffer.byteLength(JSON.stringify(args.data), 'utf8') : 0)
  );
}

/**
 * The size of an envelope's stored chain: its event count and the bytes of
 * its events' free text plus a fixed allowance per event. One aggregate
 * query over the envelope's rows; no event is read into this process.
 */
export async function envelopeChainFootprint(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  envelopeId: string,
): Promise<ChainFootprint> {
  const rows = await db.$queryRaw<Array<{ events: number | bigint | null; bytes: number | bigint | null }>>`
    SELECT count(*)::int AS "events",
      coalesce(sum(
        octet_length(coalesce("userAgent", '')) + octet_length(coalesce("actorEmail", ''))
        + octet_length(coalesce("actorName", '')) + octet_length(coalesce("ipAddress", ''))
        + octet_length(coalesce("data"::text, ''))
      ), 0)::float8 AS "bytes"
    FROM "audit_event" WHERE "envelopeId" = ${envelopeId}`;
  const events = Number(rows[0]?.events ?? 0) || 0;
  const text = Number(rows[0]?.bytes ?? 0) || 0;
  return { events, bytes: text + events * EVENT_FIXED_BYTES };
}

/** The envelope's audit chain is over the ceiling for sending or sealing it. */
export class AuditChainTooLargeError extends Error {
  readonly code = 'audit_chain_too_large';
  /** Set by the seal: whether the envelope still awaits completion, so the sender can void it. */
  voidable = true;
  constructor(
    readonly stage: 'send' | 'seal',
    readonly footprint: ChainFootprint,
    readonly max: ChainFootprint,
  ) {
    super(chainTooLargeMessage(max));
    this.name = 'AuditChainTooLargeError';
  }
}

/** Fixed text naming the ceiling, from this process's own numbers. */
export function chainTooLargeMessage(max: ChainFootprint): string {
  return `The envelope's audit trail holds more than ${max.events} events or ${max.bytes} bytes`;
}

async function assertChainWithin(stage: 'send' | 'seal', envelopeId: string, max: ChainFootprint): Promise<void> {
  const footprint = await envelopeChainFootprint(prisma, envelopeId);
  if (footprint.events > max.events || footprint.bytes > max.bytes) {
    throw new AuditChainTooLargeError(stage, footprint, max);
  }
}

/** Refuse to send a draft whose chain is already over the send ceiling: it might not be sealable once signed. */
export function assertChainSendable(envelopeId: string): Promise<void> {
  return assertChainWithin('send', envelopeId, CHAIN_SEND_MAX);
}

/** Refuse to seal a chain over the seal ceiling, before any of it is loaded. */
export function assertChainSealable(envelopeId: string): Promise<void> {
  return assertChainWithin('seal', envelopeId, getChainSealMax());
}

/** An envelope has more fields and recipients than the seal ceiling leaves room for (send). */
export class SignerReserveError extends Error {
  readonly code = 'signer_reserve_exceeded';
  constructor(message: string) {
    super(message);
    this.name = 'SignerReserveError';
  }
}

/**
 * Refuse, at send, an envelope whose signing could not be recorded in full:
 * more recipients than ENVELOPE_MAX_RECIPIENTS, or more fields and
 * recipients together than the room between the signer floor and the seal
 * ceiling (only possible when ENVELOPE_MAX_FIELDS was raised without raising
 * AUDIT_CHAIN_SEAL_MAX_EVENTS with it).
 */
export function assertSignerReserve(fields: number, recipients: number): void {
  if (recipients > ENVELOPE_MAX_RECIPIENTS) {
    throw new SignerReserveError(`An envelope can have at most ${ENVELOPE_MAX_RECIPIENTS} recipients.`);
  }
  if (signerReserveEvents(fields, recipients) > getChainSealMax().events - CHAIN_SIGNER_FLOOR) {
    throw new SignerReserveError(
      'This envelope has more fields and recipients than its audit trail can record the signing of. Use fewer fields, or ask your administrator to raise AUDIT_CHAIN_SEAL_MAX_EVENTS.',
    );
  }
}

/** A change was refused because the envelope's chain is at the append ceiling, or an access because it could not be recorded. Nothing was written. */
export class EnvelopeChainFullError extends Error {
  readonly code = 'audit_chain_full';
  constructor(
    readonly envelopeId: string,
    message = "This document's audit trail is full, so this change cannot be recorded on it. The sender can void it and send a new copy.",
  ) {
    super(message);
    this.name = 'EnvelopeChainFullError';
  }
}

/** Why a first download or export is refused on a chain at the signer floor: it is not served unrecorded. */
const ACCESS_NOT_RECORDABLE_MESSAGE =
  "This document's audit trail is full, so this download cannot be recorded and is not served. It becomes available again once the document is sealed.";

/** An action was refused because its actor has already done it as often as one envelope records. Nothing was written. */
export class EnvelopeEventBudgetError extends Error {
  readonly code = 'audit_event_budget';
  constructor(readonly envelopeId: string, readonly type: EnvelopeEventType, message: string) {
    super(message);
    this.name = 'EnvelopeEventBudgetError';
  }
}

/** The text to show when the chain refused a change (either error above); null for any other error. */
export function chainRefusalMessage(err: unknown): string | null {
  return err instanceof EnvelopeEventBudgetError || err instanceof EnvelopeChainFullError ? err.message : null;
}

type EventWhere = Prisma.AuditEventWhereInput;

/** A thinned type's key: the earlier events a new one is a repeat of. Null: no key applies, so the event is recorded. */
type ThinKey = (args: RecordEnvelopeEventArgs) => EventWhere | null;

export type EventPolicy =
  | {
      kind: 'always';
      /** Recorded even from the signer floor on; counted in `signerReserveEvents`. */
      reserve?: true;
      /** The append ceiling is checked before the act the event records (`assertChainOpenForChange`). */
      precheck?: true;
      /** What bounds the type's number. */
      bound: string;
    }
  | {
      kind: 'change';
      /** A limit of the actor's own, besides the append ceiling. */
      limit?: { max: number; per: 'holder' | 'row'; message: string };
      bound: string;
    }
  | {
      kind: 'thinned';
      key: ThinKey;
      baseMs: number;
      maxMs: number;
      /** Who causes it: a recipient's first per holder is reserved; a user's first is refused or left out from the signer floor on. */
      actor: 'recipient' | 'user' | 'anyone';
      /** A first that cannot be recorded (unsealed chain at the signer floor): refuse the request, or let it go on unrecorded. */
      unrecordable: 'refuse' | 'skip';
      bound: string;
    };

/** Recorded events per window size: the window doubles after every THIN_STEP events of a key. */
export const THIN_STEP = 6;
/** `envelope.seal_failed` events one envelope records at most. */
export const SEAL_FAILED_MAX = 200;
/** Forwards of one envelope in any 24 hours. */
export const FORWARDS_PER_DAY = 20;

const once = (what: string) => `once per ${what}`;
const draftOnly = 'only on a DRAFT, whose chain the send ceiling bounds';

/** The holder of a recipient row: the row and the person it is addressed to (a reassignment or replacement changes the email, not the row). */
const holderKey: ThinKey = (a) =>
  a.actorRecipientId
    ? { actorRecipientId: a.actorRecipientId, ...(a.actorEmail ? { actorEmail: a.actorEmail } : {}) }
    : null;
const userKey: ThinKey = (a) => (a.actorUserId ? { actorUserId: a.actorUserId } : null);
const dataIs = (key: string, value: unknown): EventWhere =>
  ({ data: { path: [key], equals: value as Prisma.InputJsonValue } });

/** One user and one artifact: the sealed file (no data), a named artifact (the certificate), or one item's canonical copy or upload. */
const downloadKey: ThinKey = (a) => {
  if (!a.actorUserId) return null;
  const data = a.data ?? {};
  if (typeof data.artifact === 'string') return { actorUserId: a.actorUserId, ...dataIs('artifact', data.artifact) };
  if (typeof data.itemId === 'string') {
    return {
      actorUserId: a.actorUserId,
      AND: [dataIs('itemId', data.itemId), ...(typeof data.variant === 'string' ? [dataIs('variant', data.variant)] : [])],
    };
  }
  return { actorUserId: a.actorUserId, data: { equals: Prisma.AnyNull } };
};

/**
 * Every envelope event type, and what bounds it. A type cannot be added to
 * `ENVELOPE_EVENT_TYPES` without an entry here (the compiler and
 * chain-budget.test.ts both check), so none is recorded without a decision.
 */
export const EVENT_POLICY: Record<EnvelopeEventType, EventPolicy> = {
  // The envelope's own life: one of each, or one per draft edit.
  'envelope.created': { kind: 'always', bound: once('envelope') },
  'envelope.field_added': { kind: 'always', bound: draftOnly },
  'envelope.field_removed': { kind: 'always', bound: draftOnly },
  'envelope.field_updated': { kind: 'always', bound: draftOnly },
  'envelope.recipient_added': { kind: 'always', bound: draftOnly },
  'envelope.recipient_removed': { kind: 'always', bound: draftOnly },
  'envelope.recipient_updated': { kind: 'always', bound: draftOnly },
  'envelope.deleted': { kind: 'always', bound: 'once: a draft is deleted once' },
  'envelope.sent': { kind: 'always', bound: once('envelope') },
  'envelope.completed': { kind: 'always', reserve: true, bound: once('envelope') },
  'envelope.sealed': { kind: 'always', reserve: true, bound: once('envelope') },
  'envelope.voided_by_sender': { kind: 'always', reserve: true, bound: once('envelope') },
  'envelope.expired': { kind: 'always', reserve: true, bound: once('envelope') },
  'template.public_form_changed': {
    kind: 'always',
    bound: 'an ADMIN publishing, rotating or withdrawing a template\'s public form: always evidence, and a template is never sealed',
  },

  // What a signer does to finish. Never refused, never thinned.
  'recipient.consent_given': { kind: 'always', reserve: true, bound: 'once per holder: written only while the row has no consent' },
  'recipient.field_filled': { kind: 'always', reserve: true, bound: 'once per field: a recipient signs once (ENVELOPE_MAX_FIELDS)' },
  'recipient.signed': { kind: 'always', reserve: true, bound: once('recipient row') },
  'recipient.declined': { kind: 'always', reserve: true, bound: 'once: a decline ends the envelope' },
  'recipient.skipped_by_condition': { kind: 'always', reserve: true, bound: once('recipient row') },
  'envelope.advanced': { kind: 'always', reserve: true, bound: 'once per signing (recipient rows)' },
  'email.sent': {
    kind: 'always',
    reserve: true,
    precheck: true,
    bound: 'one per mail: the invite at send or advance (recipient rows); a reassignment\'s or correction\'s invite (behind that change); a reminder (refused at the append ceiling before it is mailed)',
  },
  'email.failed': { kind: 'always', reserve: true, precheck: true, bound: 'as email.sent: one or the other per mail' },

  // Deliberate changes: refused at the append ceiling, nothing written.
  'envelope.corrected': { kind: 'change', bound: 'append ceiling; a correction that adds a recipient also ENVELOPE_MAX_RECIPIENTS' },
  'comment.added': {
    kind: 'change',
    limit: { max: 50, per: 'holder', message: 'You have reached the comment limit for this document. Contact the sender directly.' },
    bound: 'append ceiling; 50 per holder of a recipient row',
  },
  'recipient.reassigned': {
    kind: 'change',
    limit: { max: 5, per: 'row', message: 'This document has been reassigned as often as it can be. Ask the sender to update the recipient.' },
    bound: 'append ceiling; 5 per recipient row between the sender\'s replacements of it',
  },
  'recipient.attachment_uploaded': {
    kind: 'change',
    bound: 'the first upload per ATTACHMENT field and holder is always recorded (reserved: a required attachment); replacements stop at the append ceiling and at ATTACHMENT_MAX_UPLOADS_PER_FIELD',
  },
  'envelope.forwarded': {
    kind: 'always',
    precheck: true,
    bound: `checked before the share is made and mailed (assertForwardAllowed): ${FORWARDS_PER_DAY} in any 24 hours, and the append ceiling while unsealed`,
  },

  // Records of something that happens anyway: first per key always, repeats by widening window.
  'recipient.opened': {
    kind: 'thinned', key: holderKey, baseMs: HOUR, maxMs: 7 * DAY, actor: 'recipient', unrecordable: 'skip',
    bound: 'first per holder (reserved); repeats one per hour, widening to one per 7 days',
  },
  'recipient.access_code_unlocked': {
    kind: 'thinned', key: holderKey, baseMs: HOUR, maxMs: 7 * DAY, actor: 'recipient', unrecordable: 'skip',
    bound: 'first per holder (reserved); repeats one per hour, widening to one per 7 days',
  },
  'recipient.access_code_locked': {
    // Shorter than the shortest lockout (15 minutes), so the lockouts of an
    // ordinary run of wrong guesses are all recorded.
    kind: 'thinned', key: holderKey, baseMs: 10 * MINUTE, maxMs: 7 * DAY, actor: 'recipient', unrecordable: 'skip',
    bound: 'first per holder (reserved); the lockout spaces the rest (15 minutes doubling to a day), thinned from one per 10 minutes to one per 7 days',
  },
  'envelope.viewed_by_sender': {
    kind: 'thinned', key: userKey, baseMs: HOUR, maxMs: DAY, actor: 'user', unrecordable: 'skip',
    bound: 'first per user; repeats one per hour, widening to one per day (not recorded anywhere today)',
  },
  'envelope.downloaded': {
    kind: 'thinned', key: downloadKey, baseMs: HOUR, maxMs: DAY, actor: 'user', unrecordable: 'refuse',
    bound: 'first per user and artifact always (refused, not served, if it cannot be recorded); repeats one per hour, widening to one per day',
  },
  'envelope.verified': {
    kind: 'thinned', key: userKey, baseMs: HOUR, maxMs: DAY, actor: 'user', unrecordable: 'refuse',
    bound: 'first per user always (refused if it cannot be recorded); repeats one per hour, widening to one per day',
  },
  'envelope.cloned': {
    // Never refused: cloning is how a sender recovers an envelope whose chain is full.
    kind: 'thinned', key: userKey, baseMs: HOUR, maxMs: DAY, actor: 'user', unrecordable: 'skip',
    bound: 'first per user; repeats one per hour, widening to one per day',
  },
  'envelope.share_viewed': {
    kind: 'thinned',
    key: (a) => (typeof a.data?.shareId === 'string' ? dataIs('shareId', a.data.shareId) : {}),
    baseMs: HOUR, maxMs: DAY, actor: 'anyone', unrecordable: 'skip',
    bound: 'first per share link; repeats one per hour, widening to one per day, until the link expires',
  },
  'envelope.seal_failed': {
    kind: 'always',
    reserve: true,
    bound: `a failure whose cause differs from the last recorded one is always recorded, the same cause again one per hour widening to one per 7 days; ${SEAL_FAILED_MAX} per envelope in all (admitSealFailure)`,
  },
};

type BudgetClient = Pick<Prisma.TransactionClient, '$queryRaw'> & {
  auditEvent: Pick<Prisma.TransactionClient['auditEvent'], 'count' | 'findFirst' | 'aggregate'>;
  recipient: Pick<Prisma.TransactionClient['recipient'], 'count'>;
  sealedDocument: Pick<Prisma.TransactionClient['sealedDocument'], 'findUnique'>;
};

const replacedByTheSender: EventWhere = { type: 'envelope.corrected', ...dataIs('operation', 'replaceRecipient') };

/** The `seq` after which a recipient row's events count: its latest change of hands (`holder`), or the sender's latest replacement of it (`row`). */
async function sinceRebound(tx: BudgetClient, envelopeId: string, recipientId: string, per: 'holder' | 'row'): Promise<EventWhere> {
  const rebound = await tx.auditEvent.findFirst({
    where: {
      envelopeId,
      actorRecipientId: recipientId,
      ...(per === 'holder' ? { OR: [{ type: 'recipient.reassigned' }, replacedByTheSender] } : replacedByTheSender),
    },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  });
  return rebound ? { seq: { gt: rebound.seq } } : {};
}

/** Whether the chain, `events` long, is at the append ceiling for an event of `bytes`. Measures bytes only when the count alone cannot rule it out. */
async function atAppendCeiling(db: Pick<Prisma.TransactionClient, '$queryRaw'>, envelopeId: string, events: number, bytes: number): Promise<boolean> {
  if (events >= CHAIN_APPEND_MAX.events) return true;
  if (events <= BYTES_UNMEASURED_UP_TO) return false;
  const chain = await envelopeChainFootprint(db, envelopeId);
  return chain.bytes + bytes + EVENT_FIXED_BYTES > CHAIN_APPEND_MAX.bytes;
}

async function isSealed(tx: BudgetClient, envelopeId: string): Promise<boolean> {
  return (await tx.sealedDocument.findUnique({ where: { envelopeId }, select: { id: true } })) !== null;
}

async function admitChange(
  tx: BudgetClient,
  policy: Extract<EventPolicy, { kind: 'change' }>,
  args: RecordEnvelopeEventArgs,
  chainEvents: number,
): Promise<boolean> {
  const { envelopeId, type } = args;
  if (policy.limit && args.actorRecipientId) {
    const { limit } = policy;
    const whose: EventWhere = limit.per === 'holder' && args.actorEmail
      ? { actorEmail: args.actorEmail }
      : await sinceRebound(tx, envelopeId, args.actorRecipientId, limit.per);
    const used = await tx.auditEvent.count({ where: { envelopeId, type, actorRecipientId: args.actorRecipientId, ...whose } });
    if (used >= limit.max) throw new EnvelopeEventBudgetError(envelopeId, type, limit.message);
  }
  if (type === 'envelope.corrected' && args.data?.operation === 'addRecipient') {
    // The row is created in this transaction, before its event.
    if ((await tx.recipient.count({ where: { envelopeId } })) > ENVELOPE_MAX_RECIPIENTS) {
      throw new EnvelopeEventBudgetError(envelopeId, type, `An envelope can have at most ${ENVELOPE_MAX_RECIPIENTS} recipients.`);
    }
  }
  // What lets a short chain go unmeasured: no single change is larger than this.
  if (eventTextBytes(args) + EVENT_FIXED_BYTES > ANY_EVENT_MAX_BYTES) {
    throw new EnvelopeChainFullError(envelopeId, 'This change is too large to record in the document\'s audit trail. Shorten the text and try again.');
  }
  if (!(await atAppendCeiling(tx, envelopeId, chainEvents, eventTextBytes(args)))) return true;
  // A signer with a required ATTACHMENT field must be able to finish: the
  // holder's first upload to a field is recorded whatever the chain's size.
  if (type === 'recipient.attachment_uploaded' && args.actorRecipientId && typeof args.data?.fieldId === 'string') {
    const earlier = await tx.auditEvent.count({
      where: {
        envelopeId, type, actorRecipientId: args.actorRecipientId,
        ...dataIs('fieldId', args.data.fieldId),
        ...(await sinceRebound(tx, envelopeId, args.actorRecipientId, 'holder')),
      },
    });
    if (earlier === 0) return true;
  }
  throw new EnvelopeChainFullError(envelopeId);
}

/** The window a key's next repeat must wait out after its last recorded event, given how many it has. */
export function thinWindowMs(recorded: number, baseMs: number, maxMs: number): number {
  const doublings = Math.floor(recorded / THIN_STEP);
  return doublings >= 30 ? maxMs : Math.min(baseMs * 2 ** doublings, maxMs);
}

async function admitThinned(
  tx: BudgetClient,
  policy: Extract<EventPolicy, { kind: 'thinned' }>,
  args: RecordEnvelopeEventArgs,
  chainEvents: number,
  now: Date,
): Promise<boolean> {
  const { envelopeId, type } = args;
  const key = policy.key(args);
  if (!key) return true;
  const where: EventWhere = { envelopeId, type, ...key };
  // Most repeats end here, on the rows of the last base window alone.
  const justNow = await tx.auditEvent.findFirst({
    where: { ...where, createdAt: { gt: new Date(now.getTime() - policy.baseMs) } },
    select: { id: true },
  });
  if (justNow) return false;
  const earlier = await tx.auditEvent.aggregate({ where, _count: { _all: true }, _max: { createdAt: true } });
  const recorded = earlier._count._all;
  const last = earlier._max.createdAt;
  const first = recorded === 0 || !last;
  if (!first && now.getTime() - last.getTime() < thinWindowMs(recorded, policy.baseMs, policy.maxMs)) return false;

  // Below the append ceiling, and after the seal, the window is the only bound.
  if (chainEvents < CHAIN_APPEND_MAX.events || (await isSealed(tx, envelopeId))) return true;
  if (!first) return false;
  if (policy.actor === 'recipient' || chainEvents < CHAIN_SIGNER_FLOOR) return true;
  if (policy.unrecordable === 'refuse') throw new EnvelopeChainFullError(envelopeId, ACCESS_NOT_RECORDABLE_MESSAGE);
  return false;
}

/**
 * `envelope.seal_failed`: the envelope page shows the last recorded
 * failure, so a failure whose cause (the event's data) differs from the last
 * recorded one is always recorded; the same cause again is thinned like any
 * repeat. SEAL_FAILED_MAX in all, which the signer reserve counts.
 */
async function admitSealFailure(tx: BudgetClient, args: RecordEnvelopeEventArgs, now: Date): Promise<boolean> {
  const where: EventWhere = { envelopeId: args.envelopeId, type: args.type };
  const last = await tx.auditEvent.findFirst({ where, orderBy: { seq: 'desc' }, select: { createdAt: true, data: true } });
  if (!last) return true;
  const recorded = await tx.auditEvent.count({ where });
  if (recorded >= SEAL_FAILED_MAX) return false;
  if (canonicalJson(last.data ?? null) !== canonicalJson(args.data ?? null)) return true;
  return now.getTime() - last.createdAt.getTime() >= thinWindowMs(recorded, HOUR, 7 * DAY);
}

/**
 * Whether `args` may be appended to a chain `chainEvents` long, decided
 * under the envelope's chain lock (so the counts cannot move): false for a
 * thinned repeat, which is left out while its request goes on; throws
 * `EnvelopeEventBudgetError` or `EnvelopeChainFullError` for a change, or an
 * access, that is refused instead. `args` is the event as it will be stored
 * (already clamped).
 *
 * Cost, per append: nothing for an `always` type; for a change, one count
 * over the envelope's rows when it has a limit of its own, and the byte sum
 * only on a chain longer than BYTES_UNMEASURED_UP_TO events; for a thinned
 * type, one read of the key's rows in the last base window and, when that
 * finds nothing, one aggregate over the envelope's rows of the type.
 */
export async function admitEnvelopeEvent(
  tx: BudgetClient,
  args: RecordEnvelopeEventArgs,
  chainEvents: number,
  now: Date = new Date(),
): Promise<boolean> {
  if (args.type === 'envelope.seal_failed') return admitSealFailure(tx, args, now);
  const policy = EVENT_POLICY[args.type];
  if (policy.kind === 'always') return true;
  if (policy.kind === 'change') return admitChange(tx, policy, args, chainEvents);
  return admitThinned(tx, policy, args, chainEvents, now);
}

async function chainLength(envelopeId: string): Promise<number> {
  const head = await prisma.auditEvent.findFirst({ where: { envelopeId }, orderBy: { seq: 'desc' }, select: { seq: true } });
  return head?.seq ?? 0;
}

/**
 * Refuse, before it is done, an act whose event is recorded only afterwards
 * (a reminder is mailed first): `EnvelopeChainFullError` when the chain is at
 * the append ceiling. Outside the chain lock, so a few racing requests can
 * each pass; the reserve's slack covers them.
 */
export async function assertChainOpenForChange(envelopeId: string): Promise<void> {
  if (await atAppendCeiling(prisma, envelopeId, await chainLength(envelopeId), OTHER_EVENT_MAX_BYTES)) {
    throw new EnvelopeChainFullError(envelopeId);
  }
}

/**
 * Refuse a forward before its share is created and mailed: at most
 * FORWARDS_PER_DAY in any 24 hours, and, while the envelope has no sealed
 * document yet, none on a chain at the append ceiling.
 */
export async function assertForwardAllowed(envelopeId: string, now: Date = new Date()): Promise<void> {
  const today = await prisma.auditEvent.count({
    where: { envelopeId, type: 'envelope.forwarded', createdAt: { gt: new Date(now.getTime() - DAY) } },
  });
  if (today >= FORWARDS_PER_DAY) {
    throw new EnvelopeEventBudgetError(
      envelopeId,
      'envelope.forwarded',
      `This document has been forwarded ${FORWARDS_PER_DAY} times in the last 24 hours. Try again tomorrow.`,
    );
  }
  if (!(await isSealed(prisma, envelopeId))) await assertChainOpenForChange(envelopeId);
}

/**
 * `value` cut to at most `maxBytes` of UTF-8, on a character boundary. Cut
 * before the text is made storable (which repairs a surrogate pair cut in
 * half, at the same byte length).
 */
export function clampAuditText<T extends string | null | undefined>(value: T, maxBytes: number): T {
  if (typeof value !== 'string') return value;
  // A UTF-16 unit is at most 3 bytes of UTF-8, so no more units than bytes fit.
  let text: string = value.length > maxBytes ? value.slice(0, maxBytes) : value;
  for (let bytes = Buffer.byteLength(text, 'utf8'); bytes > maxBytes; bytes = Buffer.byteLength(text, 'utf8')) {
    text = text.slice(0, text.length - Math.max(1, Math.ceil((bytes - maxBytes) / 3)));
  }
  return text as T;
}
