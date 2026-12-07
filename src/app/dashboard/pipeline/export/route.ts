import { NextRequest, NextResponse } from 'next/server';
import { redirectTo } from '@/lib/request-origin';
import { getSession } from '@/lib/auth/session';
import { authorize } from '@/lib/authz/can';
import { getBasePath } from '@/lib/env';
import { checkRateLimit } from '@/lib/ratelimit';
import { pipelineCsvStream } from '../query';
import { claimPipelineExportSlot } from '../export-slots';

export const dynamic = 'force-dynamic';

/**
 * CSV export of the contract pipeline — same org-scoped query as the table,
 * so the download always matches what's on screen (plus signer emails).
 * Auth-gated identically to the dashboard page itself.
 *
 * Throttled per user (`pipeline_export`), with one export running per user
 * and two per organisation at once (export-slots.ts), and streamed a batch
 * at a time, so neither a large organisation nor parallel requests make
 * one download cost more than a batch of rows.
 */
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) {
    return redirectTo(req, `${getBasePath()}/login`);
  }
  const ctx = { userId: session.user.id, orgId: session.orgId, role: session.role };
  authorize(ctx, 'envelope:read');

  const rl = await checkRateLimit(`pipeline-export:${ctx.orgId}:${ctx.userId}`, 'pipeline_export');
  if (!rl.allowed) {
    return new NextResponse('Too many exports in a short time. Wait a minute, then try again.', {
      status: 429,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': String(rl.retryAfterSeconds) },
    });
  }
  const release = claimPipelineExportSlot(ctx.orgId, ctx.userId);
  if (!release) {
    return new NextResponse('An export is already running for you or your organisation. Try again when it has finished.', {
      status: 429,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '10' },
    });
  }

  const sp = req.nextUrl.searchParams;
  const body = pipelineCsvStream(
    ctx.orgId,
    {
      status: sp.get('status') ?? '',
      sender: sp.get('sender') ?? '',
      from: sp.get('from') ?? '',
      to: sp.get('to') ?? '',
    },
    release,
  );

  return new NextResponse(body, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="pipeline.csv"',
      'cache-control': 'private, no-cache, no-store, must-revalidate',
    },
  });
}
