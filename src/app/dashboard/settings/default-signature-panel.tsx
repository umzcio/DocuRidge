'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { saveDefaultSignatureAction, type SavedSignatureActionState } from './actions';

const initial: SavedSignatureActionState = { ok: false };

/**
 * Settings card for managing one default signature slot (signature OR
 * initials). Shows the current saved value (drawn → image, typed → cursive
 * preview) plus a Clear button. Adopting a NEW default is intentionally
 * done from inside a real signing ceremony — that's where the modal lives,
 * and it's the only place we can guarantee the recipient understands the
 * binding effect of saving a default.
 */
export function DefaultSignaturePanel({
  kind, imageSrc, unusable, typed,
}: {
  kind: 'SIGNATURE' | 'INITIALS';
  /** The saved image as a `data:` URL, made on the server by the reader of image values (signing/account-defaults.ts). */
  imageSrc: string | null;
  /** An image is saved, but not in a form a signature may be: it is not shown and not pre-filled. */
  unusable: boolean;
  typed: string | null;
}) {
  const [state, action] = useActionState(saveDefaultSignatureAction, initial);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (state.ok && state.success) setFeedback({ ok: true, text: state.success });
    else if (state.error) setFeedback({ ok: false, text: state.error });
  }, [state]);
  useEffect(() => {
    if (!feedback) return;
    const t = setTimeout(() => setFeedback(null), 3000);
    return () => clearTimeout(t);
  }, [feedback]);

  const hasSomething = !!imageSrc || unusable || !!typed;
  const label = kind === 'SIGNATURE' ? 'signature' : 'initials';

  return (
    <div className="mt-3 rounded-md border border-border bg-card p-4">
      <div className="flex items-center gap-4">
        <div className="flex-shrink-0 h-16 w-44 rounded border border-border bg-muted/30 flex items-center justify-center px-2 overflow-hidden">
          {imageSrc ? (
            <img
              src={imageSrc}
              alt={`Saved ${label}`}
              className="max-h-12 max-w-full object-contain"
            />
          ) : unusable ? (
            <span className="text-[11px] font-mono text-destructive uppercase text-center">Saved image cannot be used</span>
          ) : typed ? (
            <span className="font-sig text-[24px] text-foreground truncate">{typed}</span>
          ) : (
            <span className="text-[11px] font-mono text-faint uppercase">No default saved</span>
          )}
        </div>
        <div className="flex-1 text-[12.5px] text-muted-foreground leading-snug">
          {unusable
            ? <>The saved {label} image was stored in a form DocuRidge no longer accepts, so it is not shown here and is not pre-filled when you sign{typed ? ' (your typed default is used instead)' : ''}. Clear it; the next {label} you adopt while signing, on a device that&apos;s signed in, takes its place.</>
            : hasSomething
            ? <>Adopted from a previous signing session. {kind === 'SIGNATURE' ? 'Signature' : 'Initials'} fields will pre-fill with this whenever you open a new envelope addressed to your account email.</>
            : <>You&apos;ll see your default appear here the first time you adopt {kind === 'SIGNATURE' ? 'a signature' : 'initials'} during signing on a device that&apos;s signed in. There&apos;s nothing to set up here.</>}
        </div>
      </div>
      {hasSomething && (
        <form action={action} className="mt-3 flex items-center gap-2">
          <input type="hidden" name="kind" value={kind} />
          <input type="hidden" name="pngBase64" value="" />
          <input type="hidden" name="typed" value="" />
          <ClearBtn label={`Clear default ${label}`} />
          {feedback && (
            <span className={`text-[11.5px] ${feedback.ok ? 'text-success' : 'text-destructive'}`}>
              {feedback.ok ? '✓ ' : ''}{feedback.text}
            </span>
          )}
        </form>
      )}
    </div>
  );
}

function ClearBtn({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="inline-flex h-8 items-center px-3 rounded-md border border-border text-[12.5px] font-medium text-muted-foreground hover:text-destructive hover:border-destructive-border disabled:opacity-50"
    >
      {pending ? 'Clearing…' : label}
    </button>
  );
}
