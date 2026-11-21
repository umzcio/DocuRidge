import { EMAIL_ADDRESS_MAX, isEmailAddress } from '../email-address';
import { isSingleLineText } from '../storable-text';

/**
 * The recipient list of a bulk send: a header row holding `name` and `email`
 * columns, then one recipient per line. Strict, no library: cells split on
 * commas with no quoting, whitespace trimmed, blank lines skipped, header
 * names compared in lower case.
 *
 * The file is whatever a signed-in user uploads, and it is read on the one
 * event loop every tenant shares, so each of its dimensions is bounded before
 * the work that depends on it: the size before anything, and the row count
 * before a row is read. The number of columns is not limited, because no
 * work depends on it: only the `name` and `email` cells are kept, found in
 * one pass over each line that builds nothing per column. The parser this
 * replaced gave every row a property per header column before checking any
 * limit: 8,000 columns over 8,000 one-character rows (53 KB) took 5 s and
 * 3 GB of heap, and twice the columns ran the process out of memory.
 *
 * Kept free of prisma and Next imports so the bounds are unit-testable.
 */

/** Longest recipient name, as in the builder and the public form (`nameSchema`). */
export const BULK_NAME_MAX = 120;

/** Largest upload read: about 5 KB a row at 200 rows. The caller checks the file's byte size first. */
export const BULK_CSV_MAX_BYTES = 1024 * 1024;
/** Most recipients (data rows) in one job. */
export const BULK_CSV_MAX_ROWS = 200;

export const BULK_CSV_TOO_LARGE_MESSAGE = 'CSV file is too large: the limit is 1 MB.';

export interface BulkCsvRow {
  /** The row's place in the job: 2 for the first data row, blank lines not counted. */
  rowNumber: number;
  name: string;
  email: string;
}

export type BulkCsvResult = { ok: true; rows: BulkCsvRow[] } | { ok: false; error: string };

/**
 * Parse an uploaded recipient list, or say why it is refused. Time and
 * memory are linear in `body.length`, which is at most BULK_CSV_MAX_BYTES,
 * and at most BULK_CSV_MAX_ROWS rows are ever built. The cells come back
 * trimmed and otherwise unchecked: the caller validates each name and address.
 */
export function parseBulkCsv(body: string): BulkCsvResult {
  if (body.length > BULK_CSV_MAX_BYTES) return { ok: false, error: BULK_CSV_TOO_LARGE_MESSAGE };

  // One pass over the lines. Only the header and the first BULK_CSV_MAX_ROWS
  // data lines are kept; the rest are counted, for the message, and dropped.
  let header: string | null = null;
  const kept: string[] = [];
  let dataLines = 0;
  for (let start = 0; start <= body.length; ) {
    let end = body.indexOf('\n', start);
    if (end === -1) end = body.length;
    const line = body.slice(start, end).trim();
    start = end + 1;
    if (!line) continue;
    if (header === null) {
      header = line;
    } else {
      dataLines += 1;
      if (kept.length < BULK_CSV_MAX_ROWS) kept.push(line);
    }
  }
  if (header === null || dataLines === 0) {
    return { ok: false, error: 'CSV must have a header row plus at least one data row.' };
  }

  // Only `name` and `email` are read, so the header is searched for those
  // two, cell by cell, without building a list of its columns: a wide
  // spreadsheet export is accepted, and its width costs one pass over the
  // header line. When a header name repeats, the last column of it is read.
  let nameAt = -1;
  let emailAt = -1;
  eachCell(header, (cell, at) => {
    const h = cell.trim().toLowerCase();
    if (h === 'name') nameAt = at;
    else if (h === 'email') emailAt = at;
  });
  if (nameAt === -1 || emailAt === -1) {
    return { ok: false, error: 'CSV must include columns named "name" and "email".' };
  }
  if (dataLines > BULK_CSV_MAX_ROWS) {
    return { ok: false, error: `Bulk send is capped at ${BULK_CSV_MAX_ROWS} rows; got ${dataLines}.` };
  }

  const rows = kept.map((line, i) => {
    let name = '';
    let email = '';
    eachCell(line, (cell, at) => {
      if (at === nameAt) name = cell.trim();
      else if (at === emailAt) email = cell.trim();
    });
    // A tab inside a name becomes a space, as it does in a value a signer
    // types (toDrawableText): spreadsheets leave them in pasted cells.
    return { rowNumber: i + 2, name: name.replace(/\t/g, ' '), email };
  });
  return { ok: true, rows };
}

/** Call `visit` with each comma-separated cell of `line` and its index, in one pass and without an array of cells. */
function eachCell(line: string, visit: (cell: string, at: number) => void): void {
  let at = 0;
  for (let start = 0; start <= line.length; at += 1) {
    let end = line.indexOf(',', start);
    if (end === -1) end = line.length;
    visit(line.slice(start, end), at);
    start = end + 1;
  }
}

/**
 * Why a parsed row cannot be sent, or null when it can. The row's name and
 * address become a Recipient, an audit event and an email, and the name is
 * drawn on the sealed pages, so they are held to what the builder and the
 * public form accept: a name of at most BULK_NAME_MAX characters on one
 * line with no control characters, and one address of at most
 * EMAIL_ADDRESS_MAX. Lengths are checked before anything else reads a value,
 * and a value refused for its length or its characters is not echoed back.
 */
export function bulkRowError(row: BulkCsvRow): string | null {
  const at = `Row ${row.rowNumber}`;
  if (!row.name) return `${at}: missing name.`;
  if (!row.email) return `${at}: missing email.`;
  if (row.name.length > BULK_NAME_MAX) return `${at}: name is longer than ${BULK_NAME_MAX} characters.`;
  if (!isSingleLineText(row.name)) return `${at}: name contains unsupported characters.`;
  if (row.email.length > EMAIL_ADDRESS_MAX) return `${at}: email is longer than ${EMAIL_ADDRESS_MAX} characters.`;
  if (!isSingleLineText(row.email)) return `${at}: email contains unsupported characters.`;
  if (!isEmailAddress(row.email)) return `${at}: "${row.email}" is not a valid email.`;
  return null;
}
