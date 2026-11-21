import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { can } from '@/lib/authz/can';
import {
  BULK_STOP_REASONS,
  bulkRowView,
  endInterruptedBulkSends,
  endInterruptedBulkSendsOnce,
  type BulkRowView,
} from '@/lib/bulk-send/runner';
import { bulkSendJobsAhead } from '@/lib/bulk-send/queue';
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
  // What each row is known to be (runner.ts): a row is "not sent" only when
  // it is certain no mail went, and a row whose send had begun is never
  // counted there.
  const views = job.rows.map((r) => bulkRowView(r));
  const n = (view: BulkRowView) => views.filter((v) => v === view).length;
  const dispatched = n('sent');
  const notSent = n('not_sent');
  const check = n('check');
  const sending = n('sending');
  const failed = notSent + check + n('failed') + n('skipped');
  const pending = n('pending') + sending;
  const ahead = job.status === 'PENDING' ? bulkSendJobsAhead(job.id) : null;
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
          <Stat label="Not sent or failed" value={failed} tone="declined" />
          <Stat label="Pending" value={pending} tone="muted" />
        </div>
        {job.status === 'PENDING' && (
          <p className="mt-4 text-[12.5px] text-muted-foreground text-center">
            Other bulk sends are running, and they start in the order they were asked for.
            {ahead !== null && ` ${ahead === 0 ? 'This one is next.' : `${ahead} ${ahead === 1 ? 'is' : 'are'} ahead of this one.`}`}
            {' '}If it has not started within 2 hours it is stopped and nothing is sent.
          </p>
        )}
        {(job.status === 'FAILED' || job.status === 'CANCELLED') && (
          <p className="mt-4 text-[12.5px] text-destructive text-center" role="status">
            {job.status === 'CANCELLED'
              ? 'This bulk send was cancelled.'
              : stopReason
              ? `${stopReason.replace(/^Not sent: /, '').replace(/^./, (c) => c.toUpperCase())}`
              : 'This bulk send was stopped before it finished.'}{' '}
            {dispatched} of {total} envelopes were sent.
            {notSent > 0 && ` ${notSent} ${notSent === 1 ? 'row is' : 'rows are'} marked Not sent: no email went to ${notSent === 1 ? 'it' : 'them'} and none will. To reach ${notSent === 1 ? 'it' : 'them'}, start a new bulk send with ${notSent === 1 ? 'that row' : 'those rows'}.`}
            {sending > 0 && ` ${sending} ${sending === 1 ? 'row was' : 'rows were'} being sent when the bulk send stopped and still ${sending === 1 ? 'shows' : 'show'} Sending: refresh to see the outcome.`}
            {check > 0 && ` ${check} ${check === 1 ? 'row' : 'rows'} may have been sent: open the linked envelope to check before sending to ${check === 1 ? 'that recipient' : 'those recipients'} again.`}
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
  const view = bulkRowView({ status, error });
  const badge: Record<BulkRowView, { tone: string; label: string }> = {
    pending: { tone: 'bg-muted text-muted-foreground', label: 'Pending' },
    sending: { tone: 'bg-muted text-foreground', label: 'Sending…' },
    sent: { tone: 'bg-success-bg/60 text-success', label: 'Sent' },
    // A row the job never sent is not a failed send.
    not_sent: { tone: 'bg-muted text-muted-foreground', label: 'Not sent' },
    check: { tone: 'bg-destructive-bg/60 text-destructive', label: 'May have been sent' },
    failed: { tone: 'bg-destructive-bg/60 text-destructive', label: 'Failed' },
    skipped: { tone: 'bg-status-voided-bg/60 text-status-voided', label: 'Skipped (allowlist)' },
  };
  const v = badge[view];
  // The badge already says "Sending…", "Not sent" or "May have been sent"; the line under it says why.
  const detail = view === 'sending' || error === null
    ? null
    : error.replace(/^(Not sent|May have been sent): /, '').replace(/^./, (c) => c.toUpperCase());
  return (
    <div className="flex flex-col gap-0.5">
      <span className={`inline-flex w-fit items-center px-2 py-0.5 rounded-full text-[10.5px] font-medium ${v.tone}`}>
        {v.label}
      </span>
      {detail && (
        <span
          className={view === 'not_sent' || view === 'sent' ? 'text-[10.5px] text-faint max-w-[40ch]' : 'text-[10.5px] text-destructive max-w-[40ch]'}
          title={error ?? undefined}
        >
          {detail}
        </span>
      )}
    </div>
  );
}
