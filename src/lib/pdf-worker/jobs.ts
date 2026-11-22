/**
 * The job handlers, by kind. Runs in the worker child (and inline under
 * unit tests); must not import the database, keys or env loader.
 */

import { readFileSync } from 'node:fs';
import { COPY_CHECKS_REVISION, COPY_CHECKS_VERSION } from '../pdf/canonical-result';
import { CANONICALIZER_VERSION, canonicalizeUploadedPdf } from '../pdf/canonicalize';
import { checkStoredCopy } from '../pdf/copy-checks';
import { PdfDecodeLimitError } from '../pdf/decode-limits';
import { SealedContentStructureError } from '../pdf/page-tree';
import { PdfComplexityError } from '../pdf/seal-limits';
import { runSealJob } from '../pdf/seal-render';
import { inspectImagesForEmbedding } from '../signing/png-decode-check';
import { PING_REPLY, serializeError, type DiagnosticInput, type DiagnosticOutput, type PdfJobContext, type PdfJobHandler, type PdfJobKind } from './protocol';

type HandlerTable = { [K in PdfJobKind]?: PdfJobHandler<K> };

/**
 * Production handlers of the main bundle. Tasks that add a kind register it
 * here; the jobs that draw with PDFium (`canonicalize`, since version 7) are
 * the flatten bundle's (flatten-jobs.ts).
 */
const HANDLERS: HandlerTable = {
  // The version 6 canonicalizer, for a row that reaches its seal with no
  // copy (canonical-source.ts): with the version and the checks revision it
  // was built with, which the parent checks (parseLegacyCanonicalizeResult).
  canonicalizeV6: async (input) => ({
    ...(await canonicalizeUploadedPdf(input.bytes, { ignoreEncryption: input.ignoreEncryption === true })),
    version: CANONICALIZER_VERSION,
    checksRevision: COPY_CHECKS_REVISION,
  }),
  // The checks are the version 6 canonicalizer's own, run on stored copies
  // older than version 7, so they carry COPY_CHECKS_VERSION and
  // COPY_CHECKS_REVISION: the parent records a copy as checked only by the
  // version and revision it expects. A
  // limit the copy is over, or a structure the checks cannot read, is this
  // version's verdict as well, and the parent records it as one
  // (canonical-source.ts): it is answered, with the version, not thrown,
  // since a thrown error crosses with none and the parent could not tell
  // whose rules it came from.
  checkCopy: async (input) => {
    try {
      return { ...(await checkStoredCopy(input.bytes)), version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION };
    } catch (err) {
      if (err instanceof PdfComplexityError || err instanceof PdfDecodeLimitError || err instanceof SealedContentStructureError) {
        return { ok: false, error: serializeError(err), version: COPY_CHECKS_VERSION, checksRevision: COPY_CHECKS_REVISION };
      }
      throw err;
    }
  },
  seal: (input, ctx) => runSealJob(input, ctx),
  // The whole rule for an image the seal may embed (png-decode-check.ts):
  // each is decompressed, read strictly and run through the seal's own
  // decoder and embedder, here and not in the app process. The caller bounds
  // the set first (count, bytes, declared pixels) and sets the time limit:
  // a decoder that does not return ends with this process.
  inspectImages: async (input) => ({
    results: await inspectImagesForEmbedding(input.images, Array.isArray(input.fit) ? input.fit : []),
  }),
  // Registered in production too: /readyz uses it as a smoke test.
  ping: async () => PING_REPLY,
};

function refuseInline(op: string, ctx: PdfJobContext): void {
  if (!ctx.isolated) throw new Error(`diagnostic op "${op}" only runs in a worker process`);
}

async function diagnostic(input: DiagnosticInput, ctx: PdfJobContext): Promise<DiagnosticOutput> {
  switch (input.op) {
    case 'echo':
      if (!(input.bytes instanceof Uint8Array)) throw new Error('diagnostic echo needs a Uint8Array');
      return { bytes: input.bytes };
    case 'spin':
      refuseInline(input.op, ctx);
      for (;;) {
        // burn CPU until the runner kills this process
      }
    case 'allocate': {
      refuseInline(input.op, ctx);
      const hold: number[][] = [];
      for (;;) hold.push(new Array<number>(1_000_000).fill(hold.length));
    }
    case 'exit':
      refuseInline(input.op, ctx);
      process.exit(input.code);
    case 'env': {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
      return { env };
    }
    case 'pid':
      return { pid: process.pid };
    case 'ask':
      return { answer: await ctx.askParent(input.question) };
    case 'send':
      refuseInline(input.op, ctx);
      process.send?.(input.message);
      return new Promise<never>(() => {}); // the runner kills this process
    case 'readFile':
      try {
        return { bytes: new Uint8Array(readFileSync(input.path)) };
      } catch (err) {
        return { readError: String((err as { code?: unknown }).code ?? 'unknown') };
      }
    default:
      throw new Error(`unknown diagnostic op ${JSON.stringify((input as { op?: unknown }).op)}`);
  }
}

/**
 * The handler for `kind`, or a clear error when none is registered.
 * 'diagnostic' exists only when `PDF_WORKER_DIAGNOSTICS === '1'` and never
 * when `NODE_ENV === 'production'` (both read now).
 */
export function getPdfJobHandler<K extends PdfJobKind>(kind: K): PdfJobHandler<K> {
  if (
    kind === 'diagnostic' &&
    process.env.PDF_WORKER_DIAGNOSTICS === '1' &&
    process.env.NODE_ENV !== 'production'
  ) {
    return diagnostic as unknown as PdfJobHandler<K>;
  }
  const handler = Object.prototype.hasOwnProperty.call(HANDLERS, kind) ? HANDLERS[kind] : undefined;
  if (!handler) throw new Error(`No PDF job handler is registered for "${String(kind)}"`);
  return handler as PdfJobHandler<K>;
}
