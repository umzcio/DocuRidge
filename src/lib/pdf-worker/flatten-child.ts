/**
 * The flatten worker child: entry point of `dist/pdf-flatten-worker.cjs`
 * (production, `/app/pdf-flatten-worker.cjs`) and, through tsx, of this
 * file in dev and tests. It embeds the pinned PDFium WebAssembly
 * (scripts/build-pdf-flatten-worker.mjs) and runs only the jobs that draw
 * with it (flatten-jobs.ts), under the same protocol, sandbox and limits as
 * the main bundle (child-core.ts, runner.ts).
 */

import { runPdfWorkerChild } from './child-core';
import { getFlattenJobHandler } from './flatten-jobs';

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  runPdfWorkerChild(getFlattenJobHandler);
}
