/**
 * The PDFium build the flattener renders with, pinned by SHA-256.
 *
 * The files live in vendor/pdfium (see its README.md): `pdfium.wasm`, the
 * WebAssembly PDFium of pdfium-lib as @hyzyla/pdfium 3.0.0 ships it, and
 * `pdfium.cjs`, that package's Emscripten glue. The build refuses to bundle
 * either if it does not hash to the value here
 * (scripts/build-pdf-flatten-worker.mjs), and the flatten worker hashes the
 * WebAssembly it embeds before it instantiates it (pdfium.ts), so a canonical
 * copy is only ever drawn by these exact bytes.
 *
 * Upgrading PDFium is a deliberate commit: replace the files, set both
 * hashes here, and bump CURRENT_CANONICAL_VERSION (canonical-result.ts), since
 * another PDFium may draw the same upload differently and a copy's version
 * must say which build drew it.
 */

/** sha256 of vendor/pdfium/pdfium.wasm. */
export const PDFIUM_WASM_SHA256 = 'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c';

/** sha256 of vendor/pdfium/pdfium.cjs (checked when the bundle is built). */
export const PDFIUM_GLUE_SHA256 = '405e147685340992b0a51659fdbc4d930a2afed8057c1115ec9f1224d57c0607';

/** Where the pinned build comes from, for logs and docs. */
export const PDFIUM_BUILD = '@hyzyla/pdfium 3.0.0 (pdfium-lib WebAssembly build)';
