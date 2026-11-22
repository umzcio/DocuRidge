/**
 * The uploaded original, offered beside the canonical copy since canonical
 * copies are flattened (version 7: pictures of the pages, with no text to
 * select, search or read aloud). The original is the file the sender
 * uploaded, decrypted if it was encrypted; it is never what signers sign or
 * what is sealed, and every place that offers it says so.
 *
 * Shared by the routes that serve it and the pages that link to it, so the
 * wording is the same everywhere. No server-only imports.
 */

/** The link text. */
export const ORIGINAL_DOWNLOAD_LABEL = 'Download the uploaded file (text version)';

/** Shown beside the link. */
export const ORIGINAL_DOWNLOAD_NOTE =
  'This is the file as it was uploaded, for selecting or searching its text. It is not the signed record: what you see here, and what is signed and sealed, is DocuRidge’s copy of each page.';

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
