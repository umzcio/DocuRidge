'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { revokeShareAction, type RevokeShareActionState } from './actions';

const initial: RevokeShareActionState = { ok: false };

/**
 * Turns one share link off. It asks first: the people the link was mailed to
 * can no longer open the document, and the link cannot be turned back on.
 */
export function RevokeShareButton({ envelopeId, shareId }: { envelopeId: string; shareId: string }) {
  const [state, formAction] = useActionState(revokeShareAction, initial);
  return (
    <form
      action={formAction}
      className="flex flex-col items-start gap-1"
      onSubmit={(event) => {
        if (!window.confirm('Revoke this link? Nobody it was sent to can open the document with it any more, and it cannot be turned back on.')) {
          event.preventDefault();
        }
      }}
    >
      <input type="hidden" name="envelopeId" value={envelopeId} />
      <input type="hidden" name="shareId" value={shareId} />
      <SubmitBtn />
      {!state.ok && state.error && (
        <p role="alert" className="text-[11.5px] text-destructive leading-snug">{state.error}</p>
      )}
      {state.ok && state.messageText && (
        <p role="status" className="text-[11.5px] text-success leading-snug">{state.messageText}</p>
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
      className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-[12px] font-medium text-destructive hover:bg-destructive-bg transition-colors disabled:opacity-50"
    >
      {pending ? 'Revoking…' : 'Revoke link'}
    </button>
  );
}
