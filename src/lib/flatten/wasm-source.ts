import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The PDFium WebAssembly's bytes. Dev and tests read the vendored file; the
 * flatten worker bundle replaces this module with one that embeds them
 * (scripts/build-pdf-flatten-worker.mjs), so the sandboxed child reads no
 * file. Either way the bytes are hashed against the pin before use
 * (pdfium.ts).
 */
export function pdfiumWasmBytes(): Uint8Array {
  return new Uint8Array(readFileSync(path.join(process.cwd(), 'vendor', 'pdfium', 'pdfium.wasm')));
}
