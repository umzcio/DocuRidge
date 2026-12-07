/**
 * Pipeline exports running at once in this process. A download streams a
 * batch at a time (query.ts), so each costs one batch of memory for as long
 * as its client takes to read it; these caps are what stop parallel
 * requests from adding batch upon batch. Past them the request is refused,
 * not queued: the person can download again once the running one is done.
 */

/** Exports one user may have running at once. */
export const PIPELINE_EXPORTS_PER_USER = 1;
/** Exports one organisation may have running at once, all its users together. */
export const PIPELINE_EXPORTS_PER_ORG = 2;
/**
 * A slot is given back when its stream ends or its client goes away; this
 * is the longest one is held should neither ever be reported, so a lost
 * notice cannot shut a user out of exports for good.
 */
export const PIPELINE_EXPORT_SLOT_MAX_MS = 10 * 60_000;

const byUser = new Map<string, number>();
const byOrg = new Map<string, number>();

function add(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next > 0) map.set(key, next);
  else map.delete(key);
}

/**
 * Claim a slot for one export, or null when the user or the organisation
 * already has as many running as it may. The returned function gives the
 * slot back; calling it again does nothing.
 */
export function claimPipelineExportSlot(orgId: string, userId: string): (() => void) | null {
  const userKey = `${orgId}:${userId}`;
  if ((byUser.get(userKey) ?? 0) >= PIPELINE_EXPORTS_PER_USER) return null;
  if ((byOrg.get(orgId) ?? 0) >= PIPELINE_EXPORTS_PER_ORG) return null;
  add(byUser, userKey, 1);
  add(byOrg, orgId, 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    add(byUser, userKey, -1);
    add(byOrg, orgId, -1);
  };
  const timer = setTimeout(release, PIPELINE_EXPORT_SLOT_MAX_MS);
  timer.unref?.();
  return release;
}
