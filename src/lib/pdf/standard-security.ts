/**
 * Decryption of one stream of a PDF encrypted with the standard security
 * handler and an empty user password: the files qpdf decrypts at upload
 * without a password. Used only to read an encrypted original's object
 * streams' headers before qpdf rewrites the file (upload-xref.ts), so that
 * the objects qpdf will keep can be checked against those pdf.js reads.
 *
 * Supports what pdf.js's CipherTransformFactory and qpdf both read: /V 1, 2
 * (RC4) with /R 2 to 4; /V 4 with a /StmF crypt filter of /V2 (RC4),
 * /AESV2 or /None, or /Identity; /V 5 /R 5 and /R 6 (AES-256). Anything else, or a
 * user password that is not empty, is reported, not guessed at.
 *
 * Worker-side: node's hash and cipher primitives and pdf-lib objects only.
 * No prisma, env, app crypto, audit or logger imports.
 */

import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { PDFArray, PDFBool, PDFDict, PDFHexString, PDFName, PDFNumber, PDFString, type PDFObject } from 'pdf-lib';

const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');

const md5 = (...parts: Uint8Array[]) => createHash('md5').update(Buffer.concat(parts)).digest();

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
    out[n] = data[n]! ^ s[(s[i]! + s[j]!) & 255]!;
  }
  return out;
}

/** The bytes of a direct string, or undefined. */
function bytesOf(value: PDFObject | undefined): Buffer | undefined {
  if (value instanceof PDFString || value instanceof PDFHexString) return Buffer.from(value.asBytes());
  return undefined;
}

function aesDecrypt(bits: 128 | 256, key: Uint8Array, data: Uint8Array): Buffer | undefined {
  if (data.length < 32 || data.length % 16 !== 0) return undefined;
  try {
    const decipher = createDecipheriv(`aes-${bits}-cbc`, key, data.subarray(0, 16));
    return Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
  } catch {
    return undefined;
  }
}

/** ISO 32000-2 algorithm 2.B (revision 6), for the empty password. */
function hash2B(salt: Uint8Array, userKey: Uint8Array): Buffer {
  let k = createHash('sha256').update(Buffer.concat([salt, userKey])).digest();
  for (let round = 0; ; round++) {
    const k1 = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([k, userKey])));
    const cipher = createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
    cipher.setAutoPadding(false);
    const e = Buffer.concat([cipher.update(k1), cipher.final()]);
    let sum = 0;
    for (let i = 0; i < 16; i++) sum += e[i]!;
    k = createHash(['sha256', 'sha384', 'sha512'][sum % 3]!).update(e).digest();
    if (round >= 63 && e[e.length - 1]! <= round - 31) return k.subarray(0, 32);
  }
}

export type StreamDecryptor = (num: number, gen: number, data: Uint8Array) => Uint8Array | undefined;

/**
 * A decryptor for the file's streams under the empty user password,
 * `'password'` when that password does not open it, or a reason it is not
 * supported. `lookup` resolves a value of the encryption dictionary.
 */
export function emptyPasswordStreams(
  encrypt: PDFDict, id0: Uint8Array, lookup: (value: PDFObject | undefined) => PDFObject | undefined,
): StreamDecryptor | 'password' | string {
  const get = (dict: PDFDict, key: string) => lookup(dict.get(PDFName.of(key)));
  const int = (dict: PDFDict, key: string) => {
    const v = get(dict, key);
    return v instanceof PDFNumber ? v.asNumber() : undefined;
  };
  if (get(encrypt, 'Filter') !== PDFName.of('Standard')) return 'not the standard security handler';
  const v = int(encrypt, 'V') ?? 0;
  const r = int(encrypt, 'R');
  const o = bytesOf(get(encrypt, 'O'));
  const u = bytesOf(get(encrypt, 'U'));
  const p = int(encrypt, 'P');
  if (!o || !u || p === undefined || r === undefined) return 'an incomplete encryption dictionary';

  // The stream crypt method.
  let method: 'rc4' | 'aesv2' | 'aesv3' | 'none';
  if (v === 1 || v === 2) {
    method = 'rc4';
  } else if (v === 4 || v === 5) {
    const stmF = get(encrypt, 'StmF') ?? PDFName.of('Identity');
    if (stmF === PDFName.of('Identity')) {
      method = 'none';
    } else {
      const cf = get(encrypt, 'CF');
      const filter = cf instanceof PDFDict && stmF instanceof PDFName ? lookup(cf.get(stmF)) : undefined;
      const cfm = filter instanceof PDFDict ? get(filter, 'CFM') : undefined;
      if (cfm === PDFName.of('V2') && v === 4) method = 'rc4';
      else if (cfm === PDFName.of('AESV2') && v === 4) method = 'aesv2';
      else if (cfm === PDFName.of('AESV3') && v === 5) method = 'aesv3';
      else if (cfm === PDFName.of('None')) method = 'none';
      else return 'an unsupported crypt filter';
    }
  } else {
    return `encryption /V ${v}`;
  }

  let key: Buffer;
  if (r >= 2 && r <= 4) {
    // Key length: 40 bits for /V 1; /Length (bits) for /V 2; the crypt
    // filter's /Length for /V 4 (bits, or bytes when under 40), else 128 bits.
    let n = v === 1 ? 5 : Math.min(16, Math.max(5, (int(encrypt, 'Length') ?? 40) >> 3));
    if (v === 4) {
      const cf = get(encrypt, 'CF');
      const stmF = get(encrypt, 'StmF');
      const filter = cf instanceof PDFDict && stmF instanceof PDFName ? lookup(cf.get(stmF)) : undefined;
      const length = filter instanceof PDFDict ? int(filter, 'Length') : undefined;
      n = length === undefined ? 16 : Math.min(16, Math.max(5, length >= 40 ? length >> 3 : length));
    }
    const pBytes = Buffer.alloc(4);
    pBytes.writeInt32LE(p | 0);
    const metadata = get(encrypt, 'EncryptMetadata');
    const parts = [PAD, o.subarray(0, 32), pBytes, Buffer.from(id0)];
    if (r >= 4 && metadata === PDFBool.False) parts.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    key = md5(...parts).subarray(0, n);
    if (r >= 3) for (let i = 0; i < 50; i++) key = md5(key).subarray(0, n);
    // The user password is empty when U checks against this key.
    let check: Buffer;
    if (r === 2) {
      check = rc4(key, PAD);
      if (!check.equals(u.subarray(0, 32))) return 'password';
    } else {
      check = rc4(key, md5(PAD, id0));
      for (let i = 1; i <= 19; i++) check = rc4(Buffer.from(key.map((b) => b ^ i)), check);
      if (!check.subarray(0, 16).equals(u.subarray(0, 16))) return 'password';
    }
  } else if ((r === 5 || r === 6) && v === 5) {
    // pdf.js: PDF20 for /R 6 (algorithm 2.B), PDF17 for /R 5 (one SHA-256).
    const hash = (salt: Uint8Array) => (r === 6 ? hash2B(salt, Buffer.alloc(0)) : createHash('sha256').update(salt).digest());
    const ue = bytesOf(get(encrypt, 'UE'));
    if (u.length < 48 || !ue || ue.length < 32) return 'an incomplete encryption dictionary';
    if (!hash(u.subarray(32, 40)).equals(u.subarray(0, 32))) return 'password';
    const decipher = createDecipheriv('aes-256-cbc', hash(u.subarray(40, 48)), Buffer.alloc(16));
    decipher.setAutoPadding(false);
    key = Buffer.concat([decipher.update(ue.subarray(0, 32)), decipher.final()]);
  } else {
    return `encryption /R ${r}`;
  }

  return (num, gen, data) => {
    if (method === 'none') return data;
    if (method === 'aesv3') return aesDecrypt(256, key, data);
    const objectKey = Buffer.alloc(5);
    objectKey.writeUIntLE(num & 0xffffff, 0, 3);
    objectKey.writeUIntLE(gen & 0xffff, 3, 2);
    if (method === 'aesv2') return aesDecrypt(128, md5(key, objectKey, Buffer.from('sAlT', 'latin1')), data);
    return rc4(md5(key, objectKey).subarray(0, Math.min(key.length + 5, 16)), data);
  };
}

/** The first element of a trailer's /ID, as bytes (empty when absent). */
export function firstId(id: PDFObject | undefined): Uint8Array {
  return (id instanceof PDFArray ? bytesOf(id.get(0)) : undefined) ?? new Uint8Array(0);
}
