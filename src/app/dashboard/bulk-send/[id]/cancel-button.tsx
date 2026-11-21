'use client';

import { useActionState, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { cancelBulkSendAction, type BulkSendCancelState } from '../actions';

const initial: BulkSendCancelState = { ok: false };

/**
 * Stops a waiting or running bulk send. Two clicks: the first asks, and says
 * exactly what cancelling guarantees (cancelBulkSendAction): no send starts
 * afterwards, a send already under way finishes, sent envelopes stay sent.
 */
export function CancelBulkSendButton({ jobId }: { jobId: string }) {
  const [asking, setAsking] = useState(false);
  const [state, formAction] = useActionState(cancelBulkSendAction, initial);

  if (!asking) {
    return (
      <button
        type="button"
        onClick={() => setAsking(true)}
        className="inline-flex h-9 items-center rounded-md border border-destructive-border px-3 text-[13px] font-medium text-destructive hover:bg-destructive-bg"
      >
        Cancel bulk send
      </button>
    );
  }
  return (
    <form action={formAction} className="flex flex-col items-center gap-2">
      <input type="hidden" name="jobId" value={jobId} />
      <p className="text-[12.5px] text-muted-foreground text-center">
        After you cancel, no new envelope is sent: rows not started are marked Not sent. An envelope that is already being sent at that moment is not stopped: its row shows Sending until it is done, then its outcome. Envelopes already sent stay sent.
      </p>
      {state.error && (
        <p role="alert" className="text-[12.5px] text-destructive">{state.error}</p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setAsking(false)}
          className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-[13px] font-medium text-foreground hover:bg-muted/60"
        >
          Keep sending
        </button>
        <ConfirmButton />
      </div>
    </form>
  );
}

function ConfirmButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="inline-flex h-9 items-center rounded-md border border-destructive-border bg-destructive-bg px-3 text-[13px] font-medium text-destructive disabled:opacity-50"
    >
      {pending ? 'Cancelling…' : 'Cancel bulk send'}
    </button>
  );
}
