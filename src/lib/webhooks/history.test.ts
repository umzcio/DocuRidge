import { describe, it, expect } from 'vitest';
import { describeWebhookCall } from './history';

describe('describeWebhookCall', () => {
  it('shows a delivery', () => {
    expect(describeWebhookCall({ event: 'envelope.sent', envelopeId: 'env_1' }, 200)).toEqual({
      ok: true,
      text: 'Delivered (HTTP 200).',
    });
  });

  it.each([
    [{ error: 'HTTP 500' }, 'Not delivered: the receiver answered HTTP 500.'],
    [{ error: 'no response within 5 s' }, 'Not delivered: no response within 5 s.'],
    [
      { error: 'not delivered: 50 events dropped, delivery queue full' },
      'Not delivered: 50 events dropped, delivery queue full.',
    ],
    [
      { error: 'not delivered: 20 events skipped while suspended' },
      'Not delivered: 20 events skipped while suspended.',
    ],
    [
      { error: 'not delivered: 3 events skipped, the receiver answers more slowly than events arrive' },
      'Not delivered: 3 events skipped, the receiver answers more slowly than events arrive.',
    ],
    [{ error: 'not delivered: name resolution busy' }, 'Not delivered: name resolution busy.'],
    [
      { error: 'not delivered: 5 events dropped, the webhook was paused or deleted' },
      'Not delivered: 5 events dropped, the webhook was paused or deleted.',
    ],
    [
      { error: 'not delivered: 2 events dropped, too many organisations had deliveries queued' },
      'Not delivered: 2 events dropped, too many organisations had deliveries queued.',
    ],
    [
      { error: 'not delivered: 1 event dropped, the settings of the webhook could not be read' },
      'Not delivered: 1 event dropped, the settings of the webhook could not be read.',
    ],
  ])('shows what the dispatcher recorded for %j', (payload, text) => {
    expect(describeWebhookCall(payload, null)).toEqual({ ok: false, text });
  });

  it('says how long a suspension lasts', () => {
    expect(describeWebhookCall({ error: 'HTTP 503', suspendedForSeconds: 120 }, null).text).toBe(
      'Not delivered: the receiver answered HTTP 503. Suspended for 2 minutes after repeated failures; events in that time are skipped.',
    );
  });

  it('SECURITY: never says which kind of address a refused name resolved to', () => {
    const shown = ['loopback', 'private_address', 'link_local', 'unresolvable', 'non_public_hostname'].map(
      (reason) => describeWebhookCall({ error: `refused target (${reason})` }, null).text,
    );
    expect(new Set(shown)).toEqual(new Set(['Not delivered: the URL no longer points at a public address.']));
  });

  it('SECURITY: shows no raw network error text', () => {
    for (const error of [
      'connect ECONNREFUSED 203.0.113.9:8443',
      'getaddrinfo EAI_AGAIN db.internal',
      'not delivered: <script>alert(1)</script>',
      'x'.repeat(5000),
    ]) {
      expect(describeWebhookCall({ error }, null)).toEqual({
        ok: false,
        text: 'Not delivered: could not connect to the receiver.',
      });
    }
  });

  it('copes with rows of any shape', () => {
    expect(describeWebhookCall(null, null)).toEqual({ ok: false, text: 'Not delivered.' });
    expect(describeWebhookCall('text', 500)).toEqual({ ok: false, text: 'Not delivered.' });
    expect(describeWebhookCall({ error: 7 }, 204)).toEqual({ ok: true, text: 'Delivered (HTTP 204).' });
  });
});
