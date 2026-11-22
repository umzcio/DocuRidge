/**
 * The PDF worker child: entry point of `dist/pdf-worker.cjs` (production,
 * `/app/pdf-worker.cjs`) and, through tsx, of this file in dev and tests.
 * The protocol side is child-core.ts; this bundle runs the jobs in jobs.ts.
 */

import { runPdfWorkerChild } from './child-core';
import { getPdfJobHandler } from './jobs';

export { askParent } from './child-core';

// Run only as a program (the esbuild bundle, or `node --import tsx child.ts`),
// never when this module is merely imported. `require`/`module` exist only
// when this file runs as CommonJS, as it does in both of those cases.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  runPdfWorkerChild(getPdfJobHandler);
}
