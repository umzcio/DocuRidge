import { Banner } from '@/components/ui/banner';

/**
 * The sender's notice about fields whose validation pattern can take too
 * long to check (`storedPatternWarnings` in src/lib/envelopes/pattern-warnings.ts
 * makes the sentences). Renders nothing when there are none.
 */
export function SlowPatternWarnings({ warnings, className }: { warnings: ReadonlyArray<string>; className?: string }) {
  if (warnings.length === 0) return null;
  return (
    <Banner tone="warning" role="status" className={className}>
      <div>
        <p className="font-medium">
          {warnings.length === 1 ? 'A format rule on this document is slow to check.' : 'Format rules on this document are slow to check.'}
        </p>
        <ul className="mt-1 space-y-1 text-[12.5px] leading-snug">
          {warnings.map((warning, i) => (
            <li key={i} className="break-words">{warning}</li>
          ))}
        </ul>
      </div>
    </Banner>
  );
}
