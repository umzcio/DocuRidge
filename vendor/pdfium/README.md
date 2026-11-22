# Vendored PDFium (WebAssembly)

The flattener (`src/lib/flatten`) draws every page of an upload with this
build of PDFium, and the canonical copy is built from those pictures. These
files are part of what a version 7 canonical copy is: the same upload drawn by
another build may differ by a pixel, so they are pinned and change only on
purpose.

| File | What it is |
|---|---|
| `pdfium.wasm` | PDFium compiled to WebAssembly by pdfium-lib, as published in the npm package `@hyzyla/pdfium` 3.0.0 (`dist/pdfium.wasm`), unchanged. |
| `pdfium.cjs` | The Emscripten glue that instantiates it, from the same package (`dist/index.cjs`, lines 737-5799, the module factory), unchanged apart from the short header, one helper the package's bundler had hoisted out of it, and a `module.exports` line. |
| `pdfium.d.cts` | A minimal type declaration for `pdfium.cjs`. |
| `LICENSE.pdfium` | PDFium's licence (BSD-3-Clause, with the Apache License 2.0 text PDFium ships). |
| `LICENSE.hyzyla-pdfium` | The MIT licence of `@hyzyla/pdfium`. |
| `licenses/` | Licences of the libraries PDFium's build compiles in (FreeType, libjpeg-turbo, OpenJPEG, Little CMS, zlib, ICU, Abseil, AGG, fast_float, simdutf, libpng, libtiff, LLVM libc), of the Emscripten glue, and of musl (MIT), on which the C library Emscripten links in is based. |

## Pin

`src/lib/flatten/pdfium-pin.ts` holds the SHA-256 of `pdfium.wasm` and of
`pdfium.cjs`. `npm run build` (scripts/build-pdf-flatten-worker.mjs) refuses
to bundle either file if it does not match, and embeds the WebAssembly in
`dist/pdf-flatten-worker.cjs`; the worker hashes the embedded bytes again each
time it starts PDFium (`src/lib/flatten/pdfium.ts`).

## Upgrading

1. Take `dist/pdfium.wasm` and the module factory of `dist/index.cjs` from the
   new `@hyzyla/pdfium` release (or an equivalent pdfium-lib build), and
   update the licence files if its components changed.
2. Set both hashes in `src/lib/flatten/pdfium-pin.ts`.
3. Bump `CURRENT_CANONICAL_VERSION` (`src/lib/pdf/canonical-result.ts`) and
   `FLATTENER_VERSION` (`src/lib/flatten/canonicalize-job.ts`) together:
   copies drawn by the new build are a new version.
4. Run the flatten tests and the pixel comparison described in SECURITY.md.

Only the C functions declared in `src/lib/flatten/pdfium.ts` are called.
