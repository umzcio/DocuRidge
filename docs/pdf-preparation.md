# Preparing an uploaded PDF

Upload a PDF, then choose **Edit PDF** beside the filename or in document preparation.

When you add a PDF, the server prepares the copy recipients will see and sign: every page drawn by PDFium at 200 DPI, as it appears in Chrome or Edge (form fields as their appearance, hidden annotations and layers left hidden), and stored as a picture of the page, so every viewer of the signed file shows the same pixels. The builder shows you that copy, not the file on your computer; nothing is saved yet. A PDF the server would refuse is refused right away, with the same message saving would give: for example one that uses a font it does not include (save or export it again with fonts embedded, or print it to a new PDF; Arial, Times New Roman, Courier New and the standard PDF fonts need not be included), or an XFA form. Page previews and page counts use the prepared copy. The copy has no text, so what needs text reads your file: anchor tags, the text hints of AI suggestions, and Edit PDF, whose edits apply to your file and are prepared again when you apply them. Recipients and you can download the uploaded file beside the copy, labelled as not the signed record. That file is your upload whole: anything it holds beyond its visible pages (hidden layers or comments, attachments, earlier versions saved inside it, metadata) goes to whoever downloads it, so remove what you do not mean to share before uploading. Edit PDF keeps only what the pages you keep draw. On Save draft or Send, the server checks that the copy it stores is byte for byte the one you reviewed; if it is not (for example, DocuRidge was updated in between), it refuses with "This document changed since you reviewed it. Add it again."

- Select a page and rotate left/right, rotate all pages, move earlier/later, or delete it. At least one page must remain.
- Choose **Add text**, enter text, and click its position. Choose **Highlight** and drag across an area. Text is fitted inside its box; the preview renders the same PDF content that is saved.
- **Undo** restores up to 40 editing steps. **Cancel** leaves the uploaded file untouched. **Apply changes** updates the working PDF; Save draft or Send persists it through the normal upload flow.
- Existing signing fields follow rotation and page order. Deleting a page removes its fields, with a notice. Deletion is refused if it would break formulas or recipient/field conditions.

The original upload file on your computer is untouched. Edits are available while preparing a new envelope, before sending. The uploader accepts readable PDFs up to 25 MB and 2,000 pages. Editing existing paragraphs/images or converting Word documents is outside this version.

Native form appearances are part of the picture of each page. The prepared copy is about 0.25 MB a page of text and more for pictures and scans (up to about 14 MB for a page-sized photograph); a copy may hold up to 2 MB a page on average (at least 48 MB in all), and one larger is refused as too complex. Editing applies to your file with pdf-lib: PDFs it cannot open (protected or damaged), and PDFs with existing annotations it cannot keep (other than links and hidden ones, which draw nothing), XFA, optional-content widgets or NoRotate widgets must first be exported as flattened PDFs; editing surfaces an error instead of silently discarding those features. Added text uses Helvetica's Latin character repertoire; unsupported characters produce an error. Highlights and new text are flattened into page content, not editable native PDF comments.

## AI field review

In document preparation, choose **AI: Suggest fields** for a document, then **Analyze document**. Detection uses current page images and positioned text, so a configured vision-capable provider can also analyze scanned pages. Opening the dialog does not transmit document content.

Suggestions appear on the page and in a review list. Click a suggestion to change its type, label, recipient, required state, position or size. Deselect unwanted fields; **Add selected fields** creates ordinary builder fields. Required defaults off. You can then adjust those fields using the existing editor. Duplicate suggestions are filtered against placed fields. AI labels are made unique across the envelope to preserve formula references.

You may stop analysis or close the dialog. Completed pages remain available while the dialog is open; retry analyzes unfinished pages. Closing discards unaccepted suggestions. The configured request limit can pause longer documents; wait and retry to continue.

See [AI provider configuration](ai-field-suggestions.md). This optional feature stays disabled until the operator supplies a compatible endpoint and model. Real-model quality varies and should be evaluated using representative documents.

## Verification

```sh
npm test
npm run typecheck
npm run build
npm exec playwright -- test -c playwright.pdf.config.ts
```

The dedicated browser harness runs the actual builder and PDF dialogs on localhost using synthetic PDFs. It replaces only the server boundary, the prepared-copy preview (which returns the uploaded bytes, or a test's own) and the submit (a capture function), and the AI API with deterministic responses; it does not use a database, send mail, or contact an AI provider. It checks edited PDF bytes at submission, annotation pixel fidelity, field acceptance/remapping, deduplication, cancellation and failed-page retry on desktop and mobile. Separate unit and raster tests cover PDF sealing geometry/form appearances and API access/provider validation. Deployment-specific signing and real-provider quality are separate integration checks.
