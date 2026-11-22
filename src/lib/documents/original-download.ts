/**
 * The uploaded original, offered beside the canonical copy since canonical
 * copies are flattened (version 7: pictures of the pages, with no text to
 * select, search or read aloud). The original is the file the sender
 * uploaded, decrypted if it was encrypted, as it is: it is never what signers
 * sign or what is sealed, it may hold what its pages do not show (hidden
 * layers and annotations, attachments, earlier revisions, metadata), and
 * every place that offers it says both.
 *
 * Shared by the routes that serve it and the pages that link to it, so the
 * wording is the same everywhere. No server-only imports.
 */

/** The link text. */
export const ORIGINAL_DOWNLOAD_LABEL = 'Download the uploaded file (text version)';

/**
 * Shown beside the link. The original is the file as uploaded, whole: it can
 * hold what its pages do not show, and the note says so.
 */
export const ORIGINAL_DOWNLOAD_NOTE =
  'This is the file as it was uploaded (unprotected, if it was password-protected), for selecting or searching its text. It is not the signed record: what is signed and sealed is DocuRidge’s copy of each page, shown here. The uploaded file can also hold what its pages do not show: hidden layers, hidden comments, attached files, earlier versions of the document saved inside it, and metadata.';

/**
 * The Content-Disposition for the uploaded original: always an attachment
 * (never shown in place of the copy), named after the document with
 * "uploaded-original" so a saved file cannot be taken for the signed one.
 * The name is reduced to plain characters, as the share download does.
 */
export function uploadedOriginalDisposition(title: string): string {
  const stem = title.replace(/\.pdf$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'document';
  return `attachment; filename="${stem}-uploaded-original-not-signed.pdf"`;
}
