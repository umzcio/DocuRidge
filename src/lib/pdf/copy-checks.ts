/**
 * The checks a canonical copy passes before anyone signs it, in the one
 * order they run in. Signers review the copy in pdf.js; relying parties open
 * the sealed file in Chrome or Edge (PDFium). Each check below refuses a
 * copy the two would draw differently, and each lives in a module of its
 * own; this one only says which run, in what order, under which budgets,
 * for the two places that run them:
 *
 *   - canonicalize.ts, on the copy it has just written: all of them;
 *   - seal-render.ts, on each copy it is about to seal:
 *     `assertCopyResourcesDrawAlike` always, and
 *     `assertCopyContentDrawsAlike` for a copy whose row does not record
 *     these checks at their current revision (one whose row does passed
 *     them, on these same bytes, when it was written or checked);
 *   - `checkStoredCopy`, the `checkCopy` job, on such a copy at send and
 *     before its seal.
 *
 * So a rule added to either function is run at upload and, for every copy
 * stored before it, at send and seal time, with no second list to keep in
 * step: add it here, then raise COPY_CHECKS_REVISION (canonical-result.ts)
 * so that stored copies count as unchecked. copy-checks-revision.test.ts
 * fails when this module, or any module it runs, changes and the revision
 * does not. (Not CURRENT_CANONICAL_VERSION: since version 7 that names the
 * flattener's output, and these checks are only version 6's.)
 *
 * The order is cheapest first, so a copy that will be refused costs little:
 *
 *   1. dictionaries (resource-check.ts, and through it geometry-check.ts,
 *      pattern-resources.ts and colour-check.ts). Nothing is decoded but
 *      pattern cells, a soft mask's /G that has no /Resources, sampled
 *      functions, lookup tables, ICC profiles and calculator programs,
 *      which are small in what real tools write and bounded by the decode
 *      limits in what they are not. Nothing whose size grows with a
 *      picture is read here: a mesh's vertices are step 3's;
 *   2. content: every content stream is decoded and lexed once
 *      (`CopyContent`, page-content.ts) for its graphics state and operands
 *      (content-lexer.ts), then for how many operators pdf.js would run in
 *      all, then for its colour operators and the shadings it paints, then
 *      for its
 *      inline images, whose data is read as both viewers read it
 *      (stream-data-check.ts);
 *   3. stream data: every other stream that is not an image, read both ways
 *      (stream-data-check.ts), and the vertices of each mesh shading that
 *      has a function, against that function (colour-check.ts,
 *      `assertMeshFunctionsDrawAlike`);
 *   4. images, read both ways (resource-check.ts): the most data by far;
 *   5. pdf.js itself, over every page, the fonts it draws from, and what
 *      its operator lists paint at a size or in a place the viewers part on
 *      (pdfjs-content-check.ts, pdfjs-font-check.ts, pdfjs-paint-check.ts):
 *      last, on a copy the rest have bounded.
 *
 * Budgets. Each numbered step decodes under one budget of its own, so what
 * a document may hold is what each kind of data is bounded to, not a sum
 * that honest documents would share out: content and the dictionary rules'
 * small streams under the general decode limits (decode-limits.ts), each
 * decoded once; stream data and inline-image data under twice the general
 * total, for the two readings; images under the image budget
 * (IMAGE_DECODE_TOTAL_BYTES a document, and `imageBudget` across a seal);
 * pdf.js under the general limits again (`boundPdfjsDecodes`), with a step
 * budget for the fonts.
 *
 * A copy that fails is reported as a `CopyCheckError` saying which kind of
 * fault it was: the upload refuses every kind alike, the seal words each.
 * Decode and complexity limits, and a hidden layer (`SourcePolicyError`),
 * pass through as they are.
 *
 * Worker-side: the check modules named above and decode-limits.ts. No
 * prisma, env, crypto, audit or logger imports, and no file reads.
 */

import type { PDFDocument } from 'pdf-lib';
import { PdfDecodeLimitError, loadPdfWithDecodeLimits, withPdfDecodeBudget } from './decode-limits';
import { assertMeshFunctionsDrawAlike } from './colour-check';
import { type CopyCheckResult, type CopyFault } from './copy-fault';
import { sealedMaxParseObjects } from './page-tree';

export { isCopyFault, type CopyCheckResult, type CopyFault } from './copy-fault';
import {
  ContentRunError, CopyContent, GraphicsStateError, assertColourOperandsAgree, assertContentRunBounded, assertGraphicsStateBalanced,
  assertShadingBackgroundsAgree, assertShadingCoordsInReach,
} from './page-content';
import { PdfjsContentError, assertPdfjsDrawsAllContent } from './pdfjs-content-check';
import {
  ImageDecodeBudgetError, assertImagesDecodeAlike, assertResourcesDrawAlike, type ImageDecodeBudget,
} from './resource-check';
import { PdfComplexityError } from './seal-limits';
import { SourcePolicyError } from './source-policy';
import { assertInlineImagesReadAlike, assertStreamsReadAlike } from './stream-data-check';

/** A canonical copy that one of the checks refuses. `reason` is what the check threw: for logs and tests, never shown to users. */
export class CopyCheckError extends Error {
  readonly code = 'pdf_copy_check';
  constructor(readonly fault: CopyFault, readonly reason: unknown) {
    super(`A canonical copy is refused (${fault}): ${reason instanceof Error ? reason.message : String(reason)}`);
    this.name = 'CopyCheckError';
  }
}

/** The fault an error of a check's own names, whatever step threw it. */
function faultOf(err: unknown): CopyFault | undefined {
  if (err instanceof GraphicsStateError) return 'graphics_state';
  if (err instanceof ImageDecodeBudgetError) return 'image_budget';
  if (err instanceof PdfjsContentError) return err.stopsDrawing ? 'stops_drawing' : 'draws_differently';
  return undefined;
}

/**
 * A check stopped because the process could not get memory for it. That
 * says nothing about the copy: the same check may finish on a host with
 * room. Never a `CopyCheckError`, which is recorded as the copy's verdict
 * and not checked again (canonical-source.ts); it crosses from the worker
 * as a failed job, which is noted as a check that gave no verdict and
 * tried again after a wait. The message is fixed: what failed is not said.
 */
export class CopyCheckResourceError extends Error {
  constructor() {
    super('A copy check ran out of memory before it could give a verdict');
    this.name = 'CopyCheckResourceError';
  }
}

/** What V8 and a WebAssembly decoder say when an allocation was refused for want of memory. */
const OUT_OF_MEMORY = /Array buffer allocation failed|out of memory|could not allocate memory/i;

/**
 * Whether `err`, or what it was thrown for, is the host refusing memory.
 * Only that, each kind decided on its own:
 *
 *   - `RangeError: Array buffer allocation failed`, and a WebAssembly
 *     `RuntimeError` or `RangeError` that says out of memory: the
 *     allocator had none to give at that moment. The host's doing.
 *   - `RangeError: Invalid typed array length` / `Invalid array length` /
 *     `Invalid string length`: the length asked for is one no array or
 *     string can have (negative, fractional, past the engine's maximum),
 *     whatever memory is free. It comes from the file, the same on every
 *     run: the copy's fault, as before.
 *   - `RangeError: Maximum call stack size exceeded`: the nesting comes
 *     from the file and the stack is the same size in every worker, so it
 *     too fails the same way each time: the copy's fault. Calling it the
 *     host's would only move a crafted file from one refusal to a check
 *     repeated for ever.
 *
 * (A heap the V8 limit ends kills the process: the parent sees
 * `out_of_memory`, never an error here.) By class and message both, so
 * that an error whose text merely quotes the file cannot pass for one.
 */
function ranOutOfMemory(err: unknown): boolean {
  for (let cause = err, depth = 0; cause instanceof Error && depth < 4; cause = cause.cause, depth++) {
    if ((cause instanceof RangeError || cause.name === 'RuntimeError') && OUT_OF_MEMORY.test(cause.message)) return true;
  }
  return false;
}

/**
 * Run one check. A limit or a source-policy finding passes through; a
 * check the host had no memory for is `CopyCheckResourceError`; anything
 * else it throws on the untrusted file (its own error, or pdf-lib's) is the
 * copy's fault: the one the error names, else the step's.
 */
async function step(fault: CopyFault, check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (err) {
    if (
      err instanceof PdfDecodeLimitError || err instanceof PdfComplexityError ||
      err instanceof SourcePolicyError || err instanceof CopyCheckError ||
      err instanceof CopyCheckResourceError
    ) {
      throw err;
    }
    if (ranOutOfMemory(err)) throw new CopyCheckResourceError();
    throw new CopyCheckError(faultOf(err) ?? fault, err);
  }
}

/**
 * The dictionary rules (step 1 of the module comment). They decode little
 * (the small streams that step lists, never a mesh's vertices or an
 * image), so they run on every canonical copy at every seal, whatever
 * version wrote it: a rule added here reaches stored copies at once.
 * Throws `CopyCheckError`, a limit error, or `SourcePolicyError` for
 * optional content that would hide something.
 */
export async function assertCopyResourcesDrawAlike(doc: PDFDocument): Promise<void> {
  await step('draws_differently', () => withPdfDecodeBudget(async () => assertResourcesDrawAlike(doc)));
}

/**
 * The content, data and pdf.js rules (steps 2 to 5 of the module comment),
 * which decode the whole copy: run when it is written, and at seal time
 * only for a copy an earlier canonicalizer wrote. `bytes` is the copy as
 * stored (what pdf.js is given), `doc` the same bytes as pdf-lib loaded
 * them. `imageBudget` is the image data the copies of one seal may still
 * decode between them; without it only the per-document bound applies.
 * `stored` says the copy is one already stored, not one being written:
 * pages that run more operators than pdf.js can list are then the copy's
 * fault (`'stops_drawing'`: no viewer of the signing page will ever list
 * them, and no setting changes that), where for an upload they are a
 * complexity error like any other. Throws `CopyCheckError` or a limit
 * error.
 */
export async function assertCopyContentDrawsAlike(
  bytes: Uint8Array,
  doc: PDFDocument,
  options: { imageBudget?: ImageDecodeBudget; stored?: boolean } = {},
): Promise<void> {
  // One reading of the content for all three: each stream is decoded, and
  // counted against the budget, once.
  const content = new CopyContent(doc);
  await withPdfDecodeBudget(async () => {
    await step('graphics_state', async () => assertGraphicsStateBalanced(doc, content));
    await step('stops_drawing', async () => {
      try {
        assertContentRunBounded(doc, content);
      } catch (err) {
        if (options.stored && err instanceof ContentRunError) throw new CopyCheckError('stops_drawing', err);
        throw err;
      }
    });
    await step('draws_differently', async () => assertColourOperandsAgree(doc, content));
    await step('draws_differently', async () => assertShadingBackgroundsAgree(doc, content));
    await step('draws_differently', async () => assertShadingCoordsInReach(doc, content));
  });
  await step('draws_differently', () => assertInlineImagesReadAlike(doc, content));
  await step('draws_differently', () => assertStreamsReadAlike(doc));
  await step('draws_differently', () => withPdfDecodeBudget(async () => assertMeshFunctionsDrawAlike(doc)));
  await step('draws_differently', () => assertImagesDecodeAlike(doc, options.imageBudget));
  await step('stops_drawing', () => assertPdfjsDrawsAllContent(bytes, doc));
}

/**
 * Every check above, on one stored copy: the `'checkCopy'` job. A copy an
 * earlier canonicalizer wrote is run through it once, apart from any seal
 * and under a time limit of its own, when an envelope that holds it is sent
 * and before one is sealed (canonical-source.ts, `ensureCanonicalChecked`):
 * a copy that passes is recorded as checked and never checked again, and a
 * copy that fails is found before anyone signs, not after the last signer
 * has (its verdict is recorded too, and answers every later request). A fault is an answer; a decode or complexity limit, or a file
 * pdf-lib cannot load, is thrown. Pages that run more operators than
 * pdf.js can list are a fault (`'stops_drawing'`): that bound is no
 * setting, and the copy fails the same way on every run.
 */
export async function checkStoredCopy(bytes: Uint8Array): Promise<CopyCheckResult> {
  const doc = await loadPdfWithDecodeLimits(bytes, { pageTreeMode: 'sealed', maxParseObjects: sealedMaxParseObjects() });
  try {
    await assertCopyResourcesDrawAlike(doc);
    await assertCopyContentDrawsAlike(bytes, doc, { stored: true });
  } catch (err) {
    if (err instanceof CopyCheckError) return { ok: false, fault: err.fault };
    // Optional content that would hide something, in a copy stored before that was refused.
    if (err instanceof SourcePolicyError) return { ok: false, fault: 'draws_differently' };
    throw err;
  }
  return { ok: true };
}
