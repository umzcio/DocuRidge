import { existsSync } from 'node:fs';
import path from 'node:path';
import type { PdfWorkerBundle } from './protocol';

/** Each bundle's source entry (dev and tests), its esbuild bundle's file name, and the variable that overrides both. */
const BUNDLES: Record<PdfWorkerBundle, { source: string; bundle: string; env: string }> = {
  main: { source: 'child.ts', bundle: 'pdf-worker.cjs', env: 'PDF_WORKER_ENTRY' },
  flatten: { source: 'flatten-child.ts', bundle: 'pdf-flatten-worker.cjs', env: 'PDF_FLATTEN_WORKER_ENTRY' },
};

/**
 * The source entry, for dev and tests. Takes the root as a parameter so
 * Next's output tracing cannot resolve it statically and copy the source
 * file into the standalone build, where it is never used.
 */
function sourceEntry(root: string, bundle: PdfWorkerBundle): string {
  return path.join(root, 'src', 'lib', 'pdf-worker', BUNDLES[bundle].source);
}

export interface PdfWorkerEntry {
  /** The script `fork` runs. */
  file: string;
  /** Node flags it needs (the runner adds the heap cap). */
  execArgv: string[];
  /**
   * Run under Node's permission model (read only the entry file). True for a
   * bundled `.cjs`; false for the tsx source entry, because tsx must read the
   * whole source tree and node_modules to compile it.
   */
  sandboxed: boolean;
}

function entryFor(file: string): PdfWorkerEntry | null {
  if (!existsSync(file)) return null;
  const ts = file.endsWith('.ts');
  return { file, execArgv: ts ? ['--import', 'tsx'] : [], sandboxed: !ts };
}

/**
 * Where a PDF worker bundle's child lives, checked with existence tests only
 * (no spawn), so /readyz can call it on every probe. For the main bundle
 * (`'main'`, the default):
 *   1. `PDF_WORKER_ENTRY` when set (null if that file is missing: a set but
 *      wrong path is a misconfiguration, not a reason to fall back);
 *   2. `<cwd>/pdf-worker.cjs`, the esbuild bundle in the production image;
 *   3. outside production only: `src/lib/pdf-worker/child.ts` through tsx.
 * The flatten bundle (`'flatten'`, which embeds PDFium) is found the same
 * way through `PDF_FLATTEN_WORKER_ENTRY`, `<cwd>/pdf-flatten-worker.cjs` and
 * `src/lib/pdf-worker/flatten-child.ts`; when only `PDF_WORKER_ENTRY` is
 * set, its sibling is used (`pdf-flatten-worker.cjs` beside a bundle,
 * `flatten-child.ts` beside a source entry), so a deployment that moved the
 * main bundle finds the other beside it.
 */
export function resolvePdfWorkerEntry(bundle: PdfWorkerBundle = 'main'): PdfWorkerEntry | null {
  const spec = BUNDLES[bundle];
  const explicit = process.env[spec.env];
  if (explicit) return entryFor(path.resolve(explicit));
  const mainExplicit = bundle === 'flatten' ? process.env[BUNDLES.main.env] : undefined;
  if (mainExplicit) {
    const main = path.resolve(mainExplicit);
    return entryFor(path.join(path.dirname(main), main.endsWith('.ts') ? spec.source : spec.bundle));
  }
  const bundled = path.join(process.cwd(), spec.bundle);
  if (existsSync(bundled)) return { file: bundled, execArgv: [], sandboxed: true };
  if (process.env.NODE_ENV !== 'production') {
    const source = sourceEntry(process.cwd(), bundle);
    if (existsSync(source)) return { file: source, execArgv: ['--import', 'tsx'], sandboxed: false };
  }
  return null;
}
