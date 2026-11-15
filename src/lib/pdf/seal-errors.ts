/**
 * Parent-side seal errors. Kept apart from seal.ts so code that records seal
 * failures (lifecycle.ts) can tell them apart without loading the sealer.
 */
import type { CopyFault } from './copy-fault';
import { SealedContentStructureError } from './page-tree';
import { PdfWorkerError } from '../pdf-worker/errors';

/** The sender's text for a document whose canonical copy the seal cannot use. */
export function canonicalSealSourceMessage(title: string): string {
  return `"${title}" could not be prepared for sealing. Replace the document and send it again.`;
}

/**
 * One envelope item could not be taken from its canonical copy (refused,
 * missing, or not the bytes its row names). Thrown only in the parent, by
 * the seal's `canonicalSealSource`, so its title is the item's own title
 * from the database, never text from the PDF worker; a
 * SealedContentStructureError revived from the worker stays the plain class.
 */
export class CanonicalSealSourceError extends SealedContentStructureError {
  /**
   * `judged`: what is stored was looked at and found wanting (the
   * canonicalizer refused the document, or the copy is not the bytes its row
   * names), which no retry changes. `unavailable`: the copy could not be
   * read, or made and written, this time (a missing file, an I/O error, a
   * volume not mounted, a full disk): nothing was judged, and a retry after
   * the fault clears can succeed.
   */
  constructor(
    readonly title: string,
    readonly source: 'judged' | 'unavailable' = 'judged',
  ) {
    super(source === 'judged' ? canonicalSealSourceMessage(title) : canonicalSealSourceUnavailableMessage(title));
    this.name = 'CanonicalSealSourceError';
  }
}

/** The sender's text for a document whose canonical copy could not be read or made just now. */
export function canonicalSealSourceUnavailableMessage(title: string): string {
  return `"${title}" could not be read from storage. Try again; if it keeps failing, contact your administrator.`;
}

/** What is wrong with a stored copy, for each kind of fault the copy checks find: the middle of a sentence. */
export const COPY_FAULT_WORDS: Record<CopyFault, string> = {
  graphics_state: 'holds content that would hide or move the signatures and field values drawn on it',
  draws_differently: 'holds content that the signing page and other PDF viewers would draw differently',
  stops_drawing: 'holds content that the signing page stops drawing partway, or cannot draw',
  image_budget: 'holds more image data than one seal may check',
};

/**
 * The sender's text for a document whose stored copy an earlier version of
 * DocuRidge made and the current checks refuse. The remedy is the same for
 * every fault and is not "re-save the file": the same file uploaded again
 * gets a copy made by the current version, which rewrites what it can
 * (colour profiles, transfer functions) and refuses the rest at once.
 */
export function canonicalCopyFaultMessage(title: string, fault: CopyFault): string {
  return `"${title}" was prepared by an earlier version of DocuRidge, and its stored copy ${COPY_FAULT_WORDS[fault]}. Upload the document again and use the new upload.`;
}

/**
 * One envelope item's stored copy does not pass the current copy checks
 * (canonical-source.ts, `ensureCanonicalChecked`). Thrown only in the
 * parent, before the seal job runs, with the item's own title; permanent,
 * like any SealedContentStructureError: the stored copy never changes.
 */
export class CanonicalCopyFaultSealError extends SealedContentStructureError {
  constructor(readonly title: string, readonly fault: CopyFault) {
    super(canonicalCopyFaultMessage(title, fault), fault);
    this.name = 'CanonicalCopyFaultSealError';
  }
}

/** Roughly how long until `retryAt` (ms since the epoch), for a sentence: "about 5 minutes", "about 2 hours". */
export function aboutWait(retryAt: number, now: number = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((retryAt - now) / 60_000));
  if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * The sender's text for a document whose stored copy an earlier version
 * made and whose check gave no verdict (it ran out of time or memory, or
 * the worker crashed), while the next check waits its turn. Nothing is
 * known to be wrong with the document, and trying again at once runs
 * nothing: it says so, and roughly when the check can run again.
 */
export function canonicalCheckDeferredMessage(title: string | undefined, retryAt: number, now: number = Date.now()): string {
  const which = title === undefined ? 'A document' : `"${title}"`;
  return `${which} was prepared by an earlier version of DocuRidge, and the check of its stored copy could not be completed. It can be checked again in ${aboutWait(retryAt, now)}.`;
}

/**
 * The check of a stored copy is waiting after attempts that gave no verdict
 * (canonical-source.ts, `ensureCanonicalChecked`): no job was run for this
 * request. A `PdfWorkerError` with the reason the last attempt ended on, so
 * whatever treats that as retryable still does; `retryAt` is when a job may
 * next run (ms since the epoch), and `title` the item's own title from the
 * database, where the caller knows it.
 */
export class CanonicalCheckDeferredError extends PdfWorkerError {
  constructor(private readonly unfinished: 'timeout' | 'out_of_memory' | 'crashed', readonly retryAt: number, readonly title?: string) {
    super(unfinished, 'The check of a stored canonical copy gave no verdict and is waiting to be run again');
    this.name = 'CanonicalCheckDeferredError';
  }

  /** The same error, naming the envelope item whose copy it is. */
  withTitle(title: string): CanonicalCheckDeferredError {
    return new CanonicalCheckDeferredError(this.unfinished, this.retryAt, title);
  }
}
