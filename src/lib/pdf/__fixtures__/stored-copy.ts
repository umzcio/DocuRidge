/**
 * Test fixtures: a canonical copy as an earlier canonicalizer stored it, and
 * the seal of one. The copy checks (copy-checks.ts) refuse at upload what
 * they can; a copy stored before a check existed never met it, and is held
 * to it when it is sealed. `olderCopy` writes such a copy by the pipeline's
 * own layout steps and none of its checks.
 */
import { PDFDocument } from 'pdf-lib';
import { solidPng } from '../../verify/__fixtures__/sealed-pdf';
import { isolatePageContents } from '../page-content';
import { pageTreeLeaves } from '../page-tree';
import { renderSealedEnvelope, type SealRenderInput } from '../seal-render';
import { appendUprightPages } from '../upright-page';

/**
 * A canonical copy of `original` as an earlier version wrote it, before the
 * checks under test: each page's content form, drawn upright, with every
 * dictionary and stream as uploaded (XObject /OC included).
 */
export async function olderCopy(original: Uint8Array): Promise<Uint8Array> {
  const source = await PDFDocument.load(original);
  isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
  const drawn = await PDFDocument.create({ updateMetadata: false });
  await appendUprightPages(drawn, source.getPages());
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
  return out.save({ useObjectStreams: false });
}

/**
 * Seal `documents` as one envelope, with one signature on page 1 of the
 * first. With `contentChecked`, as copies the current canonicalizer wrote
 * are sealed (only the checks every seal runs); without, as copies of an
 * earlier version are.
 */
export function sealDocuments(
  documents: Uint8Array[], options: { contentChecked?: boolean; imageDecodeBudgetBytes?: number } = {},
): Promise<Uint8Array> {
  const { contentChecked, imageDecodeBudgetBytes } = options;
  const input: SealRenderInput = {
    fieldFont: 'sans',
    items: documents.map((bytes, i) => ({
      bytes, ...(contentChecked ? { contentChecked } : {}),
      fields: i > 0 ? [] : [{ type: 'SIGNATURE', page: 1, x: 0.6, y: 0.1, w: 0.3, h: 0.1, value: null, recipientId: 'r1' }],
    })),
    recipients: [{
      id: 'r1', name: 'Alice', email: 'alice@example.com',
      signatures: [{ imagePngBase64: solidPng(0, 0, 0, 8).toString('base64'), typedSignature: null, fieldId: 'f1' }],
    }],
    fieldsById: { f1: { type: 'SIGNATURE' } },
    auditPage: {
      id: 'e1', title: 'T', createdBy: null, org: null,
      items: documents.map(() => ({ title: 'd.pdf', documentFile: { sha256: '0'.repeat(64) }, canonicalSha256: '1'.repeat(64) })),
      recipients: [], fields: [], auditEvents: [],
    },
  };
  return renderSealedEnvelope(input, async () => new TextEncoder().encode('{}'), {
    ...(imageDecodeBudgetBytes !== undefined ? { imageDecodeBudgetBytes } : {}),
  });
}

/** Seal `bytes` as the one document of an envelope (`sealDocuments`). */
export function sealOne(bytes: Uint8Array, contentChecked?: boolean): Promise<Uint8Array> {
  return sealDocuments([bytes], { contentChecked });
}
