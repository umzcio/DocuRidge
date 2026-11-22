/**
 * An in-memory stand-in for the two bulk-send tables, for the tests of the
 * runner and of the server actions: just the Prisma calls those make, with
 * `where` matched on plain columns (a value, null, or `{ in: [...] }`) and,
 * for a job, `rows: { some: {...} }`.
 */

export interface FakeJob {
  id: string;
  orgId: string;
  createdById: string;
  templateEnvelopeId: string;
  status: string;
  totalRows: number;
  succeededRows: number;
  failedRows: number;
  csvFilename: string;
  csvSha256: string;
  createdAt: Date;
  completedAt: Date | null;
}

export interface FakeRow {
  id: string;
  jobId: string;
  rowNumber: number;
  recipientMap: { name: string; email: string };
  envelopeId: string | null;
  status: string;
  error: string | null;
}

type Where = Record<string, unknown>;

function matches(record: object, where: Where = {}, related?: (key: string, want: unknown) => boolean | undefined): boolean {
  return Object.entries(where).every(([key, want]) => {
    const viaRelation = related?.(key, want);
    if (viaRelation !== undefined) return viaRelation;
    const have = (record as Record<string, unknown>)[key];
    if (want && typeof want === 'object' && 'in' in want) return (want as { in: unknown[] }).in.includes(have);
    return have === want;
  });
}

export interface FakeEnvelope {
  id: string;
  status: string;
  recipients: Array<{ sendStatus: string }>;
}

export function createFakeDb() {
  const jobs: FakeJob[] = [];
  const rows: FakeRow[] = [];
  /** The envelopes a row's `envelopeId` may point at: only what settling a row reads. */
  const envelopes = new Map<string, FakeEnvelope>();
  /** `rows: { some: {...} }` on a job. */
  const jobMatches = (job: FakeJob, where: Where) =>
    matches(job, where, (key, want) =>
      key === 'rows'
        ? rows.some((r) => r.jobId === job.id && matches(r, (want as { some: Where }).some))
        : undefined);
  let seq = 0;
  /** Set to make every call fail, as a database that is down does. */
  const fault: { error: Error | null } = { error: null };
  /** `job: {...}` on a row. */
  const rowMatches = (row: FakeRow, where: Where) =>
    matches(row, where, (key, want) =>
      key === 'job' ? jobs.some((j) => j.id === row.jobId && matches(j, want as Where)) : undefined);
  const check = () => {
    if (fault.error) throw fault.error;
  };

  const client = {
    bulkSendJob: {
      create: async ({ data }: { data: Partial<FakeJob> }) => {
        check();
        const job: FakeJob = {
          id: `job_${++seq}`, orgId: '', createdById: '', templateEnvelopeId: '', status: 'PENDING',
          totalRows: 0, succeededRows: 0, failedRows: 0, csvFilename: '', csvSha256: '',
          createdAt: new Date(), completedAt: null, ...data,
        };
        jobs.push(job);
        return { ...job };
      },
      findFirst: async ({ where }: { where: Where }) => {
        check();
        const job = jobs.find((j) => jobMatches(j, where));
        return job ? { ...job } : null;
      },
      findUnique: async ({ where }: { where: Where }) => {
        check();
        const job = jobs.find((j) => jobMatches(j, where));
        return job ? { ...job } : null;
      },
      findMany: async ({ where }: { where: Where }) => {
        check();
        return jobs.filter((j) => jobMatches(j, where)).map((j) => ({ ...j }));
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<FakeJob> }) => {
        check();
        const hit = jobs.filter((j) => jobMatches(j, where));
        for (const j of hit) Object.assign(j, data);
        return { count: hit.length };
      },
    },
    bulkSendRow: {
      createMany: async ({ data }: { data: Array<Partial<FakeRow>> }) => {
        check();
        for (const d of data) {
          rows.push({
            id: `row_${++seq}`, jobId: '', rowNumber: 0, recipientMap: { name: '', email: '' },
            envelopeId: null, status: 'PENDING', error: null, ...d,
          });
        }
        return { count: data.length };
      },
      findMany: async ({ where }: { where: Where }) => {
        check();
        return rows
          .filter((r) => matches(r, where))
          .sort((a, b) => a.rowNumber - b.rowNumber)
          .map((r) => ({ ...r }));
      },
      findUnique: async ({ where }: { where: Where }) => {
        check();
        const row = rows.find((r) => rowMatches(r, where));
        return row ? { ...row } : null;
      },
      update: async ({ where, data }: { where: Where; data: Partial<FakeRow> }) => {
        check();
        const row = rows.find((r) => rowMatches(r, where));
        if (!row) throw new Error('row not found');
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<FakeRow> }) => {
        check();
        const hit = rows.filter((r) => rowMatches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
      groupBy: async ({ where }: { where: Where }) => {
        check();
        const counts = new Map<string, number>();
        for (const r of rows.filter((row) => matches(row, where))) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
        return [...counts].map(([status, n]) => ({ status, _count: { _all: n } }));
      },
    },
    envelope: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        check();
        const envelope = envelopes.get(where.id);
        return envelope ? structuredClone(envelope) : null;
      },
    },
    /** The job's row lock (`SELECT … FOR UPDATE`): nothing to hold here, one event loop. */
    $queryRaw: async () => {
      check();
      return [];
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      check();
      return fn(client);
    },
  };

  return {
    client,
    jobs,
    rows,
    envelopes,
    /** Record an envelope as instantiateTemplate leaves it (DRAFT), or in a later state. */
    setEnvelope(id: string, status = 'DRAFT', sendStatus = 'NOT_SENT'): void {
      envelopes.set(id, { id, status, recipients: [{ sendStatus }] });
    },
    fault,
    /** A job with `rowCount` PENDING rows, as startBulkSendAction writes one. */
    addJob(job: Partial<FakeJob> & { rowCount?: number } = {}): FakeJob {
      const { rowCount = 0, ...data } = job;
      const created: FakeJob = {
        id: `job_${++seq}`, orgId: 'org_1', createdById: 'u_sender', templateEnvelopeId: 'tpl_1', status: 'PENDING',
        totalRows: rowCount, succeededRows: 0, failedRows: 0, csvFilename: 'r.csv', csvSha256: 'x',
        createdAt: new Date(), completedAt: null, ...data,
      };
      jobs.push(created);
      for (let i = 0; i < rowCount; i++) {
        rows.push({
          id: `row_${++seq}`, jobId: created.id, rowNumber: i + 2,
          recipientMap: { name: `Signer ${i}`, email: `signer${i}@example.com` },
          envelopeId: null, status: 'PENDING', error: null,
        });
      }
      return created;
    },
    job(id: string): FakeJob {
      return jobs.find((j) => j.id === id)!;
    },
    rowsOf(jobId: string): FakeRow[] {
      return rows.filter((r) => r.jobId === jobId).sort((a, b) => a.rowNumber - b.rowNumber);
    },
    reset(): void {
      jobs.length = 0;
      rows.length = 0;
      envelopes.clear();
      seq = 0;
      fault.error = null;
    },
  };
}

/** One shared instance: a `vi.mock` factory and the test that asserts on it import the same module. */
export const fakeDb = createFakeDb();
