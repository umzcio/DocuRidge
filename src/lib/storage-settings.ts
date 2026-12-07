/**
 * STORAGE_ORG_QUOTAS read and checked (storage-quota.ts uses it, env.ts
 * refuses a malformed value at boot). Leaf module: no imports.
 *
 * `<organisation slug or id>=<bytes>`, comma-separated. 0 lets the
 * organisation store nothing more (what it holds stays until removed).
 */

/** The budgets STORAGE_ORG_QUOTAS sets apart, by slug or id. */
export function parseOrgQuotas(raw: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const entry of raw.split(',').map((e) => e.trim()).filter(Boolean)) {
    const at = entry.lastIndexOf('=');
    const key = entry.slice(0, at).trim();
    const value = entry.slice(at + 1).trim();
    if (at > 0 && key !== '' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) out.set(key, Number(value));
  }
  return out;
}

/** Why a STORAGE_ORG_QUOTAS value cannot be used, or null. */
export function orgQuotasProblem(raw: string): string | null {
  const seen = new Set<string>();
  for (const entry of raw.split(',').map((e) => e.trim()).filter(Boolean)) {
    const at = entry.lastIndexOf('=');
    const key = at > 0 ? entry.slice(0, at).trim() : '';
    const value = at > 0 ? entry.slice(at + 1).trim() : '';
    if (key === '' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      return `"${entry}" is not <organisation slug or id>=<bytes>`;
    }
    if (seen.has(key)) return `${key} is listed twice`;
    seen.add(key);
  }
  return null;
}
