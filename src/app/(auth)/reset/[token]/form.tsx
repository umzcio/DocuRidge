'use client';

import Link from 'next/link';
import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Banner } from '@/components/ui/banner';
import { SectionLabel } from '@/components/ui/section-label';
import { completeResetAction, type ResetCompleteState } from './actions';

const initial: ResetCompleteState = { ok: false };

export function ResetCompleteForm({ token, usable }: { token: string; usable: boolean }) {
  const [state, formAction] = useActionState(completeResetAction, initial);
  if (state.ok && state.message) {
    return (
      <>
        <SectionLabel>Set new password</SectionLabel>
        <h2 className="mt-2 font-display text-display-2 text-foreground">You&apos;re set.</h2>
        <Banner tone="success" role="alert" className="mt-6">
          {state.message}{' '}
          <Link href="/login" className="font-medium underline underline-offset-2 decoration-1 hover:decoration-2 ml-1">
            Return to sign in
          </Link>
        </Banner>
      </>
    );
  }
  if (!usable) return <Invalid />;
  return (
    <>
      <SectionLabel>Set new password</SectionLabel>
      <h2 className="mt-2 font-display text-display-2 text-foreground">A clean restart.</h2>
      <p className="mt-2 text-meta text-muted-foreground">Choose something only you would type.</p>
      <form action={formAction} className="mt-8 space-y-5" noValidate>
      <input type="hidden" name="token" value={token} />
      <div>
        <label htmlFor="password" className="block text-meta font-medium text-foreground mb-1.5">
          New password
        </label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          aria-invalid={state.fieldErrors?.password ? 'true' : 'false'}
        />
        {state.fieldErrors?.password && (
          <p className="mt-1.5 text-meta text-destructive">{state.fieldErrors.password}</p>
        )}
      </div>
      {state.error && <Banner tone="error" role="alert">{state.error}</Banner>}
      <Submit />
      </form>
    </>
  );
}

function Invalid() {
  return (
    <>
      <SectionLabel>Reset link invalid</SectionLabel>
      <h2 className="mt-2 font-display text-display-2 text-foreground">This link expired.</h2>
      <Banner tone="warning" className="mt-6">
        Reset links are valid for 1 hour and can only be used once. Request a new one from the sign-in page.
      </Banner>
    </>
  );
}

function Submit() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} size="lg" className="w-full">
      {pending ? 'Saving…' : 'Set new password'}
    </Button>
  );
}
