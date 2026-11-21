/**
 * An in-memory stand-in for the two bulk-send tables, for the tests of the
 * runner and of the server actions: just the Prisma calls those make, with
 * `where` matched on id / jobId / orgId / status (a value or `{ in: [...] }`).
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

function matches(record: object, where: Where = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    const have = (record as Record<string, unknown>)[key];
    if (want && typeof want === 'object' && 'in' in want) return (want as { in: unknown[] }).in.includes(have);
    return have === want;
  });
}

export function createFakeDb() {
  const jobs: FakeJob[] = [];
  const rows: FakeRow[] = [];
  let seq = 0;
  /** Set to make every call fail, as a database that is down does. */
  const fault: { error: Error | null } = { error: null };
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
        const job = jobs.find((j) => matches(j, where));
        return job ? { ...job } : null;
      },
      findUnique: async ({ where }: { where: Where }) => {
        check();
        const job = jobs.find((j) => matches(j, where));
        return job ? { ...job } : null;
      },
      findMany: async ({ where }: { where: Where }) => {
        check();
        return jobs.filter((j) => matches(j, where)).map((j) => ({ ...j }));
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<FakeJob> }) => {
        check();
        const hit = jobs.filter((j) => matches(j, where));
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
      update: async ({ where, data }: { where: Where; data: Partial<FakeRow> }) => {
        check();
        const row = rows.find((r) => matches(r, where));
        if (!row) throw new Error('row not found');
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<FakeRow> }) => {
        check();
        const hit = rows.filter((r) => matches(r, where));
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
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      check();
      return fn(client);
    },
  };

  return {
    client,
    jobs,
    rows,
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
      seq = 0;
      fault.error = null;
    },
  };
}

/** One shared instance: a `vi.mock` factory and the test that asserts on it import the same module. */
export const fakeDb = createFakeDb();
