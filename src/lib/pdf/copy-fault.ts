/**
 * The kinds of fault the copy checks find (copy-checks.ts), apart from the
 * checks themselves: the parent process names a fault to a sender, and
 * validates one that crosses from the worker, without loading the modules
 * that parse PDFs. No imports.
 */

/**
 * What kind of fault a copy has:
 *
 *   - `'graphics_state'`: content that pops a graphics state it did not
 *     save, leaves a path or a text clip open, or cannot be read to its end
 *     as every viewer reads it: it could hide or move what is drawn after
 *     it, the signatures included;
 *   - `'draws_differently'`: something pdf.js and other viewers draw
 *     differently;
 *   - `'stops_drawing'`: content pdf.js stops drawing partway, or cannot
 *     draw at all;
 *   - `'image_budget'`: the copies of one seal hold more image data than
 *     one job may decode (`imageBudget`).
 */
export type CopyFault = 'graphics_state' | 'draws_differently' | 'stops_drawing' | 'image_budget';

const COPY_FAULTS: Record<CopyFault, true> = { graphics_state: true, draws_differently: true, stops_drawing: true, image_budget: true };

/** Whether `value` names a kind of fault: for what crosses from the worker, which parses untrusted files. */
export function isCopyFault(value: unknown): value is CopyFault {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(COPY_FAULTS, value);
}

/** What the checks make of one stored copy: it passes them all, or the kind of fault it has. */
export type CopyCheckResult = { ok: true } | { ok: false; fault: CopyFault };

