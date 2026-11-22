import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { prisma } from '@/lib/prisma';
import { BulkLauncherForm } from './launcher';
import { SlowPatternWarnings } from '@/components/dashboard/slow-pattern-warnings';
import { storedPatternWarnings } from '@/lib/envelopes/pattern-warnings';

export const dynamic = 'force-dynamic';

export default async function BulkSendLauncherPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await getSession();
  if (!session) redirect('/login');
  const { id } = await params;
  const tpl = await prisma.envelope.findFirst({
    where: { id, orgId: session.orgId, deletedAt: null, type: 'TEMPLATE' },
    include: { recipients: { orderBy: { signingOrder: 'asc' } } },
  });
  if (!tpl) notFound();
  // Every row sends the same template, so its slow format rules are the
  // same for every envelope of the job: said once, here, not once a row.
  const slowPatternWarnings = await storedPatternWarnings({ envelopeId: tpl.id, orgId: session.orgId, context: 'template' });
  const signers = tpl.recipients.filter(
    (r) => r.recipientRole === 'SIGNER' || r.recipientRole === 'WITNESS' || r.recipientRole === 'IN_PERSON_SIGNER',
  );

  return (
    <main className="px-6 lg:px-8 py-8 lg:py-10 max-w-[760px] mx-auto">
      <Link
        href={`/dashboard/templates`}
        className="text-[12.5px] text-faint hover:text-foreground"
      >
        ← Templates
      </Link>
      <h1 className="mt-3 text-[24px] font-semibold tracking-[-0.018em] text-foreground leading-tight">
        Bulk send
      </h1>
      <p className="mt-1 text-[14px] text-muted-foreground">
        Upload a CSV to send <span className="font-medium text-foreground">{tpl.title}</span> to many people at once. Each row creates a separate envelope addressed to that recipient.
      </p>

      {signers.length !== 1 && (
        <div className="mt-6 rounded-md border border-destructive-border bg-destructive-bg/40 p-4 text-[13px] text-destructive">
          Bulk send v1 requires templates with exactly one signing recipient. This template has {signers.length}.
        </div>
      )}

      {signers.length === 1 && (
        <>
          <div className="mt-6 rounded-md border border-border bg-card p-4 text-[12.5px] text-muted-foreground leading-relaxed">
            <p className="font-medium text-foreground mb-2">CSV format</p>
            <p>
              The first row must be a header. Required columns: <code className="font-mono text-[12px]">name</code>, <code className="font-mono text-[12px]">email</code>. Up to 200 rows per upload. Example:
            </p>
            <pre className="mt-3 rounded bg-muted/40 border border-border p-3 font-mono text-[11.5px] text-foreground overflow-x-auto">{`name,email
Maria Garcia,maria@example.com
Tom Robinson,tom@example.com`}</pre>
            <p className="mt-3 text-[11.5px] text-faint">
              Each row becomes a new envelope from this template; the signing recipient is set to the row&apos;s name + email.
              Allowlist gating still applies — non-allowlisted addresses are recorded as Skipped.
            </p>
          </div>

          <SlowPatternWarnings warnings={slowPatternWarnings} className="mt-6" />

          <BulkLauncherForm templateId={tpl.id} />
        </>
      )}
    </main>
  );
}
