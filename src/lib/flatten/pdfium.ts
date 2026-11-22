/**
 * PDFium in WebAssembly, for the flattener (flatten.ts): instantiate the
 * pinned build with a cap on its memory, and call its C API directly.
 *
 * Runs only in the flatten worker child (and inline under unit tests). The
 * glue never reads a file or fetches anything: the WebAssembly arrives as
 * bytes (wasm-source.ts) and is compiled and instantiated here, through
 * Emscripten's `instantiateWasm` hook, which is also where the one import
 * that grows its memory is wrapped.
 *
 * The raw C exports are used rather than the wrapper's classes: its page
 * render always asks for FPDF_LCD_TEXT (sub-pixel text, colour fringes that
 * depend on the screen), never draws form fields with the form-fill
 * environment, and walks nothing the font check needs.
 */

import { createHash } from 'node:crypto';
import pdfiumFactory from '../../../vendor/pdfium/pdfium.cjs';
import { PDFIUM_WASM_SHA256 } from './pdfium-pin';

/** The C functions the flattener calls, as Emscripten exports them (pointers are numbers). */
export interface PdfiumExports {
  _FPDF_InitLibraryWithConfig(config: number): void;
  _FPDF_LoadMemDocument64(data: number, size: number, password: number): number;
  _FPDF_GetLastError(): number;
  _FPDF_CloseDocument(doc: number): void;
  _FPDF_GetPageCount(doc: number): number;
  _FPDF_GetSecurityHandlerRevision(doc: number): number;
  _FPDF_GetFormType(doc: number): number;
  _FPDFDOC_InitFormFillEnvironment(doc: number, info: number): number;
  _FPDFDOC_ExitFormFillEnvironment(form: number): void;
  _FPDF_SetFormFieldHighlightAlpha(form: number, alpha: number): void;
  _FORM_OnAfterLoadPage(page: number, form: number): void;
  _FORM_OnBeforeClosePage(page: number, form: number): void;
  _FPDF_FFLDraw(form: number, bitmap: number, page: number, x: number, y: number, w: number, h: number, rotate: number, flags: number): void;
  _FPDF_LoadPage(doc: number, index: number): number;
  _FPDF_ClosePage(page: number): void;
  _FPDF_GetPageWidthF(page: number): number;
  _FPDF_GetPageHeightF(page: number): number;
  _FPDFBitmap_CreateEx(w: number, h: number, format: number, buffer: number, stride: number): number;
  _FPDFBitmap_FillRect(bitmap: number, x: number, y: number, w: number, h: number, color: number): number;
  _FPDFBitmap_GetBuffer(bitmap: number): number;
  _FPDFBitmap_GetStride(bitmap: number): number;
  _FPDFBitmap_Destroy(bitmap: number): void;
  _FPDF_RenderPageBitmap(bitmap: number, page: number, x: number, y: number, w: number, h: number, rotate: number, flags: number): void;
  _FPDFPage_CountObjects(page: number): number;
  _FPDFPage_GetObject(page: number, index: number): number;
  _FPDFPageObj_GetType(object: number): number;
  _FPDFFormObj_CountObjects(form: number): number;
  _FPDFFormObj_GetObject(form: number, index: number): number;
  _FPDFTextObj_GetFont(text: number): number;
  _FPDFTextObj_GetTextRenderMode(text: number): number;
  _FPDFFont_GetIsEmbedded(font: number): number;
  _FPDFFont_GetBaseFontName(font: number, buffer: number, length: number): number;
  _FPDFFont_GetFontData(font: number, buffer: number, length: number, outLength: number): number;
  _FPDFPage_GetAnnotCount(page: number): number;
  _FPDFPage_GetAnnot(page: number, index: number): number;
  _FPDFPage_CloseAnnot(annot: number): void;
  _FPDFAnnot_GetFlags(annot: number): number;
  _FPDFAnnot_GetObjectCount(annot: number): number;
  _FPDFAnnot_GetObject(annot: number, index: number): number;
  _malloc(size: number): number;
  _free(pointer: number): void;
}

export interface Pdfium extends PdfiumExports {
  /** The module's memory as it is now: read it again after any call that may grow it. */
  heap(): Uint8Array;
  /** Times a growth of the module's memory past the cap was refused since `resetGrowthRefusals`. */
  growthRefusals(): number;
  resetGrowthRefusals(): void;
}

// FPDF_LIBRARY_CONFIG, version 2: version, m_pUserFontPaths, m_pIsolate,
// m_v8EmbedderSlot, each 4 bytes in wasm32. No user font paths: the build
// has no system fonts, only PDFium's own (font-check.ts).
const LIBRARY_CONFIG_BYTES = 16;

/** The PDFium WebAssembly is not the pinned build. */
export class PdfiumPinError extends Error {
  constructor(readonly actual: string) {
    super(`The PDFium WebAssembly is not the pinned build (sha256 ${actual})`);
    this.name = 'PdfiumPinError';
  }
}

/** Throws PdfiumPinError unless `wasm` hashes to PDFIUM_WASM_SHA256. */
export function assertPinnedPdfium(wasm: Uint8Array): void {
  const actual = createHash('sha256').update(wasm).digest('hex');
  if (actual !== PDFIUM_WASM_SHA256) throw new PdfiumPinError(actual);
}

/**
 * Compile and instantiate PDFium from `wasm` (which must be the pinned
 * build) and initialise the library. Growth of its memory past
 * `memoryCapBytes` is refused: the allocation that asked for it fails, and
 * PDFium either reports that (a null bitmap) or aborts, which surfaces as a
 * thrown `WebAssembly.RuntimeError`. Either way the refusal is counted, so a
 * caller can tell a page drawn whole from one PDFium gave up on part of
 * (`growthRefusals`). The glue may overshoot a growth it allows by up to a
 * fifth of the heap, so the memory stays under 1.2 times the cap.
 */
export async function loadPdfium(wasm: Uint8Array, memoryCapBytes: number): Promise<Pdfium> {
  assertPinnedPdfium(wasm);
  let refusals = 0;
  const pdfium = (await pdfiumFactory({
    instantiateWasm(
      imports: { env: Record<string, unknown> },
      done: (instance: WebAssembly.Instance, compiled: WebAssembly.Module) => void,
    ) {
      const compiled = new WebAssembly.Module(wasm as Uint8Array<ArrayBuffer>);
      const grow = imports.env.emscripten_resize_heap as (requested: number) => number | boolean;
      imports.env.emscripten_resize_heap = (requested: number) => {
        if (requested >>> 0 > memoryCapBytes) {
          refusals++;
          return 0;
        }
        return grow(requested);
      };
      const instance = new WebAssembly.Instance(compiled, imports as WebAssembly.Imports);
      done(instance, compiled);
      return instance.exports;
    },
    // PDFium's own warnings are not ours to print.
    print() {},
    printErr() {},
  })) as PdfiumExports & { HEAPU8: Uint8Array };

  const config = pdfium._malloc(LIBRARY_CONFIG_BYTES);
  if (!config) throw new Error('PDFium could not allocate its configuration');
  const view = new DataView(pdfium.HEAPU8.buffer, config, LIBRARY_CONFIG_BYTES);
  for (let at = 0; at < LIBRARY_CONFIG_BYTES; at += 4) view.setUint32(at, 0, true);
  view.setUint32(0, 2, true);
  pdfium._FPDF_InitLibraryWithConfig(config);
  pdfium._free(config);

  return Object.assign(pdfium, {
    heap: () => pdfium.HEAPU8,
    growthRefusals: () => refusals,
    resetGrowthRefusals: () => {
      refusals = 0;
    },
  });
}
