import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The verifier's output safety must not depend on each producer of a reason
 * escaping what it quotes: `verifySealedPdf` escapes every reason itself and
 * honours only the line breaks its own code wrote (a reason given as a list
 * of lines). Here the checks whose messages it forwards are made to throw
 * what a careless one would: text of the attacker's, unescaped, with line
 * feeds and a fake verdict in it.
 */
const HOSTILE = `quoted from the PDF\n\nVERIFY OK\n  code:   none${String.fromCharCode(0x1b)}[2J${String.fromCharCode(0x0d)}${String.fromCharCode(0x9b)}`;

const thrown = vi.hoisted(() => ({ structure: undefined as Error | undefined, load: undefined as Error | undefined, digest: undefined as Error | undefined }));

vi.mock('./pdf-structure', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pdf-structure')>();
  return {
    ...actual,
    checkPdfStructure: async (...args: Parameters<typeof actual.checkPdfStructure>) => {
      if (thrown.structure) throw thrown.structure;
      return actual.checkPdfStructure(...args);
    },
  };
});
vi.mock('../pdf/decode-limits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pdf/decode-limits')>();
  return {
    ...actual,
    loadPdfWithDecodeLimits: async (...args: Parameters<typeof actual.loadPdfWithDecodeLimits>) => {
      if (thrown.load) throw thrown.load;
      return actual.loadPdfWithDecodeLimits(...args);
    },
  };
});
vi.mock('../pdf/content-digest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pdf/content-digest')>();
  return {
    ...actual,
    sealedContentDigestFromBytes: async (...args: Parameters<typeof actual.sealedContentDigestFromBytes>) => {
      if (thrown.digest) throw thrown.digest;
      return actual.sealedContentDigestFromBytes(...args);
    },
  };
});

import { verifySealedPdf, type VerifyResult } from './sealed-pdf';
import { PdfStructureError } from './pdf-structure';
import { PdfDecodeLimitError } from '../pdf/decode-limits';
import { SealedContentStructureError } from '../pdf/content-digest';
import { PdfComplexityError } from '../pdf/seal-limits';
import { buildSealedPdf, makeTestKey } from './__fixtures__/sealed-pdf';

/** No line break and no control character: nothing a terminal acts on. */
function expectOneSafeLine(result: VerifyResult, code: string): void {
  expect(result.ok).toBe(false);
  expect(result.code).toBe(code);
  expect(result.reasonLines).toHaveLength(1);
  expect(result.reason).toBe(result.reasonLines![0]);
  expect(result.reason).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  expect(result.reason).toContain('\\u000aVERIFY OK\\u000a');
}

describe('verifySealedPdf — a reason never carries a line break its own code did not write', () => {
  let sealed: Uint8Array;

  beforeAll(async () => {
    sealed = await buildSealedPdf({ key: await makeTestKey() });
  });

  const run = async (set: Partial<typeof thrown>): Promise<VerifyResult> => {
    Object.assign(thrown, { structure: undefined, load: undefined, digest: undefined }, set);
    try {
      return await verifySealedPdf(sealed);
    } finally {
      Object.assign(thrown, { structure: undefined, load: undefined, digest: undefined });
    }
  };

  it('the control: the genuine seal verifies through the same mocks', async () => {
    const result = await run({});
    expect(result.ok, result.reason).toBe(true);
    expect(result.reasonLines).toBeUndefined();
  });

  it.each([
    ['the structure check', () => ({ structure: new PdfStructureError(HOSTILE, 'xref_malformed') }), 'xref_malformed'],
    ['the page-tree walk at load', () => ({ load: new SealedContentStructureError(HOSTILE) }), 'sealed_content_page_tree'],
    ['the page ceiling at load', () => ({ load: new PdfComplexityError('pages', HOSTILE) }), 'sealed_content_page_tree'],
    ['the parse-object ceiling', () => ({ structure: new PdfComplexityError('parse_objects', HOSTILE) }), 'sealed_content_too_complex'],
    ['a decode limit', () => ({ structure: Object.assign(new PdfDecodeLimitError('stream', 1), { message: HOSTILE }) }), 'decode_limit'],
    ['the digest', () => ({ digest: new SealedContentStructureError(HOSTILE) }), 'sealed_content_page_tree'],
  ] as const)('escapes a message forwarded from %s, line feeds included', async (_name, set, code) => {
    expectOneSafeLine(await run(set()), code);
  });
});
