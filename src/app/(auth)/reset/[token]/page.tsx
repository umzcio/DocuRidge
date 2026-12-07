import { hashToken, verifyToken } from '@/lib/auth/tokens';
import { prisma } from '@/lib/prisma';
import { ResetCompleteForm } from './form';

export const dynamic = 'force-dynamic';

export default async function ResetCompletePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;

  let usable = false;
  const verified = await verifyToken(token, 'password_reset');
  if (verified) {
    const tokenHash = await hashToken(token);
    const row = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });
    usable = !!row && !row.consumedAt && row.expiresAt.getTime() >= Date.now();
  }

  // The same component whatever the link's state, so the form's own state
  // (its "Password updated.") outlives the refresh a completed reset brings
  // by setting the trusted-browser cookie: by then the link is used, and a
  // page that rendered something else here would replace the message with
  // "This link expired."
  return <ResetCompleteForm token={token} usable={usable} />;
}
