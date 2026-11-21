const DEFAULT_WINDOW_MINUTES = 60;

/**
 * The base window of the audit chain's thinning of share-link views
 * (`envelope.share_viewed` in EVENT_POLICY, src/lib/audit/chain-budget.ts,
 * which is the one rule for whether a view is recorded): a link and address
 * whose last RECORDED view is younger than this adds no event. Resolved from
 * `SHARE_VIEW_AUDIT_WINDOW_MINUTES`, defaulting (and falling back) to 60
 * minutes for any missing, non-numeric, or non-positive value. Reads
 * `process.env` directly (same reasoning as `src/lib/mail/allowlist.ts:19-20`)
 * so this stays a pure, dependency-free module that is testable without a
 * database or the validated app env.
 */
export function resolveShareViewWindowMs(): number {
  const raw = process.env.SHARE_VIEW_AUDIT_WINDOW_MINUTES;
  const parsed = raw === undefined ? NaN : Number(raw);
  const minutes = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WINDOW_MINUTES;
  return minutes * 60 * 1000;
}
