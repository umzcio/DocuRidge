import { GENESIS_PREV_HASH, hashAuditEventBody } from './canonical';
import type { StoredAuditEvent } from './envelope';

/**
 * The audit JSON export's body (dashboard/envelopes/[id]/audit.json), written
 * as a stream so a long chain is never held whole.
 */

/** One event as the export shows it. */
function exportedEvent(e: StoredAuditEvent) {
  return {
    seq: e.seq,
    type: e.type,
    createdAt: e.createdAt.toISOString(),
    actor: { userId: e.actorUserId, recipientId: e.actorRecipientId, email: e.actorEmail, name: e.actorName },
    ipAddress: e.ipAddress,
    userAgent: e.userAgent,
    data: e.data,
    prevHash: e.prevHash,
    eventHash: e.eventHash,
    signature: e.signature,
    signedByKeyId: e.signedByKeyId,
  };
}

/** The chain's rows are not the ones its verification covered: the export stops rather than ship them as verified. */
export class AuditExportChangedError extends Error {
  constructor() {
    super('The audit trail changed while it was being exported.');
    this.name = 'AuditExportChangedError';
  }
}

/** How `JSON.stringify(payload, null, 2)` ends when `chain.events`, the last key of the last object, is empty. */
const EMPTY_EVENTS_TAIL = '"events": []\n  }\n}';
/** The indentation of an element of `chain.events` in that output. */
const EVENT_INDENT = '      ';

/**
 * The export, byte for byte what `JSON.stringify({ ...payload, chain: {
 * ...chain, events } }, null, 2)` would be, without ever holding the events
 * or their JSON whole: everything but the events is serialized at once (it
 * is small), then the events are read a page at a time (`pages`) and each
 * is written as it would appear inside the array. `payload.chain.events`
 * must be empty and last, which `exportStream` checks.
 *
 * `verified`: the export says its chain verified, and that verdict was
 * reached on an earlier read of the rows. So the rows are checked again as
 * they are written, against the head that verdict covered: each event's
 * hash is recomputed from the event as read now, each `prevHash` must be
 * the hash before it (the first follows the genesis hash), `seq` must run
 * from 1 without a gap, and the last hash must be `headHash`. Signatures
 * are over those hashes, and were checked with the verdict. A row changed,
 * added or removed between the two reads therefore never ships under
 * `ok: true`: the stream fails (`AuditExportChangedError`, after
 * `onChanged`) before the offending page is written, so the client is left
 * with a truncated file that is not JSON, never a complete one. Omit it for
 * a chain whose verdict is not ok: its rows are exported as they are.
 */
export function exportStream(
  payload: { chain: { events: never[] } & Record<string, unknown> } & Record<string, unknown>,
  pages: AsyncIterable<StoredAuditEvent[]>,
  verified?: { headHash: string | null; onChanged?: (detail: { seq: number | null; reason: string }) => void },
): ReadableStream<Uint8Array> {
  const whole = JSON.stringify(payload, null, 2);
  if (!whole.endsWith(EMPTY_EVENTS_TAIL)) throw new Error('The audit export no longer ends with its events');
  const encoder = new TextEncoder();
  const iterator = pages[Symbol.asyncIterator]();
  let written = 0;
  let started = false;
  let prevHash = GENESIS_PREV_HASH;
  const changed = (seq: number | null, reason: string) => {
    verified?.onChanged?.({ seq, reason });
    return new AuditExportChangedError();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        let chunk = '';
        if (!started) {
          started = true;
          chunk = whole.slice(0, whole.length - EMPTY_EVENTS_TAIL.length);
        }
        const next = await iterator.next();
        if (next.done) {
          if (verified && (written === 0 ? verified.headHash !== null : prevHash !== verified.headHash)) {
            throw changed(null, 'the chain no longer ends at the head that was verified');
          }
          chunk += written === 0 ? EMPTY_EVENTS_TAIL : '\n    ]\n  }\n}';
          controller.enqueue(encoder.encode(chunk));
          controller.close();
          return;
        }
        for (const event of next.value) {
          if (verified) {
            if (event.seq !== written + 1) throw changed(event.seq, 'an event is missing or out of order');
            if (event.prevHash !== prevHash) throw changed(event.seq, 'prevHash mismatch');
            const hash = await hashAuditEventBody({
              envelopeId: event.envelopeId, seq: event.seq, type: event.type, actorUserId: event.actorUserId,
              actorRecipientId: event.actorRecipientId, actorEmail: event.actorEmail, actorName: event.actorName,
              ipAddress: event.ipAddress, userAgent: event.userAgent, data: event.data ?? null, prevHash: event.prevHash,
            });
            if (hash !== event.eventHash) throw changed(event.seq, 'eventHash mismatch');
            prevHash = event.eventHash;
          }
          chunk += written === 0 ? '"events": [\n' : ',\n';
          chunk += EVENT_INDENT + JSON.stringify(exportedEvent(event), null, 2).replace(/\n/g, `\n${EVENT_INDENT}`);
          written += 1;
        }
        controller.enqueue(encoder.encode(chunk));
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}
