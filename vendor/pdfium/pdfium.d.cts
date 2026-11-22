/**
 * The Emscripten module factory in pdfium.cjs. Typed loosely on purpose:
 * src/lib/flatten/pdfium.ts declares the few exports it calls.
 */
declare function PDFiumModule(moduleArg?: Record<string, unknown>): Promise<unknown>;
export = PDFiumModule;
