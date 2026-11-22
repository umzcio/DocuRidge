import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFObjectCopier, PDFPage, StandardFonts, rgb } from 'pdf-lib';
import { filteredOptionalContent, pruneResources } from './edit-prune';
import { uiToPdf } from './coords';
import { appendUprightPages } from './upright-page';
import { flattenPdfFormAppearances } from './form-appearance';

import { validatePages, validateBox, type PdfPageEdit, type PdfAnnotation } from './page-edits';

export { remapFieldsForPages } from './page-edits';
export type { PdfPageEdit, PdfAnnotation } from './page-edits';

/** The text for an upload pdf-lib cannot open for editing (encrypted, or damaged). */
export const UNEDITABLE_PDF_MESSAGE =
  'This PDF cannot be edited here: it is protected or damaged. Save an unprotected copy, or print it to a new PDF, and upload that instead.';

/**
 * An annotation that draws nothing in PDFium, which draws the canonical copy
 * (flatten/flatten.ts), and so loses nothing when a page is embedded: a link
 * without an appearance of its own (PDFium makes none for links), or any
 * annotation flagged Hidden.
 */
function drawsNothing(annot: PDFDict): boolean {
  const hidden = (annot.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0) & 2;
  if (hidden) return true;
  return annot.lookupMaybe(PDFName.of('Subtype'), PDFName)?.asString() === '/Link' && !annot.has(PDFName.of('AP'));
}

/**
 * Apply page edits (keep, order, turn) and the sender's own text and
 * highlights. Since canonical copies are flattened (version 7), the builder
 * applies them to the uploaded file, whose text anchor tags and suggestions
 * read, and the server flattens the result as a new upload.
 */
export async function applyPdfEdits(bytes: Uint8Array, pages: PdfPageEdit[], annotations: PdfAnnotation[] = []): Promise<Uint8Array> {
  validatePages(pages);
  let source: PDFDocument;
  try {
    source = await PDFDocument.load(bytes);
  } catch {
    throw new Error(UNEDITABLE_PDF_MESSAGE);
  }
  validatePages(pages, source.getPageCount());
  const form = source.getForm();
  if (form.hasXFA()) throw new Error('This PDF uses XFA forms. Export a flattened PDF before editing.');
  const formWidgets = new Set(form.getFields().flatMap((field) => field.acroField.getWidgets().map((widget) => widget.dict)));
  // Embedding pages discards annotation dictionaries. Reject unsupported
  // annotations explicitly instead of losing comments, links or ink silently.
  for (const edit of pages) {
    const annots = source.getPage(edit.sourcePage - 1).node.Annots();
    for (let i = 0; i < (annots?.size() ?? 0); i++) {
      const annot = annots!.lookup(i, PDFDict);
      if (drawsNothing(annot)) continue;
      if (annot.lookupMaybe(PDFName.of('Subtype'), PDFName)?.asString() !== '/Widget' || !formWidgets.has(annot)) {
        throw new Error('This PDF contains existing annotations that cannot be preserved. Export a flattened PDF before editing.');
      }
    }
  }
  // Uploads refuse a page scaled by a /UserUnit (PDFium, which draws the
  // canonical copy, ignores it; other viewers apply it), and so does the editor.
  for (const edit of pages) {
    const unit = source.getPage(edit.sourcePage - 1).node.lookup(PDFName.of('UserUnit'));
    if (unit !== undefined && !(unit instanceof PDFNumber && unit.asNumber() === 1)) {
      throw new Error('This PDF has a page scaled by a user unit, which DocuRidge cannot show as PDF viewers do. Print it to a new PDF and upload that instead.');
    }
  }
  await flattenPdfFormAppearances(source);

  // Only what the kept pages draw leaves the file (edit-prune.ts): each kept
  // page gets resources of its own holding only what its content names, its
  // remaining annotations (ones that draw nothing) are dropped, and the
  // pages, with the optional-content properties their layers need, are
  // copied through one copier into a new document. The pages are then drawn
  // upright there, and copied once more, with those properties, into the
  // document that is written, which so holds nothing they do not reach: no
  // deleted page, attachment, metadata stream or earlier revision.
  const kept = pages.map((edit) => source.getPage(edit.sourcePage - 1));
  pruneResources(kept);
  for (const page of kept) page.node.delete(PDFName.of('Annots'));
  const optionalContent = filteredOptionalContent(source.context, source.catalog, kept);

  const staging = await PDFDocument.create({ updateMetadata: false });
  const toStaging = PDFObjectCopier.for(source.context, staging.context);
  const staged = kept.map((page) => {
    const node = toStaging.copy(page.node);
    return PDFPage.of(node, staging.context.register(node), staging);
  });
  if (optionalContent) staging.catalog.set(PDFName.of('OCProperties'), toStaging.copy(optionalContent));
  await appendUprightPages(staging, staged, pages.map((edit) => edit.rotation));

  const out = await PDFDocument.create();
  const toOut = PDFObjectCopier.for(staging.context, out.context);
  for (const page of staging.getPages()) {
    const node = toOut.copy(page.node);
    out.addPage(PDFPage.of(node, out.context.register(node), out));
  }
  const stagedProperties = staging.catalog.get(PDFName.of('OCProperties'));
  if (stagedProperties) out.catalog.set(PDFName.of('OCProperties'), toOut.copy(stagedProperties));
  const font = annotations.some((a) => a.kind === 'text') ? await out.embedFont(StandardFonts.Helvetica) : undefined;
  for (const annotation of annotations) {
    validateBox(annotation, pages.length);
    const page = out.getPage(annotation.page - 1);
    const box = uiToPdf(annotation, page.getWidth(), page.getHeight());
    if (annotation.kind === 'highlight') {
      page.drawRectangle({ ...box, color: rgb(1, .85, 0), opacity: .3 });
    } else if (annotation.kind === 'text') {
      if (!annotation.text?.trim() || annotation.text.length > 5000) throw new Error('Enter annotation text (up to 5,000 characters).');
      const lines = annotation.text.replace(/\r\n?/g, '\n').split('\n');
      let widths: number[];
      try { widths = lines.map((line) => font!.widthOfTextAtSize(line, 1)); }
      catch { throw new Error('Annotation text contains unsupported characters. Use Latin text supported by the PDF font.'); }
      const size = Math.min(14, box.height / (lines.length * 1.2), box.width / Math.max(1, ...widths));
      lines.forEach((line, i) => page.drawText(line, {
        x: box.x, y: box.y + box.height - size * (1 + i * 1.2), size, font: font!, color: rgb(0, 0, 0),
      }));
    } else {
      throw new Error('Unsupported PDF annotation type.');
    }
  }
  return out.save();
}
