/**
 * The flatten bundle's job handlers (flatten-child.ts): the jobs that draw
 * with PDFium. Runs in the flatten worker child (and inline under unit
 * tests); must not import the database, keys or env loader.
 */

import { canonicalizeByFlattening, flattenWasmCapBytes } from '../flatten/canonicalize-job';
import { loadPdfium } from '../flatten/pdfium';
import { pdfiumWasmBytes } from '../flatten/wasm-source';
import { PING_REPLY, type PdfJobHandler, type PdfJobKind } from './protocol';

type HandlerTable = { [K in PdfJobKind]?: PdfJobHandler<K> };

const HANDLERS: HandlerTable = {
  // With the version this worker was built with: the parent refuses any
  // other (canonical-result.ts), so a stale bundle stamps no row.
  canonicalize: async (input) => canonicalizeByFlattening(input.bytes),
  // /readyz: PDFium starts, and is the pinned build (pdfium.ts).
  flattenPing: async () => {
    await loadPdfium(pdfiumWasmBytes(), flattenWasmCapBytes());
    return PING_REPLY;
  },
};

/** The handler for `kind` in this bundle, or a clear error when it has none. */
export function getFlattenJobHandler<K extends PdfJobKind>(kind: K): PdfJobHandler<K> {
  const handler = Object.prototype.hasOwnProperty.call(HANDLERS, kind) ? HANDLERS[kind] : undefined;
  if (!handler) throw new Error(`No PDF job handler is registered for "${String(kind)}" in the flatten worker`);
  return handler as PdfJobHandler<K>;
}
