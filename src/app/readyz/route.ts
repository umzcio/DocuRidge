import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { isPdfWorkerAvailable } from '@/lib/pdf-worker/runner';
import { pdfWorkerSmokeTest } from '@/lib/pdf-worker/smoke';
import { storageReadiness } from '@/lib/storage-quota';

/**
 * Readiness: process up, DB reachable, and the PDF worker able to run a job
 * (without it every upload and seal fails). 503 if either check fails.
 *
 * The worker check is an existence test of its entry on every probe, plus a
 * `'ping'` job in a real child the first time (pdf-worker/smoke.ts): cached
 * for the life of the process once it passes, retried at most once a minute
 * while it fails. A worker busy with other jobs counts as up.
 *
 * `storage` says whether the data volume still has its free-space reserve
 * and room for the seals to come (storage-quota.ts). `low` does not make the
 * instance not ready: it still signs and seals; it refuses uploads,
 * attachments and sends until space is freed. Watch for it.
 */
export async function GET() {
  let pdfWorker: 'ok' | 'missing' | 'failed' = 'missing';
  if (isPdfWorkerAvailable()) pdfWorker = (await pdfWorkerSmokeTest()) === 'failed' ? 'failed' : 'ok';
  let dbError: string | null = null;
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    dbError = err instanceof Error ? err.message : String(err);
  }

  const storage = await storageReadiness()
    .then((s) => s.status)
    .catch(() => 'unknown' as const);

  if (dbError === null && pdfWorker === 'ok') {
    return NextResponse.json({ status: 'ready', database: 'ok', pdfWorker, storage }, { status: 200 });
  }
  const errors: string[] = [];
  if (dbError !== null) errors.push(dbError);
  if (pdfWorker === 'missing') errors.push('pdf worker entry not found (pdf-worker.cjs)');
  if (pdfWorker === 'failed') errors.push('pdf worker smoke test failed (see the server log)');
  return NextResponse.json(
    {
      status: 'not_ready',
      database: dbError === null ? 'ok' : 'unreachable',
      pdfWorker,
      storage,
      error: errors.join('; '),
    },
    { status: 503 },
  );
}
