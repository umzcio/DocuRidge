/**
 * The recipient list of a bulk send: a header row holding `name` and `email`
 * columns, then one recipient per line. Strict, no library: cells split on
 * commas with no quoting, whitespace trimmed, blank lines skipped, header
 * names compared in lower case.
 *
 * The file is whatever a signed-in user uploads, and it is read on the one
 * event loop every tenant shares, so each of its dimensions is bounded before
 * the work that depends on it: the size before anything, the header's columns
 * before a row is looked at, the row count before a row is split. A row is
 * then split only as far as its `name` and `email` cells. The parser this
 * replaced gave every row a property per header column before checking any
 * limit: 8,000 columns over 8,000 one-character rows (53 KB) took 5 s and
 * 3 GB of heap, and twice the columns ran the process out of memory.
 *
 * Kept free of prisma and Next imports so the bounds are unit-testable.
 */

/** Largest upload read. 200 rows of 50 cells fit several times over; the caller checks the file's byte size first. */
export const BULK_CSV_MAX_BYTES = 1024 * 1024;
/** Most header columns. Only `name` and `email` are used; the rest is what a spreadsheet export carries along. */
export const BULK_CSV_MAX_COLUMNS = 50;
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

  // One cell past the cap is enough to know the header is over it.
  const headers = header.split(',', BULK_CSV_MAX_COLUMNS + 1).map((h) => h.trim().toLowerCase());
  if (headers.length > BULK_CSV_MAX_COLUMNS) {
    return { ok: false, error: `CSV has too many columns: the limit is ${BULK_CSV_MAX_COLUMNS}.` };
  }
  // When a header name repeats, the last column of that name is the one read.
  const nameAt = headers.lastIndexOf('name');
  const emailAt = headers.lastIndexOf('email');
  if (nameAt === -1 || emailAt === -1) {
    return { ok: false, error: 'CSV must include columns named "name" and "email".' };
  }
  if (dataLines > BULK_CSV_MAX_ROWS) {
    return { ok: false, error: `Bulk send is capped at ${BULK_CSV_MAX_ROWS} rows; got ${dataLines}.` };
  }

  const cellsNeeded = Math.max(nameAt, emailAt) + 1;
  const rows = kept.map((line, i) => {
    const cells = line.split(',', cellsNeeded);
    return {
      rowNumber: i + 2,
      name: (cells[nameAt] ?? '').trim(),
      email: (cells[emailAt] ?? '').trim(),
    };
  });
  return { ok: true, rows };
}
