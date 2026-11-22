/**
 * The `canonicalize` job since version 7: flatten an upload (flatten.ts)
 * and answer in the shape the parent validates (canonical-result.ts,
 * `parseCanonicalizeResult`), with the version this worker was built with.
 * Runs in the flatten worker child (and inline under unit tests).
 */

import type { CanonicalizeResult } from '../pdf/canonicalize';
import { getPdfSealLimits } from '../pdf/seal-limits';
import { DEFAULT_FLATTEN_WASM_MB, flattenPdf } from './flatten';
import { flattenedCopyCost, flattenedCopyMaxBytes } from './limits';
import { readFlattenedCopy } from './writer';
import { pdfiumWasmBytes } from './wasm-source';
import { PdfiumPinError } from './pdfium';

/** The version a worker whose PDFium is not the pinned build reports: none the parent accepts. */
export const UNPINNED_VERSION = 0;

/**
 * The version of the canonical copies this worker writes. It must equal
 * CURRENT_CANONICAL_VERSION (canonical-result.ts), which the parent stamps
 * on rows and checks each reported version against: bump both together
 * (and on any PDFium upgrade, pdfium-pin.ts).
 */
export const FLATTENER_VERSION = 7;

/** The cap on PDFium's memory: PDF_FLATTEN_WASM_MB (MiB), default DEFAULT_FLATTEN_WASM_MB. */
export function flattenWasmCapBytes(): number {
  const raw = process.env.PDF_FLATTEN_WASM_MB;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  const mb = Number.isFinite(parsed) && parsed >= 64 && parsed <= 2048 ? parsed : DEFAULT_FLATTEN_WASM_MB;
  return mb * 1024 * 1024;
}

/**
 * Flatten `bytes` into its canonical copy, or say why not. A refusal is an
 * answer; only a fault of the worker itself (a PDFium that is not the
 * pinned build) throws.
 */
export async function canonicalizeByFlattening(bytes: Uint8Array): Promise<CanonicalizeResult & { version: number }> {
  const limits = getPdfSealLimits();
  let outcome: Awaited<ReturnType<typeof flattenPdf>>;
  try {
    outcome = await flattenPdf(bytes, {
      wasm: pdfiumWasmBytes(),
      memoryCapBytes: flattenWasmCapBytes(),
      maxPages: limits.maxPages,
      maxImageBytes: (pageCount) => flattenedCopyMaxBytes(pageCount, limits),
    });
  } catch (err) {
    // A PDFium that is not the pinned build is not this version's
    // flattener: answered as a worker of no version, which the parent takes
    // as a deployment fault (unavailable, nothing stored; canonical-result.ts),
    // not as a refusal of the document.
    if (err instanceof PdfiumPinError) return { ok: false, key: 'unreadable_pdf', version: UNPINNED_VERSION };
    throw err;
  }
  if (!outcome.ok) {
    return {
      ok: false,
      key: outcome.key,
      ...(outcome.font !== undefined ? { font: outcome.font } : {}),
      version: FLATTENER_VERSION,
    };
  }
  const sealCost = flattenedCopyCost(readFlattenedCopy(outcome.bytes, { maxPages: limits.maxPages }).pages);
  if (sealCost.bytes > limits.maxSealBytes || sealCost.objects > limits.maxSealObjects) {
    return { ok: false, key: 'pdf_too_complex', version: FLATTENER_VERSION };
  }
  return { ok: true, bytes: outcome.bytes, pageCount: outcome.pageCount, sealCost, version: FLATTENER_VERSION };
}
