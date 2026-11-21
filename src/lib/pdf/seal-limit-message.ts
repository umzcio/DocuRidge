/**
 * The words for a PDF limit a document is over, for whoever tells a sender:
 * the seal's failure (envelopes/lifecycle.ts) and the send-time check
 * (envelope-seal-check.ts). Parent-side; reads the limits from this
 * process's configuration and parses nothing.
 */
import { getSealImageByteLimit, getSealImagePixelLimit } from '../signing/signature-image';
import { PdfDecodeLimitError, getPdfDecodeLimits } from './decode-limits';
import { getParseObjectCeiling } from './object-ceiling';
import {
  getEnvelopeSealLimits,
  getPdfSealLimits,
  type PdfComplexityError,
  type PdfComplexityLimit,
} from './seal-limits';

/**
 * Fixed text for an image stored on the envelope (a signature, initials, a
 * drawing or a stamp) that the seal cannot embed. Only rows from before
 * images were held to the seal's own decoder when they arrive can hold one.
 */
export const SEAL_IMAGE_UNREADABLE_MESSAGE =
  'A signature, drawing or stamp image stored on this envelope is damaged or in a form the sealed document cannot show';

/**
 * Fixed text for each cap a seal can hit, with the numbers from this
 * process's own configuration. `envelope.seal_failed` is a signed audit event
 * that later sealed manifests carry, and a limit error usually comes back
 * from the PDF worker, whose message text is the child's: so the text
 * recorded and shown is chosen here from the (validated) limit, never taken
 * from the error.
 */
export function sealLimitMessage(err: PdfComplexityError | PdfDecodeLimitError): string {
  if (err instanceof PdfDecodeLimitError) {
    const decode = getPdfDecodeLimits();
    return err.limit === 'stream'
      ? `PDF stream decodes past the ${decode.maxStreamBytes}-byte per-stream limit`
      : `PDF streams decode past the ${decode.maxTotalBytes}-byte per-document limit`;
  }
  const doc = getPdfSealLimits();
  const envelope = getEnvelopeSealLimits();
  const messages: Record<PdfComplexityLimit, () => string> = {
    envelope_items: () => `The envelope has more than ${envelope.maxItems} documents`,
    envelope_pages: () => `The envelope's documents have more than ${envelope.maxPages} pages in total`,
    envelope_seal_objects: () => `The envelope's documents together reach more than ${envelope.maxSealObjects} objects`,
    envelope_seal_bytes: () => `The envelope's documents together reach more than ${envelope.maxSealBytes} bytes of stream data`,
    pages: () => `PDF has more than ${doc.maxPages} pages`,
    parse_objects: () => `The PDF declares more than ${getParseObjectCeiling()} objects`,
    seal_objects: () => `PDF pages reach more than ${doc.maxSealObjects} objects`,
    seal_bytes: () => `PDF pages reach more than ${doc.maxSealBytes} bytes of stream data`,
    seal_image_pixels: () => `The envelope's images together declare more than ${getSealImagePixelLimit()} pixels`,
    seal_image_bytes: () => `The envelope's images together take more than ${getSealImageByteLimit()} bytes`,
    seal_image_unreadable: () => SEAL_IMAGE_UNREADABLE_MESSAGE,
    colour_work: () => "A document's colour spaces and functions take more work to check than one document may",
    form_fields: () => `PDF form has more than ${doc.maxFormFields} fields`,
    form_widgets: () => `PDF form has more than ${doc.maxFormWidgets} widgets`,
    form_depth: () => `PDF form fields nest deeper than ${doc.maxFormDepth} levels`,
    form_shape: () => 'PDF form field tree shares or loops back to a field',
    annotations: () => `PDF pages list more than ${doc.maxAnnotations} annotations`,
  };
  return Object.prototype.hasOwnProperty.call(messages, err.limit)
    ? messages[err.limit]()
    : 'PDF exceeds a configured limit';
}
