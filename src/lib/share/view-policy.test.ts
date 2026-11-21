import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { resolveShareViewWindowMs } from './view-policy';

/**
 * The window alone lives here. Whether a share-link view is recorded is the
 * audit chain's rule (`envelope.share_viewed` in EVENT_POLICY), tested in
 * src/lib/audit/chain-budget.test.ts; the page's own gate on the row's
 * `lastViewedAt`, which let one viewer keep every later view off the chain,
 * is gone (src/app/share/[token]/page.test.ts).
 */
const ORIGINAL_WINDOW_ENV = process.env.SHARE_VIEW_AUDIT_WINDOW_MINUTES;
const MINUTE_MS = 60 * 1000;

describe('resolveShareViewWindowMs', () => {
  beforeEach(() => {
    delete process.env.SHARE_VIEW_AUDIT_WINDOW_MINUTES;
  });

  afterAll(() => {
    if (ORIGINAL_WINDOW_ENV === undefined) {
      delete process.env.SHARE_VIEW_AUDIT_WINDOW_MINUTES;
    } else {
      process.env.SHARE_VIEW_AUDIT_WINDOW_MINUTES = ORIGINAL_WINDOW_ENV;
    }
  });

  it('defaults to 60 minutes in milliseconds', () => {
    expect(resolveShareViewWindowMs()).toBe(60 * MINUTE_MS);
  });

  it('honors an explicit valid window', () => {
    process.env.SHARE_VIEW_AUDIT_WINDOW_MINUTES = '5';
    expect(resolveShareViewWindowMs()).toBe(5 * MINUTE_MS);
  });

  it.each(['not-a-number', '0', '-5', ''])('falls back to 60 minutes for %j and does not throw', (value) => {
    process.env.SHARE_VIEW_AUDIT_WINDOW_MINUTES = value;
    expect(resolveShareViewWindowMs()).toBe(60 * MINUTE_MS);
  });
});
