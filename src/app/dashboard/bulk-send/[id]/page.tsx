import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { can } from '@/lib/authz/can';
import { BULK_STOP_REASONS, endInterruptedBulkSends, endInterruptedBulkSendsOnce } from '@/lib/bulk-send/runner';
import { CancelBulkSendButton } from './cancel-button';

export const dynamic = 'force-dynamic';

export default async function BulkSendJobPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await getSession();
  if (!session) redirect('/login');
  const { id } = await params;

  // A job the database still shows waiting or running, with no loop in this
  // process (the server restarted under it), is ended here before it is
  // shown: the page never says "in progress" about a job nothing is running.
  await endInterruptedBulkSendsOnce();
  await endInterruptedBulkSends({ orgId: session.orgId, jobId: id });

  const job = await prisma.bulkSendJob.findFirst({
    where: { id, orgId: session.orgId },
    include: {
      rows: { orderBy: { rowNumber: 'asc' } },
      createdBy: { select: { name: true, email: true } },
    },
  });
  if (!job) notFound();
  const tpl = await prisma.envelope.findUnique({
    where: { id: job.templateEnvelopeId },
    select: { id: true, title: true },
  });

  const total = job.totalRows;
  const dispatched = job.rows.filter((r) => r.status === 'DISPATCHED').length;
  const failed = job.rows.filter((r) => r.status === 'FAILED' || r.status === 'SKIPPED_ALLOWLIST').length;
  const pending = job.rows.filter((r) => r.status === 'PENDING').length;
  const pct = total === 0 ? 0 : Math.round(((dispatched + failed) / total) * 100);
  const stillRunning = job.status === 'PENDING' || job.status === 'RUNNING';
  const heading = {
    PENDING: 'Waiting to start',
    RUNNING: 'In progress',
    COMPLETED: 'Completed',
    CANCELLED: 'Cancelled',
    FAILED: 'Stopped before it finished',
  }[job.status];
  // A stopped job says why on the rows it did not send.
  const stopReason = job.rows.map((r) => r.error).find((e) => e !== null && BULK_STOP_REASONS.includes(e));
  const mayCancel = stillRunning && can(
    { userId: session.user.id, orgId: session.orgId, role: session.role },
    'bulksend:cancel',
    { orgId: job.orgId, createdById: job.createdById },
  );

  return (
    <main className="px-6 lg:px-8 py-8 lg:py-10 max-w-[1024px] mx-auto">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <p className="text-[12px] text-faint font-mono uppercase tracking-[0.06em] mb-1">
            Bulk send · {job.csvFilename}
          </p>
          <h1 className="text-[24px] font-semibold tracking-[-0.018em] text-foreground leading-tight">
            {tpl?.title ?? 'Template'}
          </h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Started by {job.createdBy?.name ?? 'a sender'} · {job.createdAt.toUTCString()}
          </p>
        </div>
        <Link
          href="/dashboard/templates"
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-[13px] font-medium text-foreground hover:bg-muted/60"
        >
          ← Templates
        </Link>
      </div>

      <div className="mt-6 rounded-lg border border-border bg-card p-5">
        <div className="flex items-center justify-between mb-3">
          <p className="text-[13px] text-foreground">
            {heading}
          </p>
          <p className="text-[12.5px] font-mono tabular-nums text-faint">
            {dispatched + failed} / {total} processed · {pct}%
          </p>
        </div>
        <div className="h-1.5 rounded-full bg-muted overflow-hidden">
          <div
            className="h-full bg-primary transition-all duration-500"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="mt-4 grid grid-cols-3 gap-3 text-center">
          <Stat label="Sent" value={dispatched} tone="completed" />
          <Stat label="Failed" value={failed} tone="declined" />
          <Stat label="Pending" value={pending} tone="muted" />
        </div>
        {job.status === 'PENDING' && (
          <p className="mt-4 text-[12.5px] text-muted-foreground text-center">
            Other bulk sends are running. This one starts when one of them finishes; if it has not started within 15 minutes it is stopped and nothing is sent.
          </p>
        )}
        {(job.status === 'FAILED' || job.status === 'CANCELLED') && (
          <p className="mt-4 text-[12.5px] text-destructive text-center" role="status">
            {job.status === 'CANCELLED'
              ? 'This bulk send was cancelled.'
              : stopReason
              ? `${stopReason.replace(/^Not sent: /, '').replace(/^./, (c) => c.toUpperCase())}`
              : 'This bulk send was stopped before it finished.'}{' '}
            {dispatched} of {total} envelopes were sent. The rows marked not sent below were not sent and will not be sent later: to reach them, start a new bulk send with those rows.
          </p>
        )}
        {stillRunning && (
          <p className="mt-4 text-[11.5px] text-faint text-center">
            Refresh the page to see updated progress (no live polling in v1).
          </p>
        )}
        {mayCancel && (
          <div className="mt-4 flex justify-center">
            <CancelBulkSendButton jobId={job.id} />
          </div>
        )}
      </div>

      <h2 className="mt-8 text-[14px] font-semibold text-foreground">Rows</h2>
      <div className="mt-3 rounded-lg border border-border bg-card overflow-hidden">
        <table className="w-full border-collapse">
          <thead>
            <tr className="text-left bg-muted/40 border-b border-border">
              <th className="py-2.5 px-4 text-[10.5px] font-semibold uppercase tracking-[0.05em] text-faint">Row</th>
              <th className="py-2.5 px-4 text-[10.5px] font-semibold uppercase tracking-[0.05em] text-faint">Recipient</th>
              <th className="py-2.5 px-4 text-[10.5px] font-semibold uppercase tracking-[0.05em] text-faint">Status</th>
              <th className="py-2.5 px-4 text-[10.5px] font-semibold uppercase tracking-[0.05em] text-faint">Envelope</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {job.rows.map((r) => {
              const m = r.recipientMap as { name?: string; email?: string };
              return (
                <tr key={r.id} className="text-[12.5px]">
                  <td className="py-2.5 px-4 font-mono text-faint">{r.rowNumber}</td>
                  <td className="py-2.5 px-4 text-foreground">
                    <span className="font-medium">{m.name}</span>
                    <span className="block text-[11.5px] text-faint">{m.email}</span>
                  </td>
                  <td className="py-2.5 px-4">
                    <RowStatus status={r.status} error={r.error} />
                  </td>
                  <td className="py-2.5 px-4">
                    {r.envelopeId ? (
                      <Link href={`/dashboard/envelopes/${r.envelopeId}`} className="text-primary hover:text-primary-deep font-mono text-[11.5px]">
                        {r.envelopeId.slice(0, 10)}…
                      </Link>
                    ) : (
                      <span className="text-faint">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </main>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: 'completed' | 'declined' | 'muted' }) {
  const palette = tone === 'completed'
    ? 'bg-success-bg/60 text-success border-success-border'
    : tone === 'declined'
    ? 'bg-destructive-bg/60 text-destructive border-destructive-border'
    : 'bg-muted text-muted-foreground border-border';
  return (
    <div className={`rounded-md border px-3 py-2 ${palette}`}>
      <p className="text-[20px] font-semibold tabular-nums">{value}</p>
      <p className="text-[10.5px] uppercase tracking-[0.06em] mt-0.5">{label}</p>
    </div>
  );
}

function RowStatus({ status, error }: { status: string; error: string | null }) {
  const map: Record<string, { tone: string; label: string }> = {
    PENDING: { tone: 'bg-muted text-muted-foreground', label: 'Pending' },
    DISPATCHED: { tone: 'bg-success-bg/60 text-success', label: 'Sent' },
    FAILED: { tone: 'bg-destructive-bg/60 text-destructive', label: 'Failed' },
    SKIPPED_ALLOWLIST: { tone: 'bg-status-voided-bg/60 text-status-voided', label: 'Skipped (allowlist)' },
  };
  // A row the job never reached is not a failed send: say "not sent".
  const notSent = status === 'FAILED' && error !== null && error.startsWith('Not sent:');
  const v = notSent
    ? { tone: 'bg-muted text-muted-foreground', label: 'Not sent' }
    : (map[status] ?? map.PENDING!);
  return (
    <div className="flex flex-col gap-0.5">
      <span className={`inline-flex w-fit items-center px-2 py-0.5 rounded-full text-[10.5px] font-medium ${v.tone}`}>
        {v.label}
      </span>
      {error && (
        <span
          className={notSent ? 'text-[10.5px] text-faint max-w-[40ch]' : 'text-[10.5px] text-destructive truncate max-w-[40ch]'}
          title={error}
        >
          {notSent ? error.replace(/^Not sent: /, '').replace(/^./, (c) => c.toUpperCase()) : error}
        </span>
      )}
    </div>
  );
}
