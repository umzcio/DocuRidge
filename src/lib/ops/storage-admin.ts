/**
 * The operator's storage tool (DEPLOYMENT.md §12), bundled as
 * storage-admin.cjs (scripts/storage-admin.ts) and run in the app container:
 *
 *   storage-admin.cjs usage
 *       What each organisation holds on the data volume and has awaiting its
 *       seals, against its budget, largest first; and the volume's free space,
 *       reserve and the room the seals to come will take.
 *   storage-admin.cjs sweep [--apply] [--org <slug or id>] [--closed-older-than-days <n>]
 *       What reclaiming would give back (with --apply: does it): documents
 *       only deleted drafts and templates held, files no row names (a day
 *       old), and, with --closed-older-than-days, what only envelopes voided,
 *       declined or expired that long ago hold. Never what a sent envelope
 *       that is not closed holds, nor a sealed file, nor an audit event.
 *   storage-admin.cjs stamp-usage [--apply] [--org <slug or id>]
 *       Each organisation's recorded STAMP image bytes (the budget,
 *       ORG_STAMP_IMAGE_MAX_BYTES) beside what its field rows hold; with
 *       --apply, sets the record to what is stored.
 *   storage-admin.cjs purge-org <slug or id> [--apply]
 *       Remove every stored file of one organisation, mark its document rows
 *       deleted and switch its public forms off. Its envelopes can no longer
 *       be signed, sealed or read. Without --apply, says what it would remove.
 *
 * Prints sizes and ids, never a document's content or title.
 */
import { purgeOrgStorage, storageUsage, sweepStorage } from '../storage-reclaim';
import { prisma } from '../prisma';
import { recountOrgStampUsage } from '../envelopes/stamp-budget';

export interface StorageAdminIo {
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const USAGE =
  'usage: storage-admin.cjs usage\n' +
  '       storage-admin.cjs sweep [--apply] [--org <slug or id>] [--closed-older-than-days <n>]\n' +
  '       storage-admin.cjs stamp-usage [--apply] [--org <slug or id>]\n' +
  '       storage-admin.cjs purge-org <slug or id> [--apply]';

/** Bytes for a person: 1.5 GiB, 12.0 MiB, 900 B. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function flagValue(argv: string[], flag: string): string | undefined | null {
  const at = argv.indexOf(flag);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  return value === undefined || value.startsWith('--') ? null : value;
}

export async function main(argv: string[], io: StorageAdminIo = {}): Promise<number> {
  const out = io.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const [command, ...rest] = argv;
  const apply = rest.includes('--apply');

  if (command === 'usage') {
    const { orgs, volume } = await storageUsage();
    out('organisation (slug)  id  stored  awaiting seals  budget  used');
    for (const o of orgs) {
      const used = o.quotaBytes > 0 ? `${Math.round(((o.storedBytes + o.pendingSealBytes) / o.quotaBytes) * 100)}%` : 'budget 0';
      out(
        `${o.slug}  ${o.orgId}  ${formatBytes(o.storedBytes)}  ${formatBytes(o.pendingSealBytes)}  ${formatBytes(o.quotaBytes)}  ${used}`,
      );
    }
    out(
      `volume: ${formatBytes(volume.freeBytes)} free; reserve ${formatBytes(volume.reserveBytes)}; ` +
        `awaiting seals ${formatBytes(volume.pendingSealBytes)}`,
    );
    if (volume.freeBytes !== null && volume.freeBytes < volume.reserveBytes + volume.pendingSealBytes) {
      out('volume: LOW. Uploads, attachments and sends are refused until space is freed (DEPLOYMENT.md §12).');
    }
    return 0;
  }

  if (command === 'sweep') {
    const days = flagValue(rest, '--closed-older-than-days');
    const org = flagValue(rest, '--org');
    if (days === null || org === null || (days !== undefined && !/^\d+$/.test(days))) {
      err(USAGE);
      return 2;
    }
    let orgId: string | undefined;
    if (org !== undefined) {
      const found = await prisma.organisation.findFirst({ where: { OR: [{ id: org }, { slug: org }] }, select: { id: true } });
      if (!found) {
        err(`no organisation ${org}`);
        return 2;
      }
      orgId = found.id;
    }
    const reports = await sweepStorage({
      apply,
      orgId,
      ...(days !== undefined ? { closedOlderThanDays: Number(days) } : {}),
    });
    let total = 0;
    for (const [id, r] of reports) {
      const bytes = r.bytes + r.unnamedBytes + r.attachmentBytes;
      total += bytes;
      if (bytes === 0 && r.rows === 0) continue;
      out(
        `${id}: ${r.rows} document row(s) no envelope will use, ${r.files} of their files (${formatBytes(r.bytes)}), ` +
          `${r.kept} kept (named by another row, or in use); ${r.unnamedFiles} file(s) no row names (${formatBytes(r.unnamedBytes)})` +
          (days !== undefined ? `; ${r.attachmentFiles} attachment(s) of closed envelopes (${formatBytes(r.attachmentBytes)})` : ''),
      );
    }
    out(`${apply ? 'removed' : 'would remove'} ${formatBytes(total)}${apply ? '' : ' (dry run: add --apply)'}`);
    return 0;
  }

  if (command === 'stamp-usage') {
    const org = flagValue(rest, '--org');
    if (org === null) {
      err(USAGE);
      return 2;
    }
    let orgId: string | undefined;
    if (org !== undefined) {
      const found = await prisma.organisation.findFirst({ where: { OR: [{ id: org }, { slug: org }] }, select: { id: true } });
      if (!found) {
        err(`no organisation ${org}`);
        return 2;
      }
      orgId = found.id;
    }
    const counts = await recountOrgStampUsage({ orgId, apply });
    out('organisation (slug)  id  recorded  stored');
    let differ = 0;
    for (const c of counts) {
      if (c.recorded !== c.stored) differ++;
      out(`${c.slug}  ${c.orgId}  ${formatBytes(c.recorded)}  ${formatBytes(c.stored)}${c.recorded === c.stored ? '' : apply ? '  (set)' : '  (differs)'}`);
    }
    out(`${differ} organisation(s) ${apply ? 'set to what is stored' : 'differ (dry run: add --apply to set them)'}`);
    return 0;
  }

  if (command === 'purge-org') {
    const key = rest.find((a) => !a.startsWith('--'));
    if (!key) {
      err(USAGE);
      return 2;
    }
    const report = await purgeOrgStorage(key, { apply });
    if (!report) {
      err(`no organisation ${key}`);
      return 2;
    }
    out(
      `${report.slug} (${report.orgId}): ${apply ? 'removed' : 'would remove'} ${formatBytes(report.bytes)}, ` +
        `${apply ? 'marked' : 'would mark'} ${report.rows} document row(s) deleted, ` +
        `${apply ? 'switched off' : 'would switch off'} ${report.publicForms} public form(s)` +
        (apply ? '' : ' (dry run: add --apply)'),
    );
    if (apply) out('Set its budget to 0 in STORAGE_ORG_QUOTAS, or it can store again (DEPLOYMENT.md §12).');
    return 0;
  }

  err(USAGE);
  return 2;
}
