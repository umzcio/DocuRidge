/**
 * Stored files a request of this process is about to name in a new row.
 *
 * Uploads are content-addressed (`<orgId>/<sha256>.pdf`): an upload of bytes
 * that are already stored writes nothing, and its new row names the file that
 * is there. Between that and the row's commit, no new row names the file, and
 * reclaiming a deleted draft that held the same bytes (storage-reclaim.ts)
 * would remove it from under the new row. So `storePrepared` pins the paths
 * it is about to have named, and reclaiming leaves a path alone that was
 * pinned after the dead row that names it was made: a pin from before (the
 * upload that made that very row) protects nobody. A pin lasts longer than
 * any request that stores a file runs; a file left by a request that failed
 * is not lost to the sweep, the pin only expires.
 *
 * In this process only; the operator's sweep, in a process of its own, goes
 * by the file's time instead (`storePrepared` marks an existing file as used).
 * A pin's time is this process's clock and a row's is the database's
 * (`@default(now())`): the two share the host's clock in the shipped
 * docker-compose.yml.
 */

/** Longer than any request that stores files (a builder Save/Send is at most 100 s by default). */
export const STORED_PATH_PIN_MS = 15 * 60_000;

const PINS = Symbol.for('docuridge.storagePins');
/** `<orgId>\n<path>` -> when it was last pinned (ms). */
const pins = ((globalThis as Record<symbol, unknown>)[PINS] ??= new Map()) as Map<string, number>;

/** Pin `relativePaths` (under UPLOADS_DIR, `<orgId>/...`) of `orgId` now. */
export function pinStoredPaths(orgId: string, relativePaths: readonly string[], now: number = Date.now()): void {
  for (const path of relativePaths) pins.set(`${orgId}\n${path}`, now);
  if (pins.size > 10_000) {
    for (const [key, at] of pins) if (now - at >= STORED_PATH_PIN_MS) pins.delete(key);
  }
}

/**
 * Whether a request of this process may be about to name `relativePath`:
 * it was pinned in the last STORED_PATH_PIN_MS, and after `after` (ms) when
 * given, the time the newest row reclaiming would remove it for was made.
 */
export function isStoredPathPinned(orgId: string, relativePath: string, after?: number, now: number = Date.now()): boolean {
  const key = `${orgId}\n${relativePath}`;
  const at = pins.get(key);
  if (at === undefined) return false;
  if (now - at >= STORED_PATH_PIN_MS) {
    pins.delete(key);
    return false;
  }
  return after === undefined || at > after;
}

/** Forget every pin (tests). */
export function clearStoredPathPins(): void {
  pins.clear();
}
