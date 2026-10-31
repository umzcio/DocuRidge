import { PDFDocument } from 'pdf-lib';

export async function createAndSendEnvelopeAction(_previous: unknown, formData: FormData) {
  const file = formData.get('document') as File;
  Object.assign(window, {
    __submittedPdf: Array.from(new Uint8Array(await file.arrayBuffer())),
    __submittedFields: JSON.parse(String(formData.get('fields'))),
    __submittedDocuments: JSON.parse(String(formData.get('documents'))),
  });
  // A test can set the server's answer (for example a refusal).
  return (window as unknown as { __submitResult?: unknown }).__submitResult ?? { ok: true };
}

/**
 * Stands in for the server's canonical copy: the uploaded bytes themselves,
 * or, when a test sets `window.__canonicalPdf`, those bytes instead (so a
 * test can tell which copy the builder renders and scans). Every upload is
 * recorded in `window.__previewedPdfs`.
 */
export async function previewDocumentAction(formData: FormData) {
  const file = formData.get('document') as File;
  const uploaded = new Uint8Array(await file.arrayBuffer());
  const w = window as unknown as { __previewedPdfs?: number[][]; __canonicalPdf?: number[] };
  (w.__previewedPdfs ??= []).push(Array.from(uploaded));
  if (!new TextDecoder('latin1').decode(uploaded.subarray(0, 1024)).includes('%PDF')) {
    return { ok: false as const, error: 'File does not look like a PDF.' };
  }
  const canonical = w.__canonicalPdf ? new Uint8Array(w.__canonicalPdf) : uploaded;
  const pageCount = (await PDFDocument.load(canonical)).getPageCount();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', canonical));
  const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  return { ok: true as const, canonical, sha256, pageCount };
}
