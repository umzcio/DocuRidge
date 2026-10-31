'use client';

import { useActionState, useEffect } from 'react';
import { useFormStatus } from 'react-dom';
import { toast } from 'sonner';
import { cloneEnvelopeAction, type CloneEnvelopeState } from './actions';

const initial: CloneEnvelopeState = {};

/**
 * Clone the envelope into a new draft (see cloneEnvelopeAction). A success
 * redirects; a refusal, such as a document DocuRidge now prepares
 * differently, is shown here.
 */
export function CloneButton({ envelopeId }: { envelopeId: string }) {
  const [state, formAction] = useActionState(cloneEnvelopeAction, initial);
  useEffect(() => {
    if (state.error) toast.error(state.error);
  }, [state]);
  return (
    <form action={formAction} className="contents">
      <input type="hidden" name="envelopeId" value={envelopeId} />
      <SubmitBtn />
      {state.error && <p role="alert" className="sr-only">{state.error}</p>}
    </form>
  );
}

function SubmitBtn() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-[13px] font-medium text-foreground hover:bg-muted/60 transition-colors disabled:opacity-50"
      title="Create a new draft with the same documents, recipients, and fields"
    >
      <CopyIcon /> {pending ? 'Cloning…' : 'Clone'}
    </button>
  );
}

function CopyIcon() { return (<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>); }
