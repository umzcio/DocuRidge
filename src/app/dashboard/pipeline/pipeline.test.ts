import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EnvelopeStatus } from '@prisma/client';

const { findMany, count } = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  prisma: { envelope: { findMany, count } },
}));

import {
  resolveStatuses,
  buildPipelineWhere,
  daysSince,
  currentSigners,
  toPipelineRow,
  toCsv,
  pipelineQuery,
  pipelineExportBatches,
  pipelineCsvStream,
  PIPELINE_PAGE_SIZE,
  PIPELINE_EXPORT_BATCH_ROWS,
  PIPELINE_EXPORT_MAX_ROWS,
  PIPELINE_SELECT,
} from './query';

describe('resolveStatuses', () => {
  it('defaults to SENT + IN_PROGRESS when unset or blank', () => {
    expect(resolveStatuses(undefined)).toEqual(['SENT', 'IN_PROGRESS']);
    expect(resolveStatuses('')).toEqual(['SENT', 'IN_PROGRESS']);
    expect(resolveStatuses('  ')).toEqual(['SENT', 'IN_PROGRESS']);
  });

  it('ALL means every status except DRAFT', () => {
    const all = resolveStatuses('ALL');
    expect(all).not.toContain('DRAFT');
    expect(all).toEqual(expect.arrayContaining(['SENT', 'IN_PROGRESS', 'COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED']));
  });

  it('accepts a single valid status', () => {
    expect(resolveStatuses('COMPLETED')).toEqual(['COMPLETED']);
  });

  it('falls back to the default for unknown values', () => {
    expect(resolveStatuses('BOGUS')).toEqual(['SENT', 'IN_PROGRESS']);
    expect(resolveStatuses('draft')).toEqual(['SENT', 'IN_PROGRESS']); // case-sensitive enum
  });
});

describe('buildPipelineWhere', () => {
  it('always pins orgId and excludes deleted/non-documents', () => {
    const where = buildPipelineWhere('org_1', {});
    expect(where.orgId).toBe('org_1');
    expect(where.deletedAt).toBeNull();
    expect(where.type).toBe('DOCUMENT');
    expect(where.status).toEqual({ in: ['SENT', 'IN_PROGRESS'] });
  });

  it('scopes the sender text search to the creator name/email', () => {
    const where = buildPipelineWhere('org_1', { sender: 'Ada' });
    expect(where.createdBy).toEqual({
      OR: [
        { name: { contains: 'Ada', mode: 'insensitive' } },
        { email: { contains: 'ada', mode: 'insensitive' } },
      ],
    });
  });

  it('supports an exact senderId filter', () => {
    const where = buildPipelineWhere('org_1', { senderId: 'u_1' });
    expect(where.createdById).toBe('u_1');
  });

  it('applies the sent-date range, with `to` covering the whole day', () => {
    const where = buildPipelineWhere('org_1', { from: '2026-08-01', to: '2026-08-31' });
    expect(where.sentAt).toEqual({
      gte: new Date('2026-08-01T00:00:00.000Z'),
      lte: new Date('2026-08-31T23:59:59.999Z'),
    });
  });

  it('ignores malformed dates', () => {
    const where = buildPipelineWhere('org_1', { from: 'not-a-date', to: '2026-13-99' });
    expect(where.sentAt).toBeUndefined();
  });

  it('never lets a filter drop the org scope', () => {
    const where = buildPipelineWhere('org_1', { status: 'ALL', sender: 'x', senderId: 'y' });
    expect(where.orgId).toBe('org_1');
  });
});

describe('daysSince', () => {
  const now = new Date('2026-08-30T12:00:00.000Z');

  it('counts whole elapsed days', () => {
    expect(daysSince(new Date('2026-08-23T12:00:00.000Z'), now)).toBe(7);
    expect(daysSince(new Date('2026-08-23T13:00:00.000Z'), now)).toBe(6); // not yet a full 7th day
  });

  it('floors at zero for future timestamps (clock skew)', () => {
    expect(daysSince(new Date('2026-08-31T00:00:00.000Z'), now)).toBe(0);
  });
});

describe('currentSigners', () => {
  const recipients = [
    { name: 'Ada', signingStatus: 'SIGNED' },
    { name: 'Grace', signingStatus: 'NOT_SIGNED' },
    { name: 'Alan', signingStatus: 'NOT_SIGNED' },
    { name: 'Edsger', signingStatus: 'SKIPPED' },
    { name: 'Barbara', signingStatus: 'NOT_SIGNED' },
  ];

  it('returns only not-yet-signed names', () => {
    expect(currentSigners(recipients)).toEqual(['Grace', 'Alan', 'Barbara']);
  });

  it('caps at 3 names with a "+N" tail', () => {
    expect(currentSigners([...recipients, { name: 'Margaret', signingStatus: 'NOT_SIGNED' }]))
      .toEqual(['Grace', 'Alan', 'Barbara', '+1']);
  });

  it('returns an empty list when everyone has signed', () => {
    expect(currentSigners([{ name: 'Ada', signingStatus: 'SIGNED' }])).toEqual([]);
  });
});

describe('toPipelineRow', () => {
  const now = new Date('2026-08-30T00:00:00.000Z');

  it('maps sender, pending signers, and days-since-sent', () => {
    const row = toPipelineRow({
      id: 'env_1',
      title: 'Offer letter — Hopper',
      status: 'IN_PROGRESS' as EnvelopeStatus,
      updatedAt: new Date('2026-08-29T00:00:00.000Z'),
      sentAt: new Date('2026-08-20T00:00:00.000Z'),
      createdBy: { name: 'HR Ops', email: 'hr@example.edu' },
      recipients: [
        { name: 'Ada', email: 'ada@example.com', signingStatus: 'SIGNED' },
        { name: 'Grace', email: 'grace@example.com', signingStatus: 'NOT_SIGNED' },
      ],
    }, now);
    expect(row.senderName).toBe('HR Ops');
    expect(row.currentSigners).toEqual(['Grace']);
    expect(row.currentSignerEmails).toEqual(['grace@example.com']);
    expect(row.daysPending).toBe(10);
  });

  it('falls back to updatedAt when the envelope was never sent', () => {
    const updatedAt = new Date('2026-08-25T00:00:00.000Z');
    const row = toPipelineRow({
      id: 'env_2',
      title: 'Draft-adjacent',
      status: 'SENT' as EnvelopeStatus,
      updatedAt,
      sentAt: null,
      createdBy: { name: 'HR Ops', email: 'hr@example.edu' },
      recipients: [],
    }, now);
    expect(row.daysPending).toBe(5);
    expect(row.currentSigners).toEqual([]);
  });
});

describe('toCsv', () => {
  const base = {
    id: 'env_1',
    title: 'Offer letter',
    status: 'COMPLETED' as EnvelopeStatus,
    updatedAt: new Date('2026-08-29T00:00:00.000Z'),
    sentAt: new Date('2026-08-20T00:00:00.000Z'),
    senderName: 'HR Ops',
    senderEmail: 'hr@example.edu',
    currentSigners: ['Grace', 'Alan'],
    currentSignerEmails: ['grace@example.com', 'alan@example.com'],
    daysPending: 10,
  };

  it('emits a header row plus one line per row, every cell quoted', () => {
    const csv = toCsv([base]);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('"Title","Status","Sender","Sender email","Current signers","Signer emails","Days pending","Sent","Last update"');
    expect(lines[1]).toBe('"Offer letter","COMPLETED","HR Ops","hr@example.edu","Grace; Alan","grace@example.com; alan@example.com","10","2026-08-20","2026-08-29"');
  });

  it('escapes commas, quotes, and newlines', () => {
    const csv = toCsv([{ ...base, title: 'A "special", multi\nline title' }]);
    const lines = csv.split('\r\n');
    expect(lines[1]).toContain('"A ""special"", multi\nline title"');
  });

  it('renders an empty sentAt as an empty cell', () => {
    const csv = toCsv([{ ...base, sentAt: null }]);
    expect(csv.split('\r\n')[1]).toContain(',"","2026-08-29"');
  });

  /** Minimal RFC 4180 reader for one record without embedded newlines. */
  function cells(line: string): string[] {
    const out: string[] = [];
    let i = 0;
    while (i <= line.length) {
      if (line[i] === '"') {
        let v = '';
        i++;
        for (;;) {
          if (line[i] === '"' && line[i + 1] === '"') { v += '"'; i += 2; }
          else if (line[i] === '"') { i++; break; }
          else { v += line[i]; i++; }
        }
        out.push(v);
        i++; // skip the comma
      } else {
        const end = line.indexOf(',', i);
        const stop = end === -1 ? line.length : end;
        out.push(line.slice(i, stop));
        i = stop + 1;
      }
    }
    return out;
  }

  const PAYLOADS = [
    '=HYPERLINK("https://evil/?x","Jane Doe")',
    '+1+1',
    '-1+1',
    '@SUM(1,2)',
    '\t=1+1',
    '\r=1+1',
  ];
  const TEXT_COLUMNS: Array<[string, (p: string) => Partial<typeof base>]> = [
    ['Title', (p) => ({ title: p })],
    ['Sender', (p) => ({ senderName: p })],
    ['Sender email', (p) => ({ senderEmail: p })],
    ['Current signers', (p) => ({ currentSigners: [p, 'Alan'] })],
    ['Signer emails', (p) => ({ currentSignerEmails: [p, 'alan@example.com'] })],
  ];

  describe.each(TEXT_COLUMNS)('SECURITY: formula injection in %s', (column, patch) => {
    it.each(PAYLOADS)('exports %j as literal text', (payload) => {
      const csv = toCsv([{ ...base, ...patch(payload) }]);
      const [header, line] = [csv.slice(0, csv.indexOf('\r\n')), csv.slice(csv.indexOf('\r\n') + 2)];
      const idx = cells(header).indexOf(column);
      expect(idx).toBeGreaterThanOrEqual(0);
      const cell = cells(line)[idx]!;
      expect(cell.startsWith(`'${payload}`)).toBe(true);
      // No exported cell may start with a formula trigger.
      for (const c of cells(line)) expect(c).not.toMatch(/^[=+\-@\t\r]/);
    });
  });
});

describe('pipelineQuery', () => {
  beforeEach(() => {
    findMany.mockReset();
    count.mockReset();
  });

  it('queries org-scoped, oldest-sent first, one page', async () => {
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);

    await pipelineQuery('org_1', { status: '', offset: 50 });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ orgId: 'org_1' }),
      orderBy: [{ sentAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      skip: 50,
      take: PIPELINE_PAGE_SIZE,
    }));
    expect(count).toHaveBeenCalledWith({ where: expect.objectContaining({ orgId: 'org_1' }) });
  });

  it('reads only the columns the table shows, never whole envelope rows', async () => {
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);
    await pipelineQuery('org_1', {});
    const arg = findMany.mock.calls[0]?.[0];
    expect(arg.include).toBeUndefined();
    expect(arg.select).toBe(PIPELINE_SELECT);
    expect(Object.keys(arg.select)).not.toContain('templateSnapshot');
    expect(arg.select.recipients.select).toEqual({ name: true, email: true, signingStatus: true });
  });

  it('maps envelopes to rows and returns the total', async () => {
    const now = Date.now();
    findMany.mockResolvedValue([
      {
        id: 'env_1',
        title: 'Vendor agreement',
        status: 'SENT',
        updatedAt: new Date(now - 3 * 86_400_000),
        sentAt: new Date(now - 10 * 86_400_000),
        createdBy: { name: 'Procurement', email: 'proc@example.edu' },
        recipients: [
          { name: 'Grace', email: 'grace@example.com', signingStatus: 'NOT_SIGNED', signingOrder: 1 },
        ],
      },
    ]);
    count.mockResolvedValue(42);

    const { rows, total } = await pipelineQuery('org_1', {});
    expect(total).toBe(42);
    expect(rows).toHaveLength(1);
    const row = rows.at(0);
    expect(row).toMatchObject({
      id: 'env_1',
      senderName: 'Procurement',
      currentSigners: ['Grace'],
      currentSignerEmails: ['grace@example.com'],
    });
    expect(row?.daysPending).toBeGreaterThanOrEqual(10);
  });

});

/** `n` envelope rows as the select returns them, sent a day apart from `start`. */
function rowsFrom(start: number, n: number, sent = true) {
  return Array.from({ length: n }, (_, i) => ({
    id: `env_${String(start + i).padStart(5, '0')}`,
    title: `Doc ${start + i}`,
    status: 'SENT' as EnvelopeStatus,
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
    sentAt: sent ? new Date(Date.UTC(2026, 0, 1) + (start + i) * 86_400_000) : null,
    createdBy: { name: 'Procurement', email: 'proc@example.edu' },
    recipients: [{ name: 'Grace', email: 'grace@example.com', signingStatus: 'NOT_SIGNED' }],
  }));
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe('pipeline export', () => {
  beforeEach(() => {
    findMany.mockReset();
    count.mockReset();
  });

  it('reads the rows in batches of PIPELINE_EXPORT_BATCH_ROWS, each resuming after the last row read', async () => {
    findMany
      .mockResolvedValueOnce(rowsFrom(0, PIPELINE_EXPORT_BATCH_ROWS))
      .mockResolvedValueOnce(rowsFrom(PIPELINE_EXPORT_BATCH_ROWS, 7));
    const batches: number[] = [];
    for await (const rows of pipelineExportBatches('org_1', { status: 'ALL' })) batches.push(rows.length);

    expect(batches).toEqual([PIPELINE_EXPORT_BATCH_ROWS, 7]);
    expect(findMany).toHaveBeenCalledTimes(2);
    for (const [arg] of findMany.mock.calls) {
      expect(arg.take).toBe(PIPELINE_EXPORT_BATCH_ROWS);
      expect(arg.skip).toBeUndefined();
      expect(arg.include).toBeUndefined();
      expect(arg.select).toBe(PIPELINE_SELECT);
    }
    const second = findMany.mock.calls[1]![0];
    const last = rowsFrom(PIPELINE_EXPORT_BATCH_ROWS - 1, 1)[0]!;
    expect(second.where.AND[0]).toMatchObject({ orgId: 'org_1' });
    expect(second.where.AND[1]).toEqual({
      OR: [
        { sentAt: { gt: last.sentAt } },
        { sentAt: last.sentAt, id: { gt: last.id } },
        { sentAt: null },
      ],
    });
    expect(count).not.toHaveBeenCalled();
  });

  it('after an unsent row (a draft), resumes among the unsent rows only', async () => {
    findMany.mockResolvedValueOnce(rowsFrom(0, PIPELINE_EXPORT_BATCH_ROWS, false)).mockResolvedValueOnce([]);
    for await (const _rows of pipelineExportBatches('org_1', { status: 'DRAFT' })) { /* drain */ }
    expect(findMany.mock.calls[1]![0].where.AND[1]).toEqual({ sentAt: null, id: { gt: rowsFrom(PIPELINE_EXPORT_BATCH_ROWS - 1, 1, false)[0]!.id } });
  });

  it('stops at PIPELINE_EXPORT_MAX_ROWS, as the single query did', async () => {
    let next = 0;
    findMany.mockImplementation(async ({ take }: { take: number }) => {
      const rows = rowsFrom(next, take);
      next += take;
      return rows;
    });
    let total = 0;
    for await (const rows of pipelineExportBatches('org_1', {})) total += rows.length;
    expect(total).toBe(PIPELINE_EXPORT_MAX_ROWS);
    expect(findMany).toHaveBeenCalledTimes(PIPELINE_EXPORT_MAX_ROWS / PIPELINE_EXPORT_BATCH_ROWS);
  });

  it('streams the same text toCsv makes, reading a batch only when the client asks for more', async () => {
    const all = [...rowsFrom(0, PIPELINE_EXPORT_BATCH_ROWS), ...rowsFrom(PIPELINE_EXPORT_BATCH_ROWS, 3)];
    findMany
      .mockResolvedValueOnce(all.slice(0, PIPELINE_EXPORT_BATCH_ROWS))
      .mockResolvedValueOnce(all.slice(PIPELINE_EXPORT_BATCH_ROWS));
    const onEnd = vi.fn();
    const stream = pipelineCsvStream('org_1', {}, onEnd);
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value); // the header
    await new Promise((r) => setTimeout(r, 0));
    // Nothing is read ahead of the client beyond the stream's one queued chunk.
    expect(findMany.mock.calls.length).toBeLessThanOrEqual(1);
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value);
    const now = new Date();
    expect(text).toBe(toCsv(all.map((e) => toPipelineRow(e, now))));
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('gives its slot back once when the client goes away mid-download', async () => {
    findMany.mockImplementation(async ({ take }: { take: number }) => rowsFrom(0, take));
    const onEnd = vi.fn();
    const stream = pipelineCsvStream('org_1', {}, onEnd);
    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('gives its slot back when a batch cannot be read', async () => {
    findMany.mockRejectedValueOnce(new Error('db down'));
    const onEnd = vi.fn();
    await expect(readAll(pipelineCsvStream('org_1', {}, onEnd))).rejects.toThrow('db down');
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});
