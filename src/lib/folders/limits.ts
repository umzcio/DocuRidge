/**
 * Bounds on an organisation's folders.
 *
 * Open registration makes every new user an admin of their own org, so the
 * number of folders is attacker-chosen, and every dashboard page lists them
 * (the sidebar, the envelope page's folder picker). So folders are capped
 * per org where they are created, and every list of them reads a fixed
 * number of rows however many exist, with search and pages for the rest.
 *
 * Leaf module: reads its one setting from `process.env` directly (matching
 * `webhooks/limits.ts`) so it stays usable in tests without a validated app env.
 */

/** Default for `FOLDER_MAX_PER_ORG`. */
export const DEFAULT_FOLDER_MAX_PER_ORG = 500;

/**
 * Live (not deleted) folders one org may hold. An org that already holds
 * more (a limit the operator lowered) keeps them, and can rename and delete
 * them, but cannot create another until it is under the limit.
 */
export function folderMaxPerOrg(): number {
  const raw = process.env.FOLDER_MAX_PER_ORG;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_FOLDER_MAX_PER_ORG;
}

/**
 * Folders any one list reads and renders: the sidebar, the folder picker
 * and each page of the folders page. The sidebar and the picker show the
 * first this many by name and point to search for the rest.
 */
export const FOLDER_LIST_MAX = 50;

/** Longest search text the folder lists take (a folder name is at most 80 characters). */
export const FOLDER_SEARCH_MAX_LENGTH = 80;
