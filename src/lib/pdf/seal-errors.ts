/**
 * Parent-side seal errors. Kept apart from seal.ts so code that records seal
 * failures (lifecycle.ts) can tell them apart without loading the sealer.
 */
import type { CopyFault } from './copy-fault';
import { SealedContentStructureError } from './page-tree';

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
