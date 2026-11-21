import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { USER_AGENT_MAX_LENGTH } from '../util';
import type { EnvelopeEventType, RecordEnvelopeEventArgs } from './envelope';

/**
 * How large an envelope's audit chain may get, and how often the events a
 * link holder or a reader can cause may repeat.
 *
 * The chain is append-only and every event is hashed and signed, so nothing
 * recorded can be removed later; and sealing reads the whole chain into the
 * app process, copies it into the signed manifest and stores that manifest.
 * A chain anyone could grow at will would therefore make its envelope
 * unsealable for good, and each attempt to seal it would cost the shared
 * process memory in proportion. So growth is bounded where events are
 * appended (`admitEnvelopeEvent`, called by `appendEnvelopeEvent` under the
 * chain lock), an over-long draft is refused at send, before any signature
 * is collected (`assertChainSendable`), and the seal measures the chain with
 * one aggregate query before loading any of it (`assertChainSealable`).
 *
 * Three ceilings, each on the number of events and on their measured bytes:
 *
 *   send   < append < seal
 *
 * A draft over the send ceiling is not sent. Once sent, the changes a sender
 * or signer can keep making (`CAPPED_TYPES`) stop at the append ceiling. The
 * room between that and the seal ceiling is for what must always be recorded:
 * the signing itself (one `recipient.field_filled` per field, at most
 * ENVELOPE_MAX_FIELDS, plus a few events per recipient) and the budgeted
 * events below. A chain over the seal ceiling fails the seal at once, with
 * its own message, having loaded nothing.
 */
export interface ChainFootprint {
  events: number;
  bytes: number;
}

const MIB = 1024 * 1024;
export const CHAIN_SEND_MAX: ChainFootprint = { events: 10_000, bytes: 8 * MIB };
export const CHAIN_APPEND_MAX: ChainFootprint = { events: 15_000, bytes: 12 * MIB };
export const CHAIN_SEAL_MAX: ChainFootprint = { events: 20_000, bytes: 16 * MIB };

/** Longest stored `ipAddress`, `actorEmail` / `actorName` of an event (the User-Agent's is USER_AGENT_MAX_LENGTH). */
export const AUDIT_IP_MAX_LENGTH = 64;
export const AUDIT_ACTOR_TEXT_MAX_LENGTH = 320;

/**
 * What an event costs beyond its free text, as the manifest carries it: two
 * 64-character hashes, a 128-character signature, ids, type, timestamp and
 * JSON punctuation.
 */
const EVENT_FIXED_BYTES = 512;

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
 * query; no event is read into this process.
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
  return assertChainWithin('seal', envelopeId, CHAIN_SEAL_MAX);
}

/** A capped change was refused because the envelope's chain is at the append ceiling. Nothing was recorded. */
export class EnvelopeChainFullError extends Error {
  readonly code = 'audit_chain_full';
  constructor(readonly envelopeId: string) {
    super("This document's audit trail is full, so this change cannot be recorded on it. The sender can void it and send a new copy.");
    this.name = 'EnvelopeChainFullError';
  }
}

/** An action was refused because its actor has already done it as often as one envelope records. Nothing was recorded. */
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

/**
 * Changes that are refused, with nothing written, once the chain is at the
 * append ceiling. Each is recorded in the same transaction as the change it
 * describes, so refusing the event refuses the change. Everything a signing,
 * decline, void, expiry, completion or seal records is absent on purpose:
 * those are always recorded.
 */
const CAPPED_TYPES: ReadonlySet<EnvelopeEventType> = new Set<EnvelopeEventType>([
  'envelope.corrected',
  'comment.added',
  'recipient.reassigned',
  'recipient.attachment_uploaded',
]);

interface RepeatBudget {
  /** How many events of the type one actor may add to one envelope. */
  max: number;
  /**
   * Whose events count together:
   *  - `holder`: the recipient row's current holder, i.e. events since the
   *    row last changed hands (a reassignment, or a sender's replacement);
   *  - `row`: the recipient row since the sender last replaced its holder;
   *  - `user`: the dashboard user;
   *  - `envelope`: everyone.
   * A `holder` or `row` budget applies only to an event that names a
   * recipient, a `user` budget only to one that names a user.
   */
  per: 'holder' | 'row' | 'user' | 'envelope';
  /** Over budget: `skip` leaves the event out and lets the request go on; a message refuses the request. */
  over: 'skip' | { refuse: string };
}

/**
 * Events a signing-link holder, a share-link holder or a reader of the
 * envelope can cause again and again. Each actor gets a fixed number per
 * envelope; the first ones are always recorded (a recipient's first view,
 * first unlock, first consent), so what the chain says about a genuine
 * signer is unchanged, and a reload loop adds nothing past the number.
 *
 * `skip` is for records of something that still happens (the page is shown,
 * the file is served, the code is accepted or locked): the request must not
 * fail because its actor has been seen often enough. A message is for a
 * change that only exists once recorded.
 */
export const REPEAT_BUDGETS: Partial<Record<EnvelopeEventType, RepeatBudget>> = {
  'recipient.opened': { max: 10, per: 'holder', over: 'skip' },
  'recipient.access_code_unlocked': { max: 10, per: 'holder', over: 'skip' },
  'recipient.access_code_locked': { max: 10, per: 'holder', over: 'skip' },
  'recipient.consent_given': { max: 3, per: 'holder', over: 'skip' },
  'comment.added': {
    max: 50,
    per: 'holder',
    over: { refuse: 'You have reached the comment limit for this document. Contact the sender directly.' },
  },
  'recipient.reassigned': {
    max: 5,
    per: 'row',
    over: { refuse: 'This document has been reassigned as often as it can be. Ask the sender to update the recipient.' },
  },
  'envelope.share_viewed': { max: 200, per: 'envelope', over: 'skip' },
  'envelope.downloaded': { max: 100, per: 'user', over: 'skip' },
  'envelope.verified': { max: 100, per: 'user', over: 'skip' },
  'envelope.cloned': { max: 100, per: 'user', over: 'skip' },
  'envelope.seal_failed': { max: 25, per: 'envelope', over: 'skip' },
};

type BudgetClient = Pick<Prisma.TransactionClient, '$queryRaw'> & {
  auditEvent: Pick<Prisma.TransactionClient['auditEvent'], 'count' | 'findFirst'>;
};

/** How many events already count against `budget` for the actor of `args`; null when the budget does not apply to it. */
async function budgetUsed(tx: BudgetClient, budget: RepeatBudget, args: RecordEnvelopeEventArgs): Promise<number | null> {
  const base = { envelopeId: args.envelopeId, type: args.type };
  if (budget.per === 'envelope') return tx.auditEvent.count({ where: base });
  if (budget.per === 'user') {
    if (!args.actorUserId) return null;
    return tx.auditEvent.count({ where: { ...base, actorUserId: args.actorUserId } });
  }
  if (!args.actorRecipientId) return null;
  // The row keeps its id when it changes hands, so only events since then
  // count; ordered by `seq`, the chain's own order (see `attachRecipientFile`).
  const replaced = { type: 'envelope.corrected', data: { path: ['operation'], equals: 'replaceRecipient' } };
  const rebound = await tx.auditEvent.findFirst({
    where: {
      envelopeId: args.envelopeId,
      actorRecipientId: args.actorRecipientId,
      ...(budget.per === 'holder' ? { OR: [{ type: 'recipient.reassigned' }, replaced] } : replaced),
    },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  });
  return tx.auditEvent.count({
    where: { ...base, actorRecipientId: args.actorRecipientId, ...(rebound ? { seq: { gt: rebound.seq } } : {}) },
  });
}

/**
 * Whether `args` may be appended, decided under the envelope's chain lock
 * (so the counts cannot move): false when its actor's budget for the type is
 * spent and the event is one to leave out; throws `EnvelopeEventBudgetError`
 * when the budget refuses the request instead, and `EnvelopeChainFullError`
 * for a capped change on a chain at the append ceiling. `args` is the event
 * as it will be stored (already clamped).
 */
export async function admitEnvelopeEvent(tx: BudgetClient, args: RecordEnvelopeEventArgs): Promise<boolean> {
  const budget = REPEAT_BUDGETS[args.type];
  if (budget) {
    const used = await budgetUsed(tx, budget, args);
    if (used !== null && used >= budget.max) {
      if (budget.over === 'skip') return false;
      throw new EnvelopeEventBudgetError(args.envelopeId, args.type, budget.over.refuse);
    }
  }
  if (CAPPED_TYPES.has(args.type)) {
    const chain = await envelopeChainFootprint(tx, args.envelopeId);
    if (
      chain.events >= CHAIN_APPEND_MAX.events ||
      chain.bytes + eventTextBytes(args) + EVENT_FIXED_BYTES > CHAIN_APPEND_MAX.bytes
    ) {
      throw new EnvelopeChainFullError(args.envelopeId);
    }
  }
  return true;
}

/** `value` cut to `max` UTF-16 units (before it is made storable, which repairs a pair cut in half). */
export function clampAuditText<T extends string | null | undefined>(value: T, max: number): T {
  return (typeof value === 'string' && value.length > max ? value.slice(0, max) : value) as T;
}

export { USER_AGENT_MAX_LENGTH };
