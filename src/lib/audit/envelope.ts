import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import {
  getOrCreateOrgKey,
  getOrgVerifyKeys,
  signHexWithKey,
  type OrgKeyMaterial,
} from '../crypto/org-key';
import { toStorableJson, toStorableText } from '../storable-text';
import {
  AUDIT_ACTOR_TEXT_MAX_BYTES,
  AUDIT_IP_MAX_BYTES,
  AUDIT_USER_AGENT_MAX_BYTES,
  admitEnvelopeEvent,
  boundEventData,
  clampAuditText,
} from './chain-budget';
import {
  GENESIS_PREV_HASH,
  auditEventHashVersion,
  auditEventTime,
  hashAuditEventBody,
  sha256Hex,
  storedAuditEventBody,
  verifyHexSignature,
} from './canonical';

export { canonicalJson } from './canonical';

/**
 * Envelope audit chain — Phase 2 writes plain rows; Phase 4 turns on
 * cryptographic signing of each event.
 *
 * Every envelope event:
 *   - has a monotonic `seq` per envelope (advisory lock to avoid races)
 *   - carries `prevHash` = previous event's `eventHash` (genesis = 64 zeros)
 *   - has `eventHash` = SHA-256 of the canonical-JSON event body including prevHash
 *     and, since body version 2, the event's own time (`createdAt`), which
 *     this process fixes before hashing (canonical.ts)
 *   - has `signature` = '' for now; Phase 4 sets to Ed25519(eventHash)
 *
 * The chain is verifiable already even without signatures: tampering with
 * any event breaks the hash chain.
 */

/**
 * Every envelope event type. Each has an entry in `EVENT_POLICY`
 * (chain-budget.ts) saying what bounds it; a type added here without one
 * does not compile.
 */
export const ENVELOPE_EVENT_TYPES = [
  'envelope.created',
  'envelope.field_added',
  'envelope.field_removed',
  'envelope.field_updated',
  'envelope.recipient_added',
  'envelope.recipient_removed',
  'envelope.recipient_updated',
  'envelope.sent',
  'envelope.viewed_by_sender',
  'email.sent',
  'email.failed',
  'recipient.opened',
  'recipient.consent_given',
  'recipient.access_code_unlocked',
  'recipient.access_code_locked',
  'recipient.field_filled',
  /** A recipient uploaded (or replaced) the file for an ATTACHMENT field. */
  'recipient.attachment_uploaded',
  'recipient.signed',
  'recipient.declined',
  'recipient.skipped_by_condition',
  'envelope.cloned',
  'envelope.deleted',
  'envelope.forwarded',
  'envelope.share_viewed',
  /** The sealed PDF was served through a share link (`data.shareId`), to whoever holds the link. */
  'envelope.share_downloaded',
  /** A member turned a share link off (`data.shareId`): its page and download refuse it from then on. */
  'envelope.share_revoked',
  'recipient.reassigned',
  'comment.added',
  'envelope.advanced',
  'envelope.corrected',
  'envelope.completed',
  'envelope.voided_by_sender',
  'envelope.expired',
  'envelope.sealed',
  'envelope.seal_failed',
  'envelope.downloaded',
  'envelope.download_not_served',
  'envelope.verified',
  /**
   * A template's public form was published, rotated (re-published with a new
   * token) or withdrawn; recorded on the template row with the acting user.
   */
  'template.public_form_changed',
] as const;

export type EnvelopeEventType = (typeof ENVELOPE_EVENT_TYPES)[number];

export interface RecordEnvelopeEventArgs {
  envelopeId: string;
  type: EnvelopeEventType;
  actorUserId?: string | null;
  actorRecipientId?: string | null;
  actorEmail?: string | null;
  actorName?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  data?: Record<string, unknown>;
}

export interface AppendedEnvelopeEvent {
  type: EnvelopeEventType;
  envelopeId: string;
  orgId: string;
  data?: Record<string, unknown>;
}

/**
 * Append an event to the envelope's audit chain inside the caller's
 * transaction, so a state change and the event recording it commit or roll
 * back together.
 *
 * Implementation notes:
 *  - `pg_advisory_xact_lock` keyed on the envelope id serializes event writes
 *    for a single envelope until the caller's transaction ends. Never call
 *    `recordEnvelopeEvent` for the same envelope from inside that
 *    transaction: it would wait on this lock from another connection. The
 *    wait is bounded (`lockEnvelopeChain`), since it holds a pooled
 *    connection.
 *  - With the lock held, an envelope whose completion has raised its seal
 *    fence (`raiseSealFence`) refuses the append with `EnvelopeSealFencedError`;
 *    `commitWithEnvelopeEvents` then waits for the fence to lift, holding no
 *    connection, and runs the transaction again.
 *  - Still under the lock, a signing or skip of a recipient the chain
 *    already records as signed or skipped, and a second `envelope.sent`, are
 *    refused (`refuseRepeatedEvent`): throws, nothing written.
 *  - Reads the chain head by `seq`, for prevHash and the chain's length.
 *  - Still under the lock, `admitEnvelopeEvent` (chain-budget.ts) decides
 *    whether the chain takes the event, by its type's entry in
 *    `EVENT_POLICY`. A repeat that adds no evidence (a link holder's view
 *    within the window of their last recorded one, a reader's second
 *    download of the same file within the hour) is left out, and this
 *    returns null. A change that would grow a full chain, or that its actor
 *    has made too often, throws, failing the caller's transaction with
 *    nothing written.
 *  - eventHash is SHA-256 of canonical JSON of the event body + prevHash.
 *    The body carries the event's instant, taken from this process's clock
 *    with the lock held and stored as the row's `createdAt`, so the time is
 *    signed with the rest and is not the database's to assign.
 *  - Every string is cut to its fixed length and made storable first (see
 *    `storableEventArgs`) so input text can never make the insert fail or
 *    one event arbitrarily large, and the hash covers exactly what is
 *    stored.
 *  - Webhooks are not dispatched here; pass the result to
 *    `publishEnvelopeEvents` once the transaction has committed.
 *  - `signer` is resolved by `resolveEnvelopeSigner` BEFORE the transaction
 *    opens, so nothing here queries outside `tx`: a key lookup on the global
 *    client would take a second pool connection while this one holds the
 *    advisory lock, and a key row created there would not roll back.
 */
export async function appendEnvelopeEvent(
  tx: Prisma.TransactionClient,
  signer: EnvelopeSigner,
  rawArgs: RecordEnvelopeEventArgs,
  /** The token of a seal fence the caller raised itself: that fence does not refuse this append. */
  ownSealFence?: string,
  /** The chain lock's wait, when shorter than `CHAIN_LOCK_TIMEOUT_MS` (`commitWithEnvelopeEvents`' `promptly`). */
  lockTimeoutMs?: number,
): Promise<AppendedEnvelopeEvent | null> {
  const storable = storableEventArgs(rawArgs);
  const envelope = await tx.envelope.findUnique({
    where: { id: storable.envelopeId },
    select: { orgId: true },
  });
  if (!envelope) {
    throw new Error(`Cannot record audit event: envelope ${storable.envelopeId} not found`);
  }
  if (envelope.orgId !== signer.orgId) {
    throw new Error(
      `Cannot record audit event: envelope ${storable.envelopeId} belongs to a different org than the transaction's signing key`,
    );
  }
  const orgKey = signer.key;

  await lockChainForAppend(tx, storable.envelopeId, ownSealFence, lockTimeoutMs);
  await refuseRepeatedEvent(tx, storable);

  const prior = await tx.auditEvent.findFirst({
    where: { envelopeId: storable.envelopeId },
    orderBy: { seq: 'desc' },
    select: { seq: true, eventHash: true },
  });
  // The event's instant: what its thinning windows are counted from, and what its body signs.
  const now = new Date();
  // `seq` counts from 1 and nothing is ever deleted, so the head's is the chain's length.
  const admission = await admitEnvelopeEvent(tx, storable, prior?.seq ?? 0, now);
  if (!admission) return null;
  // The chain may mark what it records (a share link's first view from an address).
  const args = admission === true ? storable : boundEventData({ ...storable, data: { ...storable.data, ...admission.data } });
  const event = await chainedEvent(orgKey, prior, args, now);

  await tx.auditEvent.create({ data: eventRowData(event) });

  return { type: args.type, envelopeId: args.envelopeId, orgId: envelope.orgId, data: args.data };
}

/**
 * Events the chain holds at most once per recipient row, and between them:
 * a recipient signs or is skipped once, and the one event that says so is
 * what the seal holds the row to (binding.ts). The row's `signingStatus`
 * decides whether the application tries to record one, but that is an
 * ordinary column: set back to NOT_SIGNED, it would have the application
 * record a second commitment, over rows changed since the first.
 */
const ONCE_PER_RECIPIENT: readonly string[] = ['recipient.signed', 'recipient.skipped_by_condition'];

/** The chain already holds the one event of this kind it may hold: nothing was recorded. */
export class EnvelopeEventRepeatedError extends Error {
  constructor(readonly envelopeId: string, readonly type: string, readonly recipientId: string | null) {
    super(
      type === 'envelope.sent'
        ? 'This document was already sent for signature, so nothing was recorded.'
        : "This document's audit trail already records this recipient as signed or skipped, so nothing was recorded.",
    );
    this.name = 'EnvelopeEventRepeatedError';
  }
}

/**
 * With the chain lock held: refuse a signing or skip of a recipient the
 * chain already records as signed or skipped, and a second `envelope.sent`.
 * Thrown, so the caller's transaction fails with nothing of it written.
 */
async function refuseRepeatedEvent(tx: Prisma.TransactionClient, args: RecordEnvelopeEventArgs): Promise<void> {
  const onceForRecipient = ONCE_PER_RECIPIENT.includes(args.type);
  if (!onceForRecipient && args.type !== 'envelope.sent') return;
  const recipientId = args.actorRecipientId ?? null;
  const earlier = await tx.auditEvent.findFirst({
    where: onceForRecipient
      ? { envelopeId: args.envelopeId, type: { in: [...ONCE_PER_RECIPIENT] }, actorRecipientId: recipientId }
      : { envelopeId: args.envelopeId, type: 'envelope.sent' },
    select: { seq: true },
  });
  if (earlier) throw new EnvelopeEventRepeatedError(args.envelopeId, args.type, recipientId);
}

/**
 * An audit event computed ahead of the transaction that stores it, shaped
 * like a stored AuditEvent row (nulls, not undefined), so a sealed manifest
 * built from it is identical to one built later from the stored row.
 */
export interface PreparedEnvelopeEvent {
  envelopeId: string;
  seq: number;
  type: EnvelopeEventType;
  actorUserId: string | null;
  actorRecipientId: string | null;
  actorEmail: string | null;
  actorName: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  data: Record<string, unknown> | null;
  prevHash: string;
  eventHash: string;
  signature: string;
  signedByKeyId: string;
  createdAt: Date;
}

/**
 * Hash and sign `args` as the event after `prior` (null: the first event),
 * at the instant `createdAt`: part of the signed body, and the time its row
 * is stored with.
 */
async function chainedEvent(
  key: OrgKeyMaterial,
  prior: { seq: number; eventHash: string } | null,
  args: RecordEnvelopeEventArgs,
  createdAt: Date,
): Promise<PreparedEnvelopeEvent> {
  const body = {
    envelopeId: args.envelopeId,
    seq: (prior?.seq ?? 0) + 1,
    type: args.type,
    actorUserId: args.actorUserId ?? null,
    actorRecipientId: args.actorRecipientId ?? null,
    actorEmail: args.actorEmail ?? null,
    actorName: args.actorName ?? null,
    ipAddress: args.ipAddress ?? null,
    userAgent: args.userAgent ?? null,
    data: args.data ?? null,
    prevHash: prior?.eventHash ?? GENESIS_PREV_HASH,
  };
  const eventHash = await hashAuditEventBody({ ...body, createdAt: auditEventTime(createdAt) });
  const signature = await signHexWithKey(key, eventHash);
  return { ...body, eventHash, signature, signedByKeyId: key.keyId, createdAt };
}

function eventRowData(event: PreparedEnvelopeEvent): Prisma.AuditEventUncheckedCreateInput {
  return {
    envelopeId: event.envelopeId,
    seq: event.seq,
    type: event.type,
    actorUserId: event.actorUserId,
    actorRecipientId: event.actorRecipientId,
    actorEmail: event.actorEmail,
    actorName: event.actorName,
    ipAddress: event.ipAddress,
    userAgent: event.userAgent,
    data: event.data ? (event.data as Prisma.InputJsonValue) : Prisma.JsonNull,
    prevHash: event.prevHash,
    eventHash: event.eventHash,
    signature: event.signature,
    signedByKeyId: event.signedByKeyId,
    // Never the column's default: the row must hold the instant that was signed.
    createdAt: event.createdAt,
  };
}

/**
 * Compute, hash and sign the event that will follow `prior` in an envelope's
 * chain, without storing it, so a sealed document can include an event
 * (e.g. `envelope.completed`) before the transaction that records it.
 * `insertPreparedEnvelopeEvent` stores exactly this event, and only while
 * `prior` is still the chain head.
 */
export async function prepareEnvelopeEvent(args: {
  key: OrgKeyMaterial;
  prior: { seq: number; eventHash: string } | null;
  createdAt: Date;
  event: RecordEnvelopeEventArgs;
}): Promise<PreparedEnvelopeEvent> {
  return chainedEvent(args.key, args.prior, storableEventArgs(args.event), args.createdAt);
}

/**
 * Store a prepared event inside the caller's transaction, under the same
 * per-envelope advisory lock `appendEnvelopeEvent` takes. Returns null, and
 * stores nothing, when the chain head is no longer the event it was prepared
 * after (anything appended since) or it was signed with another key.
 */
export async function insertPreparedEnvelopeEvent(
  tx: Prisma.TransactionClient,
  signer: EnvelopeSigner,
  event: PreparedEnvelopeEvent,
): Promise<AppendedEnvelopeEvent | null> {
  const envelope = await tx.envelope.findUnique({ where: { id: event.envelopeId }, select: { orgId: true } });
  if (!envelope || envelope.orgId !== signer.orgId || event.signedByKeyId !== signer.key.keyId) return null;
  // The completion claim that stores this is the fence's owner: no fence check.
  await lockEnvelopeChain(tx, event.envelopeId);
  const prior = await tx.auditEvent.findFirst({
    where: { envelopeId: event.envelopeId },
    orderBy: { seq: 'desc' },
    select: { seq: true, eventHash: true },
  });
  if ((prior?.seq ?? 0) + 1 !== event.seq || (prior?.eventHash ?? GENESIS_PREV_HASH) !== event.prevHash) return null;
  await tx.auditEvent.create({ data: eventRowData(event) });
  return { type: event.type, envelopeId: event.envelopeId, orgId: envelope.orgId, data: event.data ?? undefined };
}

/**
 * Fire-and-forget outbound webhook delivery for committed audit events. The
 * dispatcher returns immediately; HTTP round-trips happen in the background
 * so the caller's request isn't slowed down.
 */
export async function publishEnvelopeEvents(events: AppendedEnvelopeEvent[]): Promise<void> {
  if (events.length === 0) return;
  const { dispatchWebhooks } = await import('../webhooks/dispatch');
  for (const e of events) {
    dispatchWebhooks({
      type: e.type,
      envelopeId: e.envelopeId,
      orgId: e.orgId,
      occurredAt: new Date(),
      data: e.data ?? undefined,
    });
  }
}

export interface EnvelopeSigner {
  orgId: string;
  key: OrgKeyMaterial;
}

/**
 * Resolve (creating on first use) the signing key of the envelope's org.
 * Runs on the global client and must be called before the audit transaction
 * opens; see `appendEnvelopeEvent`.
 */
export async function resolveEnvelopeSigner(envelopeId: string): Promise<EnvelopeSigner> {
  const envelope = await prisma.envelope.findUnique({
    where: { id: envelopeId },
    select: { orgId: true },
  });
  if (!envelope) {
    throw new Error(`Cannot record audit event: envelope ${envelopeId} not found`);
  }
  return { orgId: envelope.orgId, key: await getOrCreateOrgKey(envelope.orgId) };
}

/**
 * Run `fn` in one transaction together with the audit events it records for
 * `envelopeId` (or other envelopes of the same org), then publish those
 * events' webhooks after the commit. The org's signing key is resolved
 * before the transaction opens.
 *
 * With `options.collect`, the committed events are appended to that array
 * instead of being published, so a caller running several steps can publish
 * them together once the last step is done (see `publishEnvelopeEvents`).
 *
 * An append refused by a completion's seal fence rolls the transaction back;
 * this waits for the fence to lift (polling, no connection held) and runs
 * `fn` again, so the event lands after `envelope.completed`, as it would have
 * had it waited on the lock. One that timed out on the chain lock, or on any
 * other lock once the chain's is held (Postgres 55P03), is retried twice, then
 * fails as `EnvelopeChainBusyError`. Either refusal fails the transaction even if `fn` caught it. `fn`
 * must therefore only write through `tx` (or undo its other effects when the
 * transaction fails), as every caller's does.
 *
 * `options.ownSealFence` is the token of a fence the caller raised itself
 * (completion recording its own failure): that fence does not refuse it.
 */
export async function commitWithEnvelopeEvents<T>(
  envelopeId: string,
  fn: (
    tx: Prisma.TransactionClient,
    /** Append an event; false when the chain's policy left it out (a thinned repeat), true when it was stored. */
    record: (args: RecordEnvelopeEventArgs) => Promise<boolean>,
    /** Store a prepared event; false (nothing stored) when the chain moved on. */
    recordPrepared: (event: PreparedEnvelopeEvent) => Promise<boolean>,
  ) => Promise<T>,
  options: {
    collect?: AppendedEnvelopeEvent[];
    timeoutMs?: number;
    ownSealFence?: string;
    /**
     * For a caller holding something that must not wait long (a read slot):
     * `record` waits for the chain lock at most `PROMPT_CHAIN_LOCK_TIMEOUT_MS`,
     * once, and a seal fence refuses at once instead of being waited out.
     * Either throws (`EnvelopeChainBusyError`, `EnvelopeSealFencedError`),
     * and nothing is committed.
     */
    promptly?: boolean;
  } = {},
): Promise<T> {
  const signer = await resolveEnvelopeSigner(envelopeId);
  const fenceDeadline = Date.now() + SEAL_FENCE_WAIT_MS;
  for (let busy = 0; ; ) {
    const appended: AppendedEnvelopeEvent[] = [];
    let result: T;
    try {
      // A signing commit appends one event per filled field; leave room beyond
      // Prisma's 5 s interactive-transaction default.
      result = await prisma.$transaction(
        async (tx) => {
          let refused: EnvelopeSealFencedError | EnvelopeChainBusyError | null = null;
          const noteRefusal = (err: unknown) => {
            if (err instanceof EnvelopeSealFencedError || err instanceof EnvelopeChainBusyError) refused ??= err;
          };
          const out = await fn(
            tx,
            async (args) => {
              try {
                const stored = await appendEnvelopeEvent(
                  tx, signer, args, options.ownSealFence, options.promptly ? PROMPT_CHAIN_LOCK_TIMEOUT_MS : undefined,
                );
                if (stored) appended.push(stored);
                return !!stored;
              } catch (err) {
                noteRefusal(err);
                throw err;
              }
            },
            async (event) => {
              try {
                const stored = await insertPreparedEnvelopeEvent(tx, signer, event);
                if (stored) appended.push(stored);
                return !!stored;
              } catch (err) {
                noteRefusal(err);
                throw err;
              }
            },
          );
          // Even if `fn` caught it: the event it meant to record is missing
          // (and after a lock timeout the transaction is aborted anyway).
          if (refused) throw refused;
          return out;
        },
        { timeout: options.timeoutMs ?? 15_000 },
      );
    } catch (caught) {
      // The chain lock's lock_timeout holds for the rest of the transaction,
      // so a write `fn` makes after it (rebinding a recipient deletes its
      // attachments under the lock) can time out on a row lock just as the
      // append can on the chain's: the same refusal, retried the same way,
      // and never a raw database error.
      const err = !(caught instanceof EnvelopeChainBusyError) && isLockTimeout(caught) ? new EnvelopeChainBusyError(envelopeId) : caught;
      if (options.promptly) throw err;
      if (err instanceof EnvelopeSealFencedError && Date.now() < fenceDeadline) {
        await sealFenceLifted(err.envelopeId, fenceDeadline);
        continue;
      }
      if (err instanceof EnvelopeChainBusyError && busy < CHAIN_BUSY_RETRIES) {
        busy++;
        await sleep(50 + Math.floor(Math.random() * 200));
        continue;
      }
      throw err;
    }
    if (options.collect) options.collect.push(...appended);
    else await publishEnvelopeEvents(appended);
    return result;
  }
}

/** Append a single event in its own transaction. */
export async function recordEnvelopeEvent(
  args: RecordEnvelopeEventArgs,
): Promise<void> {
  await commitWithEnvelopeEvents(args.envelopeId, (_tx, record) => record(args));
}

/**
 * The event as it is hashed, signed and stored. The request's own text (the
 * User-Agent and address headers, the actor's name and email) is cut to a
 * fixed length in bytes first, whichever route passed it: an event is kept for good
 * and copied into the sealed manifest, so its size is not the requester's to
 * choose. Cut before being made storable, so a surrogate pair cut in half is
 * repaired, not stored.
 */
function storableEventArgs(args: RecordEnvelopeEventArgs): RecordEnvelopeEventArgs {
  const text = (v: string | null | undefined, max: number) => {
    const cut = clampAuditText(v, max);
    return typeof cut === 'string' ? toStorableText(cut) : cut;
  };
  // Last, `data` is held to its type's size (`boundEventData`).
  return boundEventData({
    ...args,
    actorEmail: text(args.actorEmail, AUDIT_ACTOR_TEXT_MAX_BYTES),
    actorName: text(args.actorName, AUDIT_ACTOR_TEXT_MAX_BYTES),
    ipAddress: text(args.ipAddress, AUDIT_IP_MAX_BYTES),
    userAgent: text(args.userAgent, AUDIT_USER_AGENT_MAX_BYTES),
    data: args.data ? (toStorableJson(args.data) as Record<string, unknown>) : args.data,
  });
}

/**
 * Longest wait for an envelope's audit-chain lock. A waiting transaction holds
 * a pooled connection, so the wait is bounded: nothing holds the lock for
 * longer than a short commit (seal builds run outside it, behind the seal
 * fence instead), and an append that still times out fails with
 * `EnvelopeChainBusyError` rather than pinning its connection.
 */
export const CHAIN_LOCK_TIMEOUT_MS = 5_000;
/**
 * The chain lock's wait for a commit made `promptly`: by a caller that holds
 * a read slot meanwhile (a thinned repeat download asking the chain again,
 * documents/serve.ts), which answers busy rather than keep the slot waiting.
 */
export const PROMPT_CHAIN_LOCK_TIMEOUT_MS = 1_000;
/** Reruns of a transaction whose chain lock wait timed out, before giving up. */
const CHAIN_BUSY_RETRIES = 2;

/**
 * The longest lease a seal fence may have (`raiseSealFence`). Completion sizes
 * its lease from the fenced build's limits (lifecycle.ts) and lifts the fence
 * as soon as its claim commits or fails; the lease only runs out if the
 * process dies meanwhile, or the build overruns them.
 */
export const MAX_SEAL_FENCE_MS = 120_000;
/**
 * How long an append waits for seal fences before giving up: above the
 * longest lease, so it outlasts any fence a completion holds.
 */
export const SEAL_FENCE_WAIT_MS = MAX_SEAL_FENCE_MS + 2 * CHAIN_LOCK_TIMEOUT_MS;

/** The envelope's audit chain stayed locked past `CHAIN_LOCK_TIMEOUT_MS`. */
export class EnvelopeChainBusyError extends Error {
  constructor(readonly envelopeId: string) {
    super('This document is busy. Try again in a moment.');
    this.name = 'EnvelopeChainBusyError';
  }
}

/** The envelope's completion holds its seal fence: appends wait until it lifts. */
export class EnvelopeSealFencedError extends Error {
  constructor(readonly envelopeId: string) {
    super('This document is being sealed. Try again in a minute.');
    this.name = 'EnvelopeSealFencedError';
  }
}

/**
 * Hold the envelope's audit-chain lock (the advisory lock every append takes)
 * until the caller's transaction ends: nothing can be appended meanwhile.
 * Callers that also write the envelope row must lock the row first, as the
 * signing and completion commits do, so lock order stays row → chain.
 *
 * The wait is bounded by `timeoutMs`, `CHAIN_LOCK_TIMEOUT_MS` unless the
 * caller asks for less (`lock_timeout`, for the rest of the transaction: one
 * holding the chain must not wait long on anything else either); past it this throws `EnvelopeChainBusyError` and the
 * transaction is aborted.
 */
export async function lockEnvelopeChain(
  tx: Prisma.TransactionClient,
  envelopeId: string,
  timeoutMs: number = CHAIN_LOCK_TIMEOUT_MS,
): Promise<void> {
  const lockKey = await advisoryLockKey(envelopeId);
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${timeoutMs}ms`}, true)`;
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKey}::bigint)`;
  } catch (err) {
    if (isLockTimeout(err)) throw new EnvelopeChainBusyError(envelopeId);
    throw err;
  }
}

function isLockTimeout(err: unknown): boolean {
  // Postgres lock_not_available; Prisma reports a failed raw query as P2010
  // with the database's code in `meta.code`.
  const meta = (err as { meta?: { code?: unknown } } | null)?.meta;
  return meta?.code === '55P03' || (err instanceof Error && /\b55P03\b|lock timeout/.test(err.message));
}

/** Transactions that hold an envelope's chain lock and found no seal fence. */
const appendLocked = new WeakMap<object, Set<string>>();

/**
 * Take the chain lock for an append and refuse the append while the
 * envelope's seal fence is up. Once a transaction holds the lock no fence can
 * be raised (raising takes the lock too), so this runs once per transaction
 * and envelope.
 */
async function lockChainForAppend(
  tx: Prisma.TransactionClient,
  envelopeId: string,
  ownSealFence: string | undefined,
  lockTimeoutMs: number | undefined,
): Promise<void> {
  const held = appendLocked.get(tx);
  if (held?.has(envelopeId)) return;
  await lockEnvelopeChain(tx, envelopeId, lockTimeoutMs);
  // A statement after the lock: it sees every fence committed before the lock
  // was granted.
  if (await sealFenceUp(tx, envelopeId, ownSealFence)) throw new EnvelopeSealFencedError(envelopeId);
  if (held) held.add(envelopeId);
  else appendLocked.set(tx, new Set([envelopeId]));
}

/**
 * Whether the envelope's seal fence is up: raised, not yet expired, and the
 * envelope still awaiting signatures (a completion that committed has nothing
 * left to fence, whether or not it got to lift it). A fence whose token is
 * `ownSealFence` does not count. The fence is read with SQL because it is no
 * part of the typed envelope rows the app passes around. Times are UTC, as
 * Prisma stores them.
 */
async function sealFenceUp(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  envelopeId: string,
  ownSealFence?: string,
): Promise<boolean> {
  // Tokens are never empty, so '' stands for "no fence of the caller's".
  const rows = await db.$queryRaw<Array<{ up: boolean }>>`
    SELECT ("sealFenceUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AND "status" IN ('SENT', 'IN_PROGRESS')
      AND "sealFenceToken" IS DISTINCT FROM ${ownSealFence ?? ''}) AS "up"
    FROM "envelope" WHERE "id" = ${envelopeId}`;
  return rows[0]?.up === true;
}

/**
 * Raise the envelope's seal fence, while it still awaits signatures: from the
 * commit on, every append to it is refused (and waits, see
 * `commitWithEnvelopeEvents`) until `lowerSealFence` or `leaseMs` (at most
 * `MAX_SEAL_FENCE_MS`) runs out. The chain lock is taken (row first, then
 * chain) only to let appends already holding it commit first, so once this
 * returns the chain head stays put; the lease starts once the lock is
 * granted, so waiting for it does not eat into the lease. Returns the fence's
 * token (random, so one completer can only ever lower its own fence), or null
 * (nothing raised) when the envelope no longer awaits signatures.
 */
export async function raiseSealFence(envelopeId: string, leaseMs: number): Promise<string | null> {
  if (!(leaseMs > 0 && leaseMs <= MAX_SEAL_FENCE_MS)) {
    throw new Error(`A seal fence lease must be between 0 and ${MAX_SEAL_FENCE_MS} ms`);
  }
  for (let busy = 0; ; busy++) {
    try {
      return await prisma.$transaction(async (tx) => {
        const token = randomUUID();
        const claimed = await tx.$executeRaw`
          UPDATE "envelope" SET "sealFenceToken" = ${token}
          WHERE "id" = ${envelopeId} AND "status" IN ('SENT', 'IN_PROGRESS')`;
        if (claimed === 0) return null;
        await lockEnvelopeChain(tx, envelopeId);
        await tx.$executeRaw`
          UPDATE "envelope"
          SET "sealFenceUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + ${`${leaseMs} milliseconds`}::interval
          WHERE "id" = ${envelopeId}`;
        return token;
      }, { timeout: CHAIN_LOCK_TIMEOUT_MS + 5_000 });
    } catch (err) {
      if (err instanceof EnvelopeChainBusyError && busy < CHAIN_BUSY_RETRIES) continue;
      throw err;
    }
  }
}

/** Lift the fence `raiseSealFence` returned `token` for, unless a newer one replaced it. */
export async function lowerSealFence(envelopeId: string, token: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "envelope" SET "sealFenceUntil" = NULL, "sealFenceToken" = NULL
    WHERE "id" = ${envelopeId} AND "sealFenceToken" = ${token}`;
}

/** One poll per envelope however many appends wait on it. */
const fenceWaits = new Map<string, Promise<void>>();

/** Resolve once the envelope's seal fence is down, or at `deadline`. Holds no connection between polls. */
function sealFenceLifted(envelopeId: string, deadline: number): Promise<void> {
  let wait = fenceWaits.get(envelopeId);
  if (!wait) {
    wait = (async () => {
      for (let delay = 25; Date.now() < deadline; delay = Math.min(delay * 2, 500)) {
        await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
        if (!(await sealFenceUp(prisma, envelopeId))) return;
      }
    })().finally(() => fenceWaits.delete(envelopeId));
    fenceWaits.set(envelopeId, wait);
  }
  return wait;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function advisoryLockKey(s: string): Promise<bigint> {
  const hex = (await sha256Hex(s)).slice(0, 16);
  // Convert first 64 bits of hash to a signed 64-bit int.
  return BigInt(`0x${hex}`) - (1n << 63n);
}

/** A stored audit event, as verification and the export read it. */
export type StoredAuditEvent = Awaited<ReturnType<typeof prisma.auditEvent.findMany>>[number];

/** Events read and verified at a time: what a verification or an export holds in memory, whatever the chain's length. */
export const CHAIN_PAGE_EVENTS = 250;
/** Events verified between two turns of the event loop. */
const VERIFY_YIELD_EVERY = 50;

/** The request a verification ran for went away (its abort signal fired). */
export class ChainVerifyAbortedError extends Error {
  constructor() {
    super('The request was abandoned before the audit trail was verified.');
    this.name = 'ChainVerifyAbortedError';
  }
}

/**
 * An envelope's events after `afterSeq` (from `seq` 1 by default) through
 * `throughSeq`, in order, a page (CHAIN_PAGE_EVENTS) at a time: each page is
 * one indexed range read, and the caller holds one page. The chain is
 * append-only, so bounding the read by a `seq` read beforehand gives the
 * chain as it was at that moment.
 */
export async function* auditEventPages(
  envelopeId: string,
  throughSeq: number,
  pageSize: number = CHAIN_PAGE_EVENTS,
  afterSeq = 0,
): AsyncGenerator<StoredAuditEvent[]> {
  for (let after = afterSeq; after < throughSeq; ) {
    const page = await prisma.auditEvent.findMany({
      where: { envelopeId, seq: { gt: after, lte: throughSeq } },
      orderBy: { seq: 'asc' },
      take: pageSize,
    });
    if (page.length === 0) return;
    yield page;
    after = page[page.length - 1]!.seq;
  }
}

function eventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The reason given when an org's chain has events and the key volume holds no key of the org to check them against. */
export const NO_TRUSTED_KEY_REASON = 'no signing key of this organisation is on the key volume, so no signature could be checked';

export interface ChainVerification {
  ok: boolean;
  brokenAtSeq?: number;
  reason?: string;
}

/** A verification, with the chain it was made of: its length and head when it began, which later appends do not change. */
export interface VerifiedChain {
  verification: ChainVerification;
  length: number;
  head: { seq: number; eventHash: string } | null;
}

/**
 * Where a verification stopped at its `maxEvents` (`verifyEnvelopeChainSlice`)
 * goes on from: the chain as it was when the verification began (its length
 * and head, which later appends do not change), the last `seq` covered and
 * the hash the next event must follow. Plain data, handed back as it is.
 */
export interface ChainVerifyResume {
  length: number;
  head: { seq: number; eventHash: string };
  afterSeq: number;
  prevHash: string;
  /** Events checked so far. */
  verified: number;
}

/** One slice of a verification: the verdict, or where the next slice goes on from. */
export type ChainVerifyStep = { done: true; chain: VerifiedChain } | { done: false; resume: ChainVerifyResume };

/**
 * Verify the chain end-to-end for a single envelope: every event's
 * eventHash matches its body and prevHash (and, for an event recorded since
 * body version 2, its stored time), the chain is unbroken by
 * sequential prevHash references, and every event carries a valid signature
 * by the key it names (`signedByKeyId`), which must be a key of the org that
 * the key volume vouches for (`getOrgVerifyKeys`): active or revoked, so a
 * chain that spans a key rotation verifies, but never a key known from the
 * database alone. There is no hash-only mode: an event without a signature,
 * or signed by a key the volume does not hold, breaks the chain there, and
 * a chain of an org with no trusted key at all is not verified (`ok: false`
 * with a reason and no `brokenAtSeq`), which is not success.
 *
 * The cost is one hash and one Ed25519 verification per event, about a
 * millisecond each in this process: some 11 s for a chain at the seal
 * ceiling of 10,000 events, against 0.06 s for the 41 events of the longest
 * real chain. The chain is read a page at a time, so memory is one page
 * whatever its length, and the event loop gets a turn every
 * VERIFY_YIELD_EVERY events. Callers that serve requests run it inside
 * `withChainVerification` (verify-gate.ts), which bounds how many run at
 * once and for whom. `signal`: stop, with `ChainVerifyAbortedError`, when
 * the request went away.
 */
export async function verifyEnvelopeChainPaged(
  envelopeId: string,
  options: { signal?: AbortSignal; pageSize?: number } = {},
): Promise<VerifiedChain> {
  let step = await verifyEnvelopeChainSlice(envelopeId, options);
  while (!step.done) step = await verifyEnvelopeChainSlice(envelopeId, { ...options, resume: step.resume });
  return step.chain;
}

/**
 * `verifyEnvelopeChainPaged`, a slice at a time: the same checks of the same
 * events in the same order, stopping after at most `maxEvents` of them
 * (unbounded by default) with where to go on from (`resume`), so a caller
 * can verify a chain of any length in slices of bounded cost, each in a
 * place of its own in the verification gate, giving the place up between
 * them. Pass `resume` back as it came to verify the next slice; the verdict
 * comes with the slice that reaches the head the first one read. Each slice
 * reads the org's keys again (a key the volume stops vouching for meanwhile
 * fails the slices after), and holds one page of events, like the whole.
 */
export async function verifyEnvelopeChainSlice(
  envelopeId: string,
  options: { signal?: AbortSignal; pageSize?: number; maxEvents?: number; resume?: ChainVerifyResume } = {},
): Promise<ChainVerifyStep> {
  const verdict = (chain: VerifiedChain): ChainVerifyStep => ({ done: true, chain });
  const envelope = await prisma.envelope.findUnique({
    where: { id: envelopeId },
    select: { orgId: true },
  });
  if (!envelope) return verdict({ verification: { ok: false, reason: 'envelope not found' }, length: 0, head: null });

  const keys = await getOrgVerifyKeys(envelope.orgId);

  let from = options.resume;
  if (!from) {
    const head = await prisma.auditEvent.findFirst({
      where: { envelopeId },
      orderBy: { seq: 'desc' },
      select: { seq: true, eventHash: true },
    });
    if (!head) return verdict({ verification: { ok: true }, length: 0, head: null });
    const length = await prisma.auditEvent.count({ where: { envelopeId, seq: { lte: head.seq } } });
    from = { length, head, afterSeq: 0, prevHash: GENESIS_PREV_HASH, verified: 0 };
  }
  const { length, head } = from;
  // Events exist and nothing can check their signatures: said as such, never as a verified chain.
  if (keys.trusted.size === 0) {
    return verdict({ verification: { ok: false, reason: NO_TRUSTED_KEY_REASON }, length, head });
  }
  const broken = (e: StoredAuditEvent, reason: string): ChainVerifyStep => verdict({
    verification: { ok: false, brokenAtSeq: e.seq, reason },
    length,
    head,
  });

  let prev = from.prevHash;
  let done = from.verified;
  const most = options.maxEvents === undefined ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(options.maxEvents));
  // By `seq`, which runs from 1 without a gap in a sound chain: a gap is a
  // prevHash mismatch at the event after it, in whichever slice that falls.
  const throughSeq = Math.min(head.seq, from.afterSeq + most);
  for await (const page of auditEventPages(envelopeId, throughSeq, options.pageSize, from.afterSeq)) {
    for (const e of page) {
      if (++done % VERIFY_YIELD_EVERY === 0) await eventLoopTurn();
      if (options.signal?.aborted) throw new ChainVerifyAbortedError();
      if (e.prevHash !== prev) return broken(e, 'prevHash mismatch');
      // Either body version: an event keeps the one it was signed in. A
      // version-2 event whose stored time is not the signed one matches neither.
      if (!(await auditEventHashVersion(storedAuditEventBody(e), auditEventTime(e.createdAt), e.eventHash))) {
        return broken(e, 'eventHash mismatch');
      }
      if (!e.signature) return broken(e, 'event signature missing');
      const verifier = keys.trusted.get(e.signedByKeyId);
      if (!verifier) {
        return broken(e, keys.untrusted.has(e.signedByKeyId) ? 'event signed by a key that is not on the key volume' : 'event signed by an unknown key');
      }
      const sigOk = await verifyHexSignature({
        publicKey: verifier.publicKey,
        hexHash: e.eventHash,
        hexSignature: e.signature,
      });
      if (!sigOk) return broken(e, 'event signature invalid');
      prev = e.eventHash;
    }
  }
  if (throughSeq < head.seq) {
    return { done: false, resume: { length, head, afterSeq: throughSeq, prevHash: prev, verified: done } };
  }
  return verdict({ verification: { ok: true }, length, head });
}

/** `verifyEnvelopeChainPaged`, for a caller that wants the verdict alone. */
export async function verifyEnvelopeChain(envelopeId: string): Promise<ChainVerification> {
  return (await verifyEnvelopeChainPaged(envelopeId)).verification;
}
