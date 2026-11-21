/**
 * Delivery-history rows, as an org admin is shown them.
 *
 * Webhooks are best effort, so the history is where an admin finds out what
 * did not arrive: failures, suspensions, and the counted notes the
 * dispatcher writes for events it dropped or skipped (`dispatch.ts`).
 *
 * The stored `error` is written for operators. Two kinds are not shown as
 * stored: why a target was refused (which internal range a name resolved to
 * is the DNS oracle `WEBHOOK_TARGET_REFUSED_MESSAGE` exists to close), and
 * raw network error text (it names addresses and is of no use to an admin).
 */

/** How many of a subscription's newest rows the admin page shows. */
export const WEBHOOK_HISTORY_SHOWN = 5;

export interface WebhookCallView {
  ok: boolean;
  text: string;
}

const REFUSED_TEXT = 'Not delivered: the URL no longer points at a public address.';
const UNREACHABLE_TEXT = 'Not delivered: could not connect to the receiver.';

export function describeWebhookCall(payload: unknown, responseStatus: number | null): WebhookCallView {
  const fields = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const error = typeof fields.error === 'string' ? fields.error : null;
  if (error === null) {
    return responseStatus !== null && responseStatus >= 200 && responseStatus < 300
      ? { ok: true, text: `Delivered (HTTP ${responseStatus}).` }
      : { ok: false, text: 'Not delivered.' };
  }

  let text: string;
  const http = /^HTTP (\d{3})$/.exec(error);
  if (http) text = `Not delivered: the receiver answered HTTP ${http[1]}.`;
  else if (error.startsWith('refused target')) text = REFUSED_TEXT;
  // The dispatcher's own fixed sentences (with counts): safe to show as written.
  else if (/^not delivered: [\w ,.]{1,160}$/.test(error)) text = `N${error.slice(1)}.`;
  else if (/^no response within [\d.]+ s$/.test(error)) text = `Not delivered: ${error}.`;
  else text = UNREACHABLE_TEXT;

  const suspended = fields.suspendedForSeconds;
  if (typeof suspended === 'number' && Number.isFinite(suspended) && suspended > 0) {
    const minutes = Math.max(1, Math.round(suspended / 60));
    text += ` Suspended for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} after repeated failures; events in that time are skipped.`;
  }
  return { ok: false, text };
}
