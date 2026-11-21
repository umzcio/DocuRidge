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
 */
export function exportStream(
  payload: { chain: { events: never[] } & Record<string, unknown> } & Record<string, unknown>,
  pages: AsyncIterable<StoredAuditEvent[]>,
): ReadableStream<Uint8Array> {
  const whole = JSON.stringify(payload, null, 2);
  if (!whole.endsWith(EMPTY_EVENTS_TAIL)) throw new Error('The audit export no longer ends with its events');
  const encoder = new TextEncoder();
  const iterator = pages[Symbol.asyncIterator]();
  let written = 0;
  let started = false;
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
          chunk += written === 0 ? EMPTY_EVENTS_TAIL : '\n    ]\n  }\n}';
          controller.enqueue(encoder.encode(chunk));
          controller.close();
          return;
        }
        for (const event of next.value) {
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
