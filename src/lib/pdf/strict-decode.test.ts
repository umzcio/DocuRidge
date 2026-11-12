import { describe, expect, it } from 'vitest';
import { constants, deflateSync } from 'node:zlib';
import { PDFDocument, decodePDFRawStream, type PDFRawStream } from 'pdf-lib';
import { PdfDecodeLimitError, chargePdfDecode, withPdfDecodeBudgetUsage } from './decode-limits';
import {
  ascii85ReadsAlike, asciiHexReadsAlike, flateReadsAlike, inflateToEnd, lzwReadsAlike, runLengthReadsAlike,
} from './strict-decode';
import {
  LzwCodes, filled, flate, flateThenBadBlocks, flateWithBadEmptyEnd, flateWithEarlyMatch, lzwEncoded, lzwEndThenStored,
  lzwLiterals, lzwStartingInTable, lzwThenCodes, withWrongChecksum,
} from './__fixtures__/stream-data-pdf';

/** What pdf-lib (and so pdf.js) decodes from `data` under `dict`. */
async function lenient(data: Uint8Array, dict: Record<string, unknown>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  return decodePDFRawStream(doc.context.stream(data, dict as never) as PDFRawStream).decode() as Uint8Array;
}

const text = new TextEncoder().encode('0 g 100 100 200 200 re f ');
/** Data that deflates poorly, so its stream is long. */
const noise = (length: number) => {
  const out = new Uint8Array(length);
  let state = 1;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
};

describe('flateReadsAlike: zlib\'s reading against pdf.js\'s', () => {
  it('agrees on sound data, whole or as far as it is asked', async () => {
    expect(await flateReadsAlike(flate(text), text, true)).toEqual({ alike: true, bytes: text.length });
    expect((await flateReadsAlike(flate(text), text.subarray(0, 10), false)).alike).toBe(true);
    // Bytes after the zlib stream's end are read by neither.
    expect((await flateReadsAlike(Uint8Array.from([...flate(text), 1, 2, 3]), text, true)).alike).toBe(true);
  });

  it('tells output that differs, is longer or is shorter', async () => {
    const other = Uint8Array.from(text);
    other[5]! ^= 1;
    expect((await flateReadsAlike(flate(text), other, true)).alike).toBe(false);
    expect((await flateReadsAlike(flate(text), text.subarray(0, 10), true)).alike).toBe(false);
    expect((await flateReadsAlike(flate(text.subarray(0, 10)), text, true)).alike).toBe(false);
    expect((await flateReadsAlike(flate(text.subarray(0, 10)), text, false)).alike).toBe(false);
  });

  it('refuses data zlib stops at, which pdf.js reads on through', async () => {
    const data = flateWithEarlyMatch(text);
    const read = await lenient(data, { Filter: 'FlateDecode' });
    // pdf.js: three zero bytes for the match, then the text.
    expect([...read.subarray(0, 3)]).toEqual([0, 0, 0]);
    expect(Buffer.from(read.subarray(3)).equals(Buffer.from(text))).toBe(true);
    expect((await flateReadsAlike(data, read, true)).alike).toBe(false);
    expect((await flateReadsAlike(data, read.subarray(0, 2), false)).alike).toBe(false);
    // A header zlib refuses and pdf.js does not look at (a window past 32 KiB).
    const wideWindow = Uint8Array.from([0x88, 0x1c, ...flate(text).subarray(2)]);
    expect(Buffer.from(await lenient(wideWindow, { Filter: 'FlateDecode' })).equals(Buffer.from(text))).toBe(true);
    expect((await flateReadsAlike(wideWindow, text, true)).alike).toBe(false);
  });

  it('accepts an error that comes after all the output: a wrong checksum, a bad empty last block', async () => {
    expect((await flateReadsAlike(withWrongChecksum(flate(text)), text, true)).alike).toBe(true);
    expect((await flateReadsAlike(flate(text).subarray(0, -4), text, true)).alike).toBe(true);
    expect((await flateReadsAlike(flateWithBadEmptyEnd(text), text, true)).alike).toBe(true);
    expect((await flateReadsAlike(Uint8Array.from([...flateWithBadEmptyEnd(text), 9, 9, 9, 9]), text, true)).alike).toBe(true);
    expect((await flateReadsAlike(flateWithBadEmptyEnd(text), text.subarray(0, 5), false)).alike).toBe(true);
    // But not when pdf.js read more than zlib put out before it.
    expect((await flateReadsAlike(flateWithBadEmptyEnd(text.subarray(0, 10)), text, true)).alike).toBe(false);
  });

  it('accepts bad blocks past the bytes compared, and counts only what zlib put out before them', async () => {
    // 6,500 bytes, then block headers of a reserved type at the very end:
    // PDFium has the 6,500 (pdf.js itself throws on such data, and the
    // caller refuses it for that).
    const data = flateThenBadBlocks(filled(6500, 7));
    expect((await flateReadsAlike(data, filled(6400, 7), false)).alike).toBe(true);
    expect((await flateReadsAlike(data, filled(6500, 7), true)).alike).toBe(true);
    expect((await flateReadsAlike(data, filled(6600, 7), false)).alike).toBe(false);
    expect((await flateReadsAlike(data, filled(6600, 7), true)).alike).toBe(false);
  });

  it('reads long data in chunks, to the same verdicts', async () => {
    const raw = noise(9 * 1024 * 1024);
    const data = new Uint8Array(deflateSync(raw, { level: 1 }));
    expect(await flateReadsAlike(data, raw, true)).toEqual({ alike: true, bytes: raw.length });
    expect((await flateReadsAlike(data, raw.subarray(0, 5 * 1024 * 1024), false)).alike).toBe(true);
    expect((await flateReadsAlike(data, raw.subarray(0, raw.length - 1), true)).alike).toBe(false);
    expect((await flateReadsAlike(withWrongChecksum(data), raw, true)).alike).toBe(true);
    const changed = Uint8Array.from(raw);
    changed[raw.length - 2]! ^= 1;
    expect((await flateReadsAlike(data, changed, true)).alike).toBe(false);
    // Cut off: zlib yields what the data holds, and reports nothing.
    const cut = await flateReadsAlike(data.subarray(0, data.length >> 1), raw, false);
    expect(cut.alike).toBe(false);
    expect(cut.bytes).toBeGreaterThan(raw.length / 4);
  });
});

describe('flateReadsAlike: what a reading costs', () => {
  // Data flushed but not ended, then a block of a reserved type that starts
  // `back` bytes from the end: zlib puts out all of `raw`, then stops.
  const badTail = (raw: Uint8Array, back: number) => Uint8Array.from([
    ...deflateSync(raw, { level: 1, finishFlush: constants.Z_SYNC_FLUSH }), 0x06, ...filled(back - 1, 7),
  ]);

  it.each([1, 3, 8])('finds an error %i bytes from the end without inflating the data again for each byte before it', async (back) => {
    for (const raw of [noise(100_000), noise(6 * 1024 * 1024)]) {
      const data = badTail(raw, back);
      const image = await flateReadsAlike(data, raw.subarray(0, raw.length - 500), false);
      expect(image.alike).toBe(true);
      expect(image.bytes).toBeLessThanOrEqual(2 * raw.length);
      // A reading that must be whole pays for the first attempt and the one in steps.
      const whole = await flateReadsAlike(data, raw, true);
      expect(whole.alike).toBe(true);
      expect(whole.bytes).toBeLessThanOrEqual(2 * raw.length);
      expect((await flateReadsAlike(data, raw.subarray(0, raw.length - 1), true)).alike).toBe(false);
    }
  });

  it('refuses an error further from the end than a writer\'s bad last block', async () => {
    const raw = noise(100_000);
    expect((await flateReadsAlike(badTail(raw, 9), raw, true)).alike).toBe(false);
    expect((await flateReadsAlike(badTail(noise(6 * 1024 * 1024), 9), noise(6 * 1024 * 1024), true)).alike).toBe(false);
  });

  it('reads past a wrong checksum that bytes follow, at three readings at most', async () => {
    for (const raw of [noise(100_000), noise(6 * 1024 * 1024)]) {
      const data = Uint8Array.from([...withWrongChecksum(new Uint8Array(deflateSync(raw, { level: 1 }))), ...filled(20, 9)]);
      const reading = await flateReadsAlike(data, raw, true);
      expect(reading.alike).toBe(true);
      expect(reading.bytes).toBeLessThanOrEqual(3 * raw.length);
    }
  });
});

describe('the filters read once: data both viewers end and skip alike', () => {
  const bytes = (value: string) => new TextEncoder().encode(value);

  it('ASCIIHex: anything but an odd digit left with no end mark', () => {
    for (const data of ['', '00ff', '00 FF\n', '0g0!ff', '00f>', '00f>junk f', 'f>']) expect(asciiHexReadsAlike(bytes(data))).toBe(true);
    for (const data of ['00f', 'f', '00 f\n', '0x0x0']) expect(asciiHexReadsAlike(bytes(data))).toBe(false);
  });

  it('ASCII85: digits, white space and `z` between groups, to the `~` or the end', () => {
    for (const data of ['', '87cUR~>', '87cUR', '87c', '87cURz!!!!!z~>', '87 cU\r\n\tR~>', '87cUR~}{ after the end']) {
      expect(ascii85ReadsAlike(bytes(data))).toBe(true);
    }
    for (const data of ['87cU}R~>', '87z', '87cUR\f87cUR', '87cUR\u0000~>', '87cURv~>', 'y']) expect(ascii85ReadsAlike(bytes(data))).toBe(false);
  });

  it('RunLength: whole runs, to the end-of-data byte or the end', () => {
    for (const data of [[], [128], [0, 7], [2, 1, 2, 3, 255, 9, 128], [2, 1, 2, 3, 128, 99], [254, 9]]) {
      expect(runLengthReadsAlike(Uint8Array.from(data))).toBe(true);
    }
    for (const data of [[0], [2, 1, 2], [254], [0, 7, 127]]) expect(runLengthReadsAlike(Uint8Array.from(data))).toBe(false);
  });
});

describe('inflateToEnd: a whole zlib stream and where it ends', () => {
  it('gives the output and the bytes consumed, whatever follows', () => {
    const data = flate(text);
    const end = inflateToEnd(Uint8Array.from([...data, 0x0a, 0x45, 0x49, 0x20]), 1000);
    expect(end?.consumed).toBe(data.length);
    expect(Buffer.from(end!.out).equals(Buffer.from(text))).toBe(true);
  });

  it('refuses a stream that is cut off, faulty, wrongly summed or too long', () => {
    const data = flate(text);
    expect(inflateToEnd(data.subarray(0, -1), 1000)).toBeUndefined();
    expect(inflateToEnd(withWrongChecksum(data), 1000)).toBeUndefined();
    expect(inflateToEnd(flateWithEarlyMatch(text), 1000)).toBeUndefined();
    expect(inflateToEnd(data, text.length - 1)).toBeUndefined();
  });
});

describe('lzwReadsAlike: PDFium\'s reading against pdf.js\'s', () => {
  const repeated = new TextEncoder().encode('0 g 100 100 200 200 re f '.repeat(400));

  it.each([0, 1] as const)('agrees on sound data under /EarlyChange %i, through table codes and clears', async (early) => {
    const mixed = Uint8Array.from([...repeated, ...noise(30_000), ...filled(20_000, 65)]);
    for (const [raw, data] of [[repeated, lzwEncoded(repeated, early)], [mixed, lzwEncoded(mixed, early)], [mixed, lzwLiterals(mixed, early)]] as const) {
      const read = await lenient(data, { Filter: 'LZWDecode', DecodeParms: { EarlyChange: early } });
      expect(Buffer.from(read).equals(Buffer.from(raw))).toBe(true);
      expect(lzwReadsAlike(data, early, read, true)).toMatchObject({ alike: true, bytes: raw.length, consumed: data.length });
      expect(lzwReadsAlike(data, early, read.subarray(0, 1234), false).alike).toBe(true);
      // The other schedule reads other bytes once the codes widen.
      expect(lzwReadsAlike(data, early === 0 ? 1 : 0, read, true).alike).toBe(false);
    }
  });

  it('refuses a table code with none before it, which pdf.js reads as a stale byte', async () => {
    const data = lzwStartingInTable(text);
    const read = await lenient(data, { Filter: 'LZWDecode' });
    expect(read.length).toBe(text.length + 1);
    expect(lzwReadsAlike(data, 1, read, true).alike).toBe(false);
    expect(lzwReadsAlike(data, 1, read.subarray(0, 1), false).alike).toBe(false);
    // After a clear, too.
    const afterClear = new LzwCodes().put(65, 9).put(256, 9).put(258, 9).put(257, 9).done();
    expect(lzwReadsAlike(afterClear, 1, await lenient(afterClear, { Filter: 'LZWDecode' }), true).alike).toBe(false);
  });

  it('refuses a code past the next table entry', async () => {
    const data = new LzwCodes().put(65, 9).put(66, 9).put(300, 9).put(257, 9).done();
    expect(lzwReadsAlike(data, 1, await lenient(data, { Filter: 'LZWDecode' }), true).alike).toBe(false);
  });

  it('refuses data that decodes to nothing, which PDFium takes for a failure', async () => {
    const data = lzwEndThenStored(text);
    expect((await lenient(data, { Filter: 'LZWDecode' })).length).toBe(0);
    expect(lzwReadsAlike(data, 1, new Uint8Array(0), true)).toMatchObject({ alike: false, bytes: 0 });
  });

  it('refuses whole data with no end-of-data code, which pdf.js pads, and accepts its first bytes', async () => {
    const data = lzwLiterals(text, 1, false);
    const read = await lenient(data, { Filter: 'LZWDecode' });
    // pdf.js: the text, then zeros to the end of its block of 512 codes.
    expect(read.length).toBe(512);
    expect(read.subarray(text.length).every((byte) => byte === 0)).toBe(true);
    expect(lzwReadsAlike(data, 1, read, true).alike).toBe(false);
    expect(lzwReadsAlike(data, 1, text, true).alike).toBe(false);
    expect(lzwReadsAlike(data, 1, text, false).alike).toBe(true);
    // The zeros are pdf.js's own: PDFium has no such bytes.
    expect(lzwReadsAlike(data, 1, read.subarray(0, text.length + 1), false).alike).toBe(false);
  });
});

describe('lzwReadsAlike compares every byte, though it rebuilds no string', () => {
  // Each code's string is compared with the place in pdf.js's bytes where
  // the same string was last put out, not byte by byte from the table: a
  // byte that differs anywhere must still be found.
  it.each([0, 1] as const)('finds one changed byte wherever it stands (/EarlyChange %i)', (early) => {
    // Long runs, so codes stand for long strings and for the string being defined; then text.
    const raw = new Uint8Array(40_000);
    raw.fill(7, 0, 9000);
    for (let i = 9000; i < 20_000; i++) raw[i] = (i % 3) + 65;
    for (let i = 20_000; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
    const data = lzwEncoded(raw, early);
    expect(lzwReadsAlike(data, early, raw, true)).toMatchObject({ alike: true, bytes: raw.length });
    for (const at of [0, 1, 2, 3, 255, 256, 257, 4095, 4096, 8999, 9000, 9001, 12_345, 19_999, 20_000, 33_333, raw.length - 2, raw.length - 1]) {
      const changed = raw.slice();
      changed[at] = changed[at]! ^ 1;
      expect(lzwReadsAlike(data, early, changed, true).alike).toBe(false);
      expect(lzwReadsAlike(data, early, changed.subarray(0, at + 1), false).alike).toBe(false);
      // Past what is compared, a difference is not looked for.
      expect(lzwReadsAlike(data, early, changed.subarray(0, at), false).alike).toBe(true);
    }
    expect(lzwReadsAlike(data, early, raw.subarray(0, raw.length - 1), true).alike).toBe(false);
    expect(lzwReadsAlike(data, early, new Uint8Array([...raw, 0]), true).alike).toBe(false);
  });
});

describe('lzwReadsAlike reads to the end of the data, however much of it is compared', () => {
  // PDFium decodes a whole LZW stream before it draws from it, and on a
  // fault anywhere draws from the stored bytes: an image whose first bytes
  // are sound and whose data goes wrong after them is one picture in pdf.js,
  // which stops reading once it has the image, and another in PDFium.
  const pixels = filled(1000, 0x55);

  it.each([
    ['a clear, then a table code with none before it', [0x55, 256, 258]],
    ['a table code with none before it, straight after a clear', [256, 300]],
    ['a code past the next table entry', [0x55, 500]],
  ] as Array<[string, number[]]>)('refuses %s, after the bytes compared', (_name, tail) => {
    const data = lzwThenCodes(pixels, tail);
    expect(lzwReadsAlike(data, 1, pixels, false).alike).toBe(false);
    // And with the fault before the end of what is compared, as before.
    expect(lzwReadsAlike(data, 1, pixels, true).alike).toBe(false);
  });

  it('accepts sound data after the bytes compared, with or without an end-of-data code', () => {
    expect(lzwReadsAlike(lzwThenCodes(pixels, []), 1, pixels, false)).toMatchObject({ alike: true, bytes: 1000 });
    const longer = lzwThenCodes(pixels, [0x55, 0x55, 258, 256, 0x55]);
    expect(lzwReadsAlike(longer, 1, pixels, false)).toMatchObject({ alike: true, bytes: 1005, consumed: longer.length });
    expect(lzwReadsAlike(lzwThenCodes(pixels, [0x55], false), 1, pixels, false).alike).toBe(true);
    // Nothing is compared past them: only that the codes are sound.
    expect(lzwReadsAlike(longer, 1, pixels.subarray(0, 10), false).alike).toBe(true);
    expect(lzwReadsAlike(longer, 1, new Uint8Array(0), false).alike).toBe(true);
  });

  it('through codes that widen after the bytes compared', async () => {
    const mixed = Uint8Array.from([...noise(3000), ...filled(2000, 65)]);
    for (const early of [0, 1] as const) {
      const data = lzwEncoded(mixed, early);
      expect(lzwReadsAlike(data, early, mixed.subarray(0, 100), false)).toMatchObject({ alike: true, bytes: mixed.length, consumed: data.length });
      // The same data with its last bytes cut off still reads as sound: it only stops.
      expect(lzwReadsAlike(data.subarray(0, -40), early, mixed.subarray(0, 100), false).alike).toBe(true);
    }
  });
});

describe('chargePdfDecode', () => {
  it('counts against the scope it runs in, and throws past its total', async () => {
    const limits = { maxStreamBytes: 1000, maxTotalBytes: 1000 };
    expect((await withPdfDecodeBudgetUsage(async () => chargePdfDecode(600), limits)).used).toBe(600);
    await expect(withPdfDecodeBudgetUsage(async () => {
      chargePdfDecode(600);
      try {
        chargePdfDecode(600);
      } catch {
        // The scope remembers the limit even when the error is swallowed.
      }
    }, limits)).rejects.toBeInstanceOf(PdfDecodeLimitError);
    expect(() => chargePdfDecode(1e12)).not.toThrow();
  });
});
