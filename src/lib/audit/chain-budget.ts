import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { UNKNOWN_CLIENT_ADDRESS, USER_AGENT_MAX_LENGTH, clientAddressBlock } from '../util';
import { getEnv } from '../env';
import { resolveShareViewWindowMs } from '../share/view-policy';
import { cutOnCodePoint } from '../storable-text';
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
 * Once the envelope is settled (sealed, or voided, declined or expired: it
 * will never be signed or sealed again) nothing depends on the chain's
 * length, so thinned events are no longer held to the thresholds: their
 * windows alone bound them, and what a settled chain gains is read back in
 * slices (the audit export). What a sealed envelope gains from its forwards
 * and their share links, the one way anyone outside the organisation can
 * grow it, has a number as well as windows (FORWARDS_MAX and the share
 * caps below), so that a year of it adds a few thousand events, not
 * millions.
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
/**
 * Mails to one recipient row that are recorded once the chain is past the
 * append ceiling: the invite when the envelope advances to it, and three
 * more to issue its signing link again (a reminder, or a resend to every
 * pending signer). A signer whose invite failed, or whose link has expired,
 * needs a new one to finish, so these are part of the reserve.
 */
export const MAILS_RESERVED_PER_RECIPIENT = 4;
/** Reserved events per recipient row: first view, first unlock, first lockout, consent, signed or declined, skipped, advanced, and its reserved mails. */
const RESERVE_PER_RECIPIENT = 7 + MAILS_RESERVED_PER_RECIPIENT;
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
 * several times the chain's size.
 *
 * Read through `getEnv`, the one parser of settings, which refuses a value
 * that is not a whole number or is below the default; the entrypoint loads
 * the environment once before the app starts (src/lib/ops/boot-env.ts), so
 * such a value stops the boot. It is never ignored here either: when the
 * environment does not load and one of these two is set, the error is the
 * caller's. Only where neither is set and no app env is loaded at all (a
 * script, a unit test) does the default apply on its own.
 */
export function getChainSealMax(): ChainFootprint {
  let env: Partial<Record<'AUDIT_CHAIN_SEAL_MAX_EVENTS' | 'AUDIT_CHAIN_SEAL_MAX_BYTES', unknown>>;
  try {
    env = getEnv();
  } catch (err) {
    if (process.env.AUDIT_CHAIN_SEAL_MAX_EVENTS || process.env.AUDIT_CHAIN_SEAL_MAX_BYTES) throw err;
    env = {};
  }
  const raised = (value: unknown, floor: number) => (typeof value === 'number' && value > floor ? value : floor);
  return {
    events: raised(env.AUDIT_CHAIN_SEAL_MAX_EVENTS, DEFAULT_SEAL_MAX.events),
    bytes: raised(env.AUDIT_CHAIN_SEAL_MAX_BYTES, DEFAULT_SEAL_MAX.bytes),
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

/**
 * The most an event of `type` may measure, fixed part included; null for a
 * change, which is measured against the append ceiling instead (and refused
 * over ANY_EVENT_MAX_BYTES). An attachment upload is the exception among
 * changes: a holder's first upload to a field is recorded past the append
 * ceiling, unmeasured, so it is held to the size of the other events the
 * reserve counts.
 */
export function eventMaxBytes(type: EnvelopeEventType): number | null {
  if (type === 'recipient.attachment_uploaded') return OTHER_EVENT_MAX_BYTES;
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

/** The one text for an envelope over ENVELOPE_MAX_RECIPIENTS, wherever recipients are added. */
export const TOO_MANY_RECIPIENTS_MESSAGE = `An envelope can have at most ${ENVELOPE_MAX_RECIPIENTS} recipients.`;

/**
 * Refuse a recipient count over ENVELOPE_MAX_RECIPIENTS. Checked wherever
 * recipients enter an envelope (the builder's `addRecipient`, saving and
 * using a template, a correction that adds one) and again at send.
 */
export function assertRecipientCount(recipients: number): void {
  if (recipients > ENVELOPE_MAX_RECIPIENTS) throw new SignerReserveError(TOO_MANY_RECIPIENTS_MESSAGE);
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
  assertRecipientCount(recipients);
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

/**
 * Why a first download or export is refused on a chain at the signer floor:
 * it is not served unrecorded. Only an envelope still out for signature or
 * awaiting its seal refuses one, and each of those can still settle.
 */
const ACCESS_NOT_RECORDABLE_MESSAGE =
  "This document's audit trail is full, so this download cannot be recorded and is not served. It becomes available again once the document is no longer out for signature: when it is sealed, or voided, declined or expired.";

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

/** What the chain decides about an event: left out (false), recorded as it is (true), or recorded with `data` added to its own. */
export type Admission = boolean | { data: Record<string, unknown> };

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
      /** How many of the type one envelope takes in any 24 hours. */
      perDay?: { max: number; message: string };
      /** How many of the type one envelope takes in all. */
      total?: { max: number; message: string };
      /**
       * A change of the type that `perDay` and `total` do not refuse, though
       * it counts toward them: one that undoes a change they admitted (a
       * withdrawal), so that it is never refused and their bound at most
       * doubles. The caller must make it possible only after such a change.
       */
      undoes?: (args: RecordEnvelopeEventArgs) => boolean;
      /** Not held to the append ceiling once the envelope is sealed: nothing depends on the chain's length any more. */
      sealedExempt?: true;
      bound: string;
    }
  | {
      kind: 'thinned';
      key: ThinKey;
      baseMs: number | (() => number);
      maxMs: number;

      /** Who causes it: a recipient's first per holder is reserved; a user's first is refused or left out from the signer floor on. */
      actor: 'recipient' | 'user' | 'anyone';
      /** A first that cannot be recorded (unsealed chain at the signer floor): refuse the request, or let it go on unrecorded. */
      unrecordable: 'refuse' | 'skip';
      /**
       * The type that withdraws a recorded event of this one, with the key
       * that finds it for an event of this type: once the key's last
       * recorded event is followed by one, the next is recorded as a first
       * is (or refused), never thinned as a repeat of the event withdrawn.
       */
      correctedBy?: { type: EnvelopeEventType; key: ThinKey };
      bound: string;
    };

/** Recorded events per window size: the window doubles after every THIN_STEP events of a key. */
export const THIN_STEP = 6;
/** `envelope.seal_failed` events one envelope records at most. */
export const SEAL_FAILED_MAX = 200;
/** Forwards of one envelope in any 24 hours. */
export const FORWARDS_PER_DAY = 20;
/** Changes to one template's public form in any 24 hours (publishing, rotating and withdrawing it all count). */
export const PUBLIC_FORM_CHANGES_PER_DAY = 20;
/** Changes to one template's public form in all. */
export const PUBLIC_FORM_CHANGES_MAX = 500;
/**
 * Forwards of one envelope in all. Each makes a share link whose uses the
 * chain records for the link's life (up to a year), sealed or not, so the
 * number of links is what bounds what a completed envelope's chain can gain
 * from outside: a link's mail goes to up to 25 people, so this is 2,500
 * addresses' worth.
 */
export const FORWARDS_MAX = 100;
/** Times a forward whose mail failed may be tried again on its own share, which does not count as another forward. */
export const FORWARD_RETRIES = 5;
/** How long after a forward a retry of the same addresses reuses its share. */
export const FORWARD_RETRY_WINDOW_MS = 30 * MINUTE;
/** Times in any 24 hours a sender may resend the signing links of all pending signers of one envelope. */
export const BULK_RESENDS_PER_DAY = 3;
/** Distinct addresses whose first view of one share link is always recorded, over the link's life: four times the 25 people a link is mailed to at most. */
export const SHARE_ADDRESSES_RECORDED = 100;
/**
 * Over all of one envelope's share links, for views and for downloads each:
 * first uses from a new address recorded as such (ten links at their own
 * hundred; past it a new address takes the marked one-a-window path), and
 * repeats recorded (every use not marked `newAddress`: a link's window
 * views and its marked views past its addresses). With FORWARDS_MAX links,
 * whose first use each is always recorded, this is what bounds the share
 * events of one envelope however long its links live: 2 x (1,000 + 1,000 +
 * 100).
 */
export const SHARE_ADDRESSES_RECORDED_PER_ENVELOPE = 1_000;
export const SHARE_REPEATS_RECORDED_PER_ENVELOPE = 1_000;
/** Failed mails to one recipient row, in any 24 hours, after which a resend to all pending signers is refused until mail works again. */
export const BULK_RESEND_FAILED_PER_DAY = 10;

const once = (what: string) => `once per ${what}`;
const draftOnly = 'only on a DRAFT, whose chain the send ceiling bounds';

/** The holder of a recipient row: the row and the person it is addressed to (a reassignment or replacement changes the email, not the row). */
const holderKey: ThinKey = (a) =>
  a.actorRecipientId
    ? { actorRecipientId: a.actorRecipientId, ...(a.actorEmail ? { actorEmail: a.actorEmail } : {}) }
    : null;
const userKey: ThinKey = (a) => (a.actorUserId ? { actorUserId: a.actorUserId } : null);
const shareKey: ThinKey = (a) => (typeof a.data?.shareId === 'string' ? dataIs('shareId', a.data.shareId) : {});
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
 * The `envelope.download_not_served` events that withdraw a download: the
 * same user and artifact, which the correction names as the download did,
 * except the sealed file's (whose download has no data), which it names
 * `artifact: 'sealed'` (documents/serve.ts).
 */
const notServedKey: ThinKey = (a) => downloadKey({ ...a, data: a.data ?? { artifact: 'sealed' } });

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
    // A template is never sealed, so nothing else would ever bound its
    // chain, and the envelope page once read a template's chain whole.
    kind: 'change',
    perDay: {
      max: PUBLIC_FORM_CHANGES_PER_DAY,
      message: `This template's public form has been changed ${PUBLIC_FORM_CHANGES_PER_DAY} times in the last 24 hours. Try again tomorrow.`,
    },
    total: {
      max: PUBLIC_FORM_CHANGES_MAX,
      message: `This template's public form has been changed ${PUBLIC_FORM_CHANGES_MAX} times, as often as one template's can be. Make a new template from a document to publish another form.`,
    },
    // Withdrawing a live form is never refused: the action records one only while the form is live.
    undoes: (args) => args.data?.enabled === false,
    bound: `publishing, rotating or withdrawing a template's public form, recorded in the transaction that makes the change: ${PUBLIC_FORM_CHANGES_PER_DAY} in any 24 hours and ${PUBLIC_FORM_CHANGES_MAX} in all, counted under the chain lock, withdrawals of a live form past both (one per publication at most), and the append ceiling`,
  },
  // Never refused: turning a leaked link off must not depend on the chain's
  // room. Shares exist only on COMPLETED envelopes, whose signers are done.
  'envelope.share_revoked': {
    kind: 'always',
    bound: `once per share link: written in the transaction that sets its revokedAt, only while it has none; ${FORWARDS_MAX} links per envelope at most (share/revoke.ts)`,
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
    bound: `one per mail: the invite at send or advance (recipient rows); a reassignment's or correction's invite (behind that change); a reminder or a resend to all pending signers, checked before it is mailed (assertReinviteAllowed, assertBulkResendAllowed): any number below the append ceiling, ${MAILS_RESERVED_PER_RECIPIENT} per recipient row above it (reserved), ${BULK_RESENDS_PER_DAY} resends to all a day and ${BULK_RESEND_FAILED_PER_DAY} failed ones per row; one per forward attempt that could not mail someone (${FORWARDS_PER_DAY} forwards a day and ${FORWARDS_MAX} in all, ${FORWARD_RETRIES} retries each)`,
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
    kind: 'change',
    perDay: { max: FORWARDS_PER_DAY, message: `This document has been forwarded ${FORWARDS_PER_DAY} times in the last 24 hours. Try again tomorrow.` },
    total: {
      max: FORWARDS_MAX,
      message: `This document has been forwarded ${FORWARDS_MAX} times, as often as one document can be. Download the sealed PDF and send it directly instead.`,
    },
    sealedExempt: true,
    bound: `recorded with the share it creates, before the share is mailed: ${FORWARDS_PER_DAY} in any 24 hours and ${FORWARDS_MAX} in all, counted under the chain lock, and the append ceiling while unsealed`,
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
    // A download the chain then says was not served is no record of the
    // user having the file: the next one is recorded (or refused) as a
    // first, so a file served after a correction is never served unrecorded
    // as a "repeat" of a download that did not happen.
    kind: 'thinned', key: downloadKey, baseMs: HOUR, maxMs: DAY, actor: 'user', unrecordable: 'refuse',
    correctedBy: { type: 'envelope.download_not_served', key: notServedKey },
    bound: 'first per user and artifact always (refused, not served, if it cannot be recorded); repeats one per hour, widening to one per day; and one more after each recorded envelope.download_not_served of that user and artifact, which are thinned themselves',
  },
  'envelope.download_not_served': {
    // The follow-up to a recorded download that this server then failed to
    // serve (the read gate was busy, or the file went between the check and
    // the read). The caller (documents/serve.ts) appends it only when that
    // request's own `envelope.downloaded` was appended, and never for a
    // request the client aborted, so there is at most one per recorded
    // download; and it carries the download's artifact (`artifact: 'sealed'`
    // for the sealed file, whose download has no data), so this key finds
    // the user's earlier ones and thins them by the same windows.
    kind: 'thinned', key: downloadKey, baseMs: HOUR, maxMs: DAY, actor: 'user', unrecordable: 'skip',
    bound: 'at most one per recorded envelope.downloaded, and thinned like it: first per user and artifact, repeats one per hour, widening to one per day',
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
    // A rule of its own (`admitShareView`), which is the only one: the page
    // offers every view. Per link the chain records
    //   - the link's first view of all;
    //   - the first view from each distinct address, for the first
    //     SHARE_ADDRESSES_RECORDED addresses the link ever sees (and while
    //     the envelope's links have seen fewer than
    //     SHARE_ADDRESSES_RECORDED_PER_ENVELOPE between them);
    //   - a view in every window in which the link is viewed at all, the
    //     window starting at SHARE_VIEW_AUDIT_WINDOW_MINUTES and doubling
    //     with every THIN_STEP recorded, up to a day, as other thinned
    //     types' windows do;
    //   - past those addresses, one view per window (widening the same way)
    //     from an address beyond them, marked `beyondAddressCap`.
    // A link is mailed to at most 25 people, and nothing identifies an
    // unauthenticated viewer but the address (which the event stores in any
    // case; an IPv6 address counts as its /64), so under the cap no viewer can keep another's first view off
    // the chain: only by spending all hundred addresses, which the chain
    // then shows, and even then the link is never silent for longer than a
    // day and new viewers still leave a marked view every window. An address
    // counts only when it is one the proxy vouches for (`getClientIp`);
    // otherwise the link's window alone applies. The repeats (every view not
    // marked `newAddress`) of all the envelope's links together stop at
    // SHARE_REPEATS_RECORDED_PER_ENVELOPE. So however long its links live
    // and however they are used, one envelope stores at most FORWARDS_MAX
    // firsts of a link, SHARE_ADDRESSES_RECORDED_PER_ENVELOPE firsts of an
    // address and SHARE_REPEATS_RECORDED_PER_ENVELOPE repeats of these.
    kind: 'thinned',
    key: shareKey,
    baseMs: resolveShareViewWindowMs, maxMs: DAY, actor: 'anyone', unrecordable: 'skip',
    bound: `per share link: its first view, the first view from each of its first ${SHARE_ADDRESSES_RECORDED} distinct addresses, one view per window (SHARE_VIEW_AUDIT_WINDOW_MINUTES, an hour, widening to a day) while it is viewed, and past those addresses one marked view per such window from a new one; per envelope, ${SHARE_ADDRESSES_RECORDED_PER_ENVELOPE} first views of an address and ${SHARE_REPEATS_RECORDED_PER_ENVELOPE} other views over all its links (admitShareView)`,
  },
  'envelope.share_downloaded': {
    // The sealed PDF served through a share link (share/access.ts), which
    // needs no view of the page first. The views' rule (`admitShareView`),
    // counted apart from the views: per link, its first download, the first
    // download from each of its first SHARE_ADDRESSES_RECORDED address
    // blocks, a download in every window (widening to a day) in which it is
    // downloaded at all, and past those addresses one marked download a
    // window from a new one; per envelope, the views' two numbers again. Apart, so
    // that a holder's views of the page (theirs or anyone's) never keep a
    // download off the chain, and a download is told from a view. Never
    // refused: the holder has the link, and the file with it. Stored per
    // link: what its views store, once more.
    kind: 'thinned',
    key: shareKey,
    baseMs: resolveShareViewWindowMs, maxMs: DAY, actor: 'anyone', unrecordable: 'skip',
    bound: `per share link, as its views and counted apart from them: its first download, the first download from each of its first ${SHARE_ADDRESSES_RECORDED} distinct addresses, one download per window (an hour, widening to a day) while it is downloaded, and past those addresses one marked download per such window from a new one; per envelope, ${SHARE_ADDRESSES_RECORDED_PER_ENVELOPE} first downloads of an address and ${SHARE_REPEATS_RECORDED_PER_ENVELOPE} other downloads over all its links (admitShareView)`,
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
  envelope: Pick<Prisma.TransactionClient['envelope'], 'findUnique'>;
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

async function isSealed(tx: Pick<BudgetClient, 'sealedDocument'>, envelopeId: string): Promise<boolean> {
  return (await tx.sealedDocument.findUnique({ where: { envelopeId }, select: { id: true } })) !== null;
}

/** Statuses an envelope never leaves for one that awaits signatures (a void, decline or expiry is final). */
const ENDED_STATUSES: ReadonlySet<string> = new Set(['VOIDED', 'DECLINED', 'EXPIRED']);

/**
 * Whether the envelope no longer awaits signatures or a seal: it is sealed,
 * or it was voided, declined or expired, none of which is ever undone.
 * Nothing will be sealed from its chain any more, so the room kept for
 * signers and the seal is no longer needed. A COMPLETED envelope whose seal
 * has not been stored still awaits it (a retry), so it is not settled.
 */
export async function isChainSettled(db: Pick<BudgetClient, 'sealedDocument' | 'envelope'>, envelopeId: string): Promise<boolean> {
  const envelope = await db.envelope.findUnique({ where: { id: envelopeId }, select: { status: true } });
  if (envelope && ENDED_STATUSES.has(envelope.status)) return true;
  return isSealed(db, envelopeId);
}

async function admitChange(
  tx: BudgetClient,
  policy: Extract<EventPolicy, { kind: 'change' }>,
  args: RecordEnvelopeEventArgs,
  chainEvents: number,
  now: Date,
): Promise<boolean> {
  const { envelopeId, type } = args;
  const limited = !policy.undoes?.(args);
  // The number for all time first: once it is spent, "try again tomorrow" would not be true.
  if (policy.total && limited) {
    const all = await tx.auditEvent.count({ where: { envelopeId, type } });
    if (all >= policy.total.max) throw new EnvelopeEventBudgetError(envelopeId, type, policy.total.message);
  }
  if (policy.perDay && limited) {
    const today = await tx.auditEvent.count({ where: { envelopeId, type, createdAt: { gt: new Date(now.getTime() - DAY) } } });
    if (today >= policy.perDay.max) throw new EnvelopeEventBudgetError(envelopeId, type, policy.perDay.message);
  }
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
      throw new EnvelopeEventBudgetError(envelopeId, type, TOO_MANY_RECIPIENTS_MESSAGE);
    }
  }
  // What lets a short chain go unmeasured: no single change is larger than this.
  if (eventTextBytes(args) + EVENT_FIXED_BYTES > ANY_EVENT_MAX_BYTES) {
    throw new EnvelopeChainFullError(envelopeId, 'This change is too large to record in the document\'s audit trail. Shorten the text and try again.');
  }
  if (!(await atAppendCeiling(tx, envelopeId, chainEvents, eventTextBytes(args)))) return true;
  if (policy.sealedExempt && (await isSealed(tx, envelopeId))) return true;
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
  if (policy.correctedBy && (await withdrawnSinceLast(tx, where, policy.correctedBy, args))) {
    return underThresholds(tx, policy, args, chainEvents, true);
  }
  const baseMs = typeof policy.baseMs === 'function' ? policy.baseMs() : policy.baseMs;
  const maxMs = Math.max(policy.maxMs, baseMs);
  const lastBase = { createdAt: { gt: new Date(now.getTime() - baseMs) } };
  // Most repeats end here, on the rows of the last base window alone.
  const justNow = await tx.auditEvent.findFirst({ where: { ...where, ...lastBase }, select: { id: true } });
  if (justNow) return false;
  const earlier = await tx.auditEvent.aggregate({ where, _count: { _all: true }, _max: { createdAt: true } });
  const recorded = earlier._count._all;
  const last = earlier._max.createdAt;
  const first = recorded === 0 || !last;
  if (!first && now.getTime() - last.getTime() < thinWindowMs(recorded, baseMs, maxMs)) return false;
  return underThresholds(tx, policy, args, chainEvents, first);
}

/**
 * Whether the key's last recorded event (`where`) has been withdrawn since:
 * an event of `correctedBy.type` for the same key follows it. Two reads of
 * the key's rows, for the types that can be withdrawn only.
 */
async function withdrawnSinceLast(
  tx: BudgetClient,
  where: EventWhere,
  correctedBy: NonNullable<Extract<EventPolicy, { kind: 'thinned' }>['correctedBy']>,
  args: RecordEnvelopeEventArgs,
): Promise<boolean> {
  const correctionKey = correctedBy.key(args);
  if (!correctionKey) return false;
  const last = await tx.auditEvent.findFirst({ where, orderBy: { seq: 'desc' }, select: { seq: true } });
  if (!last) return false;
  const correction = await tx.auditEvent.findFirst({
    where: { envelopeId: args.envelopeId, type: correctedBy.type, ...correctionKey, seq: { gt: last.seq } },
    select: { id: true },
  });
  return correction !== null;
}

/**
 * The thresholds of an unsettled chain, for a thinned event its window has
 * let through. Below the append ceiling, and once the envelope is settled
 * (`isChainSettled`), the window is the only bound; from the ceiling on
 * repeats are left out, and from the signer floor on so is a first that is
 * not a signer's (or it is refused).
 */
async function underThresholds(
  tx: BudgetClient,
  policy: Extract<EventPolicy, { kind: 'thinned' }>,
  args: RecordEnvelopeEventArgs,
  chainEvents: number,
  first: boolean,
): Promise<boolean> {
  if (chainEvents < CHAIN_APPEND_MAX.events || (await isChainSettled(tx, args.envelopeId))) return true;
  if (!first) return false;
  if (policy.actor === 'recipient' || chainEvents < CHAIN_SIGNER_FLOOR) return true;
  if (policy.unrecordable === 'refuse') throw new EnvelopeChainFullError(args.envelopeId, ACCESS_NOT_RECORDABLE_MESSAGE);
  return false;
}

/**
 * `envelope.share_viewed`, and `envelope.share_downloaded` by the same rule
 * over its own events (see their entries in EVENT_POLICY for what is
 * recorded and why). Returns what to add to the event's data when it is
 * recorded: `viewer` (the address's block) with `newAddress` for a block's
 * first view, or with `beyondAddressCap` for a new block past the link's
 * hundred (or the envelope's thousand).
 *
 * Cost: one or two reads of the link's rows by address or by window; for a
 * new address two counts of first views (the link's, the envelope's); and
 * once a base window has passed, two counts of the link's rows (for its
 * widened window) and two of the envelope's (for its repeats).
 */
async function admitShareView(
  tx: BudgetClient,
  policy: Extract<EventPolicy, { kind: 'thinned' }>,
  args: RecordEnvelopeEventArgs,
  chainEvents: number,
  now: Date,
): Promise<Admission> {
  const { envelopeId, type } = args;
  const link: EventWhere = shareKey(args) ?? {};
  const baseMs = typeof policy.baseMs === 'function' ? policy.baseMs() : policy.baseMs;
  const maxMs = Math.max(policy.maxMs, baseMs);
  const since = (ms: number): EventWhere => ({ createdAt: { gt: new Date(now.getTime() - ms) } });
  const seen = (extra: EventWhere) => tx.auditEvent.findFirst({ where: { envelopeId, type, AND: [link, extra] }, select: { id: true } });
  /** This type's events on the link (or, with `scope` {}, on all the envelope's links) that `extra` picks out. */
  const count = (extra: EventWhere, scope: EventWhere = link) => tx.auditEvent.count({ where: { envelopeId, type, AND: [scope, extra] } });
  const newAddress = dataIs('newAddress', true);
  /** Whether a repeat of the kind `extra` picks out is due on the link: none in the base window, nor in the window its `recorded` ones have widened it to. */
  const repeatDue = async (extra: EventWhere, recorded: () => Promise<number>) => {
    // Most repeats end here, on the rows of the last base window alone.
    if (await seen({ ...extra, ...since(baseMs) })) return false;
    const window = thinWindowMs(await recorded(), baseMs, maxMs);
    return !(window > baseMs && (await seen({ ...extra, ...since(window) })));
  };
  /** Whether the envelope's links have room for another repeat of this type (every event not marked `newAddress`). */
  const repeatsLeft = async () => (await count({}, {})) - (await count(newAddress, {})) < SHARE_REPEATS_RECORDED_PER_ENVELOPE;

  // An address the proxy does not vouch for says nothing about who is viewing.
  // One that it does counts as its block (`clientAddressBlock`): an IPv6
  // address as its /64, or one host with a /64 to itself would be a hundred
  // viewers. The event keeps the full address; the block goes in its data.
  const viewer = args.ipAddress && args.ipAddress !== UNKNOWN_CLIENT_ADDRESS ? clientAddressBlock(args.ipAddress) : null;
  if (viewer && !(await seen(dataIs('viewer', viewer)))) {
    if ((await count(newAddress)) < SHARE_ADDRESSES_RECORDED && (await count(newAddress, {})) < SHARE_ADDRESSES_RECORDED_PER_ENVELOPE) {
      return (await underThresholds(tx, policy, args, chainEvents, true)) ? { data: { viewer, newAddress: true } } : false;
    }
    // Past the cap: new addresses share one marked view a window, apart
    // from the link's own, the window widening with the marks recorded.
    // A link's first use of all is always offered, even here (past the envelope's thousand).
    const beyond = dataIs('beyondAddressCap', true);
    const due = (await repeatDue(beyond, () => count(beyond))) && (await repeatsLeft());
    const linkFirst = !due && !(await seen({}));
    if (!due && !linkFirst) return false;
    return (await underThresholds(tx, policy, args, chainEvents, linkFirst)) ? { data: { viewer, beyondAddressCap: true } } : false;
  }
  // A known address, or none to go by: one view of the link per window,
  // widening with the link's recorded repeats as every other thinned
  // type's does. The link's first view of all is a first, whatever is known
  // of its viewer, and always offered (one per link: FORWARDS_MAX).
  if (await seen(since(baseMs))) return false;
  if (!(await seen({}))) return underThresholds(tx, policy, args, chainEvents, true);
  const linkRepeats = async () => (await count({})) - (await count(newAddress));
  // The envelope's number first: once it is spent, nothing of the link need be counted.
  if (!(await repeatsLeft()) || !(await repeatDue({}, linkRepeats))) return false;
  return underThresholds(tx, policy, args, chainEvents, false);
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
 * thinned repeat, which is left out while its request goes on; `{ data }`
 * for an event recorded with a mark added to its data; throws
 * `EnvelopeEventBudgetError` or `EnvelopeChainFullError` for a change, or an
 * access, that is refused instead. `args` is the event as it will be stored
 * (already clamped).
 *
 * Cost, per append: nothing for an `always` type; for a change, one count
 * over the envelope's rows when it has a limit of its own, and the byte sum
 * only on a chain longer than BYTES_UNMEASURED_UP_TO events; for a thinned
 * type, one read of the key's rows in the last base window and, when that
 * finds nothing, one aggregate over the envelope's rows of the type (and,
 * for a type that can be withdrawn, two reads of the key's rows first).
 */
export async function admitEnvelopeEvent(
  tx: BudgetClient,
  args: RecordEnvelopeEventArgs,
  chainEvents: number,
  now: Date = new Date(),
): Promise<Admission> {
  if (args.type === 'envelope.seal_failed') return admitSealFailure(tx, args, now);
  const policy = EVENT_POLICY[args.type];
  if (policy.kind === 'always') return true;
  if (policy.kind === 'change') return admitChange(tx, policy, args, chainEvents, now);
  if (args.type === 'envelope.share_viewed' || args.type === 'envelope.share_downloaded') {
    return admitShareView(tx, policy, args, chainEvents, now);
  }
  return admitThinned(tx, policy, args, chainEvents, now);
}

async function chainLength(envelopeId: string): Promise<number> {
  const head = await prisma.auditEvent.findFirst({ where: { envelopeId }, orderBy: { seq: 'desc' }, select: { seq: true } });
  return head?.seq ?? 0;
}

/**
 * The text the chain would refuse `args` with now, or null when it would
 * take it or leave it out: the decision `admitEnvelopeEvent` makes under the
 * chain lock, made here outside it and writing nothing. For a request that
 * would otherwise spend seconds before an append it can already know is
 * refused (the audit export verifies the whole chain first). The append
 * still decides: a chain that moved in between can refuse it after all.
 * Cost: what the append's admission costs, plus a read of the chain's head.
 */
export async function envelopeEventRefusal(args: RecordEnvelopeEventArgs): Promise<string | null> {
  try {
    await admitEnvelopeEvent(prisma, args, await chainLength(args.envelopeId));
    return null;
  } catch (err) {
    const refused = chainRefusalMessage(err);
    if (refused !== null) return refused;
    throw err;
  }
}

const MAIL_TYPES: EventWhere = { type: { in: ['email.sent', 'email.failed'] } };

/** Mails to the recipient row recorded past the append ceiling: what its reserve is spent on. */
function reservedMailsUsed(envelopeId: string, recipientId: string): Promise<number> {
  return prisma.auditEvent.count({
    where: { envelopeId, actorRecipientId: recipientId, ...MAIL_TYPES, seq: { gt: CHAIN_APPEND_MAX.events } },
  });
}

const REINVITES_SPENT_MESSAGE =
  "This document's audit trail is full, and this signer's link has been sent again as often as it can still record. The signer can use the latest link; otherwise void the document and send a new copy.";

/**
 * Refuse, before it is mailed, a signing link issued again to one pending
 * recipient (a reminder): its `email.sent` or `email.failed` is recorded
 * only afterwards, and a mail that could not be recorded is not sent.
 *
 * Below the append ceiling (in events: a mail's event is small, so the byte
 * ceiling, which is for changes, does not apply) it is always allowed. From
 * the ceiling on, each recipient row has MAILS_RESERVED_PER_RECIPIENT mails
 * in the signer reserve, so a signer whose invite failed or whose link
 * expired can still be sent one; past those: `EnvelopeChainFullError`.
 *
 * Outside the chain lock, so a few racing requests can each pass; the
 * reserve's slack covers them.
 */
export async function assertReinviteAllowed(envelopeId: string, recipientId: string): Promise<void> {
  if ((await chainLength(envelopeId)) < CHAIN_APPEND_MAX.events) return;
  if ((await reservedMailsUsed(envelopeId, recipientId)) >= MAILS_RESERVED_PER_RECIPIENT) {
    throw new EnvelopeChainFullError(envelopeId, REINVITES_SPENT_MESSAGE);
  }
}

/** What a caller of `assertBulkResendAllowed` may do. */
export interface BulkResendGrant {
  /** The pending recipients that may be mailed: all of those asked for below the append ceiling; above it, those with a reserved mail left. */
  recipientIds: string[];
  /** To spread into the `data` of every `email.sent` / `email.failed` the resend records: how its uses are counted. */
  eventData: { bulkResend: true };
}

/**
 * Check, before anyone is mailed, a resend of the signing links of all
 * pending signers of one envelope (`recipientIds`: the pending recipient
 * rows it would mail). Each mail is recorded as one `email.sent` or
 * `email.failed` naming its row as `actorRecipientId`, with `eventData`
 * spread into its `data`.
 *
 *  - At most BULK_RESENDS_PER_DAY uses per envelope in any 24 hours, counted
 *    from the mails that were sent and carry `eventData` (a failed mail is
 *    not a use); and at most BULK_RESEND_FAILED_PER_DAY failed ones per
 *    row in 24 hours, so a broken mail backend cannot grow the chain:
 *    `EnvelopeEventBudgetError` for either.
 *  - From the append ceiling on, only rows with a reserved mail left
 *    (`assertReinviteAllowed`'s rule) are returned; when none is,
 *    `EnvelopeChainFullError`.
 *
 * The bound that keeps the chain sealable (the per-row reserve) does not
 * depend on the caller passing `eventData` on; only the daily count does.
 */
export async function assertBulkResendAllowed(
  envelopeId: string,
  recipientIds: readonly string[],
  now: Date = new Date(),
): Promise<BulkResendGrant> {
  const eventData = { bulkResend: true } as const;
  const rows = [...new Set(recipientIds)];
  if (rows.length === 0) return { recipientIds: [], eventData };
  // A use mails a row at most once, so the day's uses are the most such mails
  // any one row has been SENT. A mail that failed is not a use: three clicks
  // while the mail backend is down must not lock the action for a day.
  const today = await prisma.auditEvent.groupBy({
    by: ['actorRecipientId', 'type'],
    where: { envelopeId, ...MAIL_TYPES, ...dataIs('bulkResend', true), createdAt: { gt: new Date(now.getTime() - DAY) } },
    _count: { _all: true },
  });
  const most = (failed: boolean) =>
    Math.max(0, ...today.filter((row) => (row.type === 'email.failed') === failed).map((row) => row._count._all));
  if (most(false) >= BULK_RESENDS_PER_DAY) {
    throw new EnvelopeEventBudgetError(
      envelopeId,
      'email.sent',
      `The signing links of this document have been sent again ${BULK_RESENDS_PER_DAY} times in the last 24 hours. Try again tomorrow.`,
    );
  }
  // Failures have a looser bound of their own, so a broken mail backend
  // cannot be used to grow the chain one failed mail per row per click.
  if (most(true) >= BULK_RESEND_FAILED_PER_DAY) {
    throw new EnvelopeEventBudgetError(
      envelopeId,
      'email.failed',
      `Mail to this document's signers has failed ${BULK_RESEND_FAILED_PER_DAY} times in the last 24 hours. Check the mail settings, then try again tomorrow.`,
    );
  }
  if ((await chainLength(envelopeId)) < CHAIN_APPEND_MAX.events) return { recipientIds: rows, eventData };
  const used = await prisma.auditEvent.groupBy({
    by: ['actorRecipientId'],
    where: { envelopeId, actorRecipientId: { in: rows }, ...MAIL_TYPES, seq: { gt: CHAIN_APPEND_MAX.events } },
    _count: { _all: true },
  });
  const spent = new Set(used.filter((u) => u._count._all >= MAILS_RESERVED_PER_RECIPIENT).map((u) => u.actorRecipientId));
  const allowed = rows.filter((id) => !spent.has(id));
  if (allowed.length === 0) throw new EnvelopeChainFullError(envelopeId, REINVITES_SPENT_MESSAGE);
  return { recipientIds: allowed, eventData };
}

/**
 * `value` cut to at most `maxBytes` of UTF-8, on a code point: a surrogate
 * pair is kept whole or dropped whole, never cut in half (half a pair is not
 * text Postgres stores, and repairing it afterwards would change the bytes
 * that were measured).
 */
export function clampAuditText<T extends string | null | undefined>(value: T, maxBytes: number): T {
  if (typeof value !== 'string') return value;
  // A UTF-16 unit is at most 3 bytes of UTF-8, so no more units than bytes fit.
  let text = cutOnCodePoint(value, Math.max(0, maxBytes));
  for (let bytes = Buffer.byteLength(text, 'utf8'); bytes > maxBytes; bytes = Buffer.byteLength(text, 'utf8')) {
    text = cutOnCodePoint(text, text.length - Math.max(1, Math.ceil((bytes - maxBytes) / 3)));
  }
  return text as T;
}
