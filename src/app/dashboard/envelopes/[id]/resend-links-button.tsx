'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { resendLinksAction, type ResendLinksActionState } from './resend-links-actions';

const initial: ResendLinksActionState = { ok: false };

/**
 * Mails a new signing link to every signer the envelope is waiting on, which
 * turns off the links they have. It asks first: this sends email to people
 * outside the organisation, and is meant for when their links stopped
 * working (the operator rotated the signing secret), not as a nudge.
 */
export function ResendLinksButton({ envelopeId, pendingSigners }: { envelopeId: string; pendingSigners: number }) {
  const [state, formAction] = useActionState(resendLinksAction, initial);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (state.ok && state.messageText) setFeedback({ ok: true, text: state.messageText });
    else if (!state.ok && state.error) setFeedback({ ok: false, text: state.error });
  }, [state]);

  return (
    <form
      action={formAction}
      className="inline-flex"
      onSubmit={(event) => {
        const who = pendingSigners === 1 ? 'the signer this document is waiting on' : `each of the ${pendingSigners} signers this document is waiting on`;
        if (!window.confirm(`Email a new signing link to ${who}? The links they already have will stop working.`)) {
          event.preventDefault();
        }
      }}
    >
      <input type="hidden" name="envelopeId" value={envelopeId} />
      <SubmitBtn />
      {feedback && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 max-w-sm rounded-md border px-4 py-3 shadow-[0_8px_24px_rgba(15,17,21,0.12)] flex items-start gap-2 ${
            feedback.ok
              ? 'border-success-border bg-success-bg text-success'
              : 'border-destructive-border bg-destructive-bg text-destructive'
          }`}
        >
          <p className="flex-1 text-[12.5px] leading-snug">{feedback.text}</p>
          <button type="button" onClick={() => setFeedback(null)} aria-label="Dismiss" className="opacity-60 hover:opacity-100">
            ×
          </button>
        </div>
      )}
    </form>
  );
}

function SubmitBtn() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      title="Email a new signing link to every signer this document is waiting on"
      className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-[13px] font-medium text-foreground hover:bg-muted/60 transition-colors disabled:opacity-50"
    >
      {pending ? 'Sending…' : 'Resend signing links'}
    </button>
  );
}
