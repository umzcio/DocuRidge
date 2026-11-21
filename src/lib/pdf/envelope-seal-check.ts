/**
 * Send-time check that every document of an envelope can be sealed.
 *
 * Upload (src/lib/storage.ts) canonicalizes every PDF and stores its seal
 * cost on the DocumentFile row, refusing one that sealing could not process.
 * An envelope can also carry documents that never went through that check:
 * items reused from a template or a public form (they reference the
 * template's DocumentFile), and anything stored before canonical copies
 * existed. Sealing runs after the last signer has signed, so such a document
 * must be refused when the envelope is sent, before anyone signs, not
 * discovered at completion.
 *
 * So must a document whose stored copy an earlier canonicalizer wrote and
 * the current copy checks would refuse at the seal: a template made before
 * an upgrade keeps its row, and every envelope made from it would otherwise
 * collect its signatures and then fail to seal. Such a copy is run through
 * the checks here (`ensureCanonicalChecked`), once.
 *
 * The cost is read from the row (canonical-source.ts), which canonicalizes a
 * legacy row once, checks an older copy once, and stores the result of
 * either, a refusal as well as a pass; sending the same template again
 * (or posting its public form again) runs no job.
 */

import { childLogger } from '../logger';
import { CanonicalUnavailableError } from '../storage';
import { PdfWorkerError } from '../pdf-worker/runner';
import { CanonicalCopyFaultError, CanonicalRefusedError, ensureCanonicalChecked, type CanonicalDocument } from './canonical-source';
import { PdfDecodeLimitError } from './decode-limits';
import { QpdfMissingError } from './decrypt';
import { SealedContentStructureError } from './page-tree';
import { sealLimitMessage } from './seal-limit-message';
import { CanonicalCheckDeferredError, canonicalCheckDeferredMessage, canonicalCopyFaultMessage } from './seal-errors';
import {
  PdfComplexityError,
  assertEnvelopeItemCount,
  assertEnvelopeSealCost,
  type PdfSealCost,
} from './seal-limits';

/**
 * An envelope holds a document that sealing could not process. The message is
 * safe to show. `retryable` is true when nothing is wrong with the envelope
 * and the same request may succeed later (the PDF worker was busy or could
 * not start); callers answer that as "try again", not as a bad request.
 */
export class EnvelopeNotSealableError extends Error {
  readonly code = 'envelope_not_sealable';
  readonly retryable: boolean;
  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = 'EnvelopeNotSealableError';
    this.retryable = options.retryable ?? false;
  }
}

export interface SealCheckItem {
  title: string;
  documentFileId: string;
}

const BUSY_MESSAGE = 'DocuRidge is busy processing other documents. Try sending again in a minute.';

const log = childLogger({ module: 'envelope-seal-check' });

/** One item's canonical copy (with its seal cost), or the EnvelopeNotSealableError that names the document. */
async function itemCanonical(item: SealCheckItem, anonymous: boolean): Promise<CanonicalDocument> {
  const unreadable = () =>
    new EnvelopeNotSealableError(`"${item.title}" could not be read, so it could not be sealed. Replace it before sending.`);
  try {
    return (await ensureCanonicalChecked(item.documentFileId, { anonymous })).document;
  } catch (err) {
    // The check of an older copy gave no verdict and is waiting to be run
    // again: no job ran for this request, and none will until then. Not
    // "replace it" (nothing is known to be wrong with it), and not
    // `retryable` (the same request, sent again now, gets the same answer).
    if (err instanceof CanonicalCheckDeferredError) {
      throw new EnvelopeNotSealableError(
        `This envelope can't be sent yet: ${canonicalCheckDeferredMessage(item.title, err.retryAt)} Try sending again then, or upload the document again and use the new upload.`,
      );
    }
    if (err instanceof CanonicalRefusedError) {
      throw new EnvelopeNotSealableError(`"${item.title}" can't be sent: ${err.message}`);
    }
    // A copy an earlier version made that this version would refuse at the
    // seal: said now, and with what to do about it.
    if (err instanceof CanonicalCopyFaultError) {
      throw new EnvelopeNotSealableError(`This envelope can't be sent: ${canonicalCopyFaultMessage(item.title, err.fault)}`);
    }
    if (err instanceof PdfWorkerError) {
      if (err.reason === 'busy' || err.reason === 'unavailable') {
        throw new EnvelopeNotSealableError(BUSY_MESSAGE, { retryable: true });
      }
      // A crash, timeout or out-of-memory may be transient: unreadable now.
      // A legacy row's canonicalize job is tried again on the next send; an
      // older copy's check is too, once, and then only after a wait (above).
      throw unreadable();
    }
    // A limit the stored copy is over, by the current checks' own verdict
    // (answered now, or noted in the row earlier): the limit is named, as
    // the seal's failure names it, in this process's words and numbers
    // (the error's own text is the worker's). An answer about the
    // document, not a failed check: nothing to log as an error.
    if (err instanceof PdfComplexityError && err.limit === 'colour_work') {
      // A fixed bound, which no setting moves: only another copy of the document helps.
      throw new EnvelopeNotSealableError(
        `"${item.title}" can't be sent: ${sealLimitMessage(err)}. Replace the document with a re-saved or printed-to-PDF copy.`,
      );
    }
    if (err instanceof PdfComplexityError || err instanceof PdfDecodeLimitError) {
      throw new EnvelopeNotSealableError(
        `"${item.title}" can't be sent: ${sealLimitMessage(err)}. Ask your administrator about the PDF limits, or replace the document with a re-saved or printed-to-PDF copy.`,
      );
    }
    // Likewise a copy whose structure the checks cannot read: the document's, and one to replace.
    if (err instanceof SealedContentStructureError) throw unreadable();
    // A deployment fault (no qpdf) or a missing row or file: the child's or the system's text is never shown.
    if (err instanceof CanonicalUnavailableError || err instanceof QpdfMissingError) throw unreadable();
    // Anything else (a database or file-system error) may carry paths or
    // SQL in its message: logged by name only, answered with the fixed text.
    log.error(
      { documentFileId: item.documentFileId, err: err instanceof Error ? err.name : 'unknown' },
      'send-time seal check failed',
    );
    throw unreadable();
  }
}

/**
 * Throw `EnvelopeNotSealableError` unless the envelope's documents can be
 * sealed: each within the per-document caps (the error names the document),
 * and all of them within the envelope-wide caps on the number of documents
 * and on their summed cost. `extra` is the cost of a document about to be
 * added that is not in `items` yet. Returns each item's canonical copy
 * (sha256, page count, seal cost), in order. `anonymous` says the request
 * is a public form's visitor's, whose checks of an older copy that give no
 * verdict are counted apart from everyone else's (`ensureCanonicalChecked`).
 */
export async function assertEnvelopeItemsSealable(
  items: readonly SealCheckItem[],
  extra: readonly PdfSealCost[] = [],
  options: { anonymous?: boolean } = {},
): Promise<CanonicalDocument[]> {
  envelopeCheck(() => assertEnvelopeItemCount(items.length + extra.length));
  const documents: CanonicalDocument[] = [];
  for (const item of items) {
    documents.push(await itemCanonical(item, options.anonymous === true));
  }
  envelopeCheck(() => assertEnvelopeSealCost([...documents.map((doc) => doc.sealCost), ...extra]));
  return documents;
}

/**
 * Throw `EnvelopeNotSealableError` unless documents with these seal costs fit
 * the envelope-wide caps together (the same sums, and the same message, as
 * `assertEnvelopeItemsSealable`). For costs not stored yet: the builder runs
 * it after preparing each document, so a request stops holding canonical
 * copies once they could never be saved as one envelope.
 */
export function assertEnvelopeCostsSealable(costs: readonly PdfSealCost[]): void {
  envelopeCheck(() => assertEnvelopeSealCost(costs));
}

function envelopeCheck(check: () => unknown): void {
  try {
    check();
  } catch (err) {
    if (!(err instanceof PdfComplexityError)) throw err;
    throw new EnvelopeNotSealableError(
      err.limit === 'envelope_items'
        ? `${err.message}. Split the documents across several envelopes.`
        : `This envelope is too large to seal: ${err.message}. Remove documents or split them across several envelopes.`,
    );
  }
}
