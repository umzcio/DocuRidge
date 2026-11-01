import { describe, expect, it } from 'vitest';
import { createCipheriv, createHash } from 'node:crypto';
import { PDFContext, PDFDict, PDFHexString, type PDFObject } from 'pdf-lib';
import { emptyPasswordStreams } from './standard-security';

/** An /R 5 (Acrobat 9, AES-256) encryption dictionary for `fileKey`, opened by the user password `user`. */
function r5(fileKey: Buffer, user: string): PDFDict {
  const validationSalt = Buffer.from('0123456789abcdef'.slice(0, 8), 'latin1');
  const keySalt = Buffer.from('fedcba98', 'latin1');
  const sha = (...parts: Buffer[]) => createHash('sha256').update(Buffer.concat(parts)).digest();
  const pw = Buffer.from(user, 'latin1');
  const u = Buffer.concat([sha(pw, validationSalt), validationSalt, keySalt]);
  const cipher = createCipheriv('aes-256-cbc', sha(pw, keySalt), Buffer.alloc(16));
  cipher.setAutoPadding(false);
  const ue = Buffer.concat([cipher.update(fileKey), cipher.final()]);
  const context = PDFContext.create();
  return context.obj({
    Filter: 'Standard', V: 5, R: 5, Length: 256, P: -4,
    O: PDFHexString.of(Buffer.alloc(48).toString('hex')), U: PDFHexString.of(u.toString('hex')), UE: PDFHexString.of(ue.toString('hex')),
    CF: { StdCF: { CFM: 'AESV3', Length: 32 } }, StmF: 'StdCF', StrF: 'StdCF',
  } as never) as unknown as PDFDict;
}

describe('emptyPasswordStreams', () => {
  const fileKey = createHash('sha256').update('file key').digest();
  const lookup = (value: PDFObject | undefined) => value;

  it('opens /R 5 with the empty user password, as pdf.js\'s PDF17 does, and decrypts AES-256 streams', () => {
    const decrypt = emptyPasswordStreams(r5(fileKey, ''), new Uint8Array(0), lookup);
    expect(typeof decrypt).toBe('function');
    const iv = Buffer.alloc(16, 7);
    const cipher = createCipheriv('aes-256-cbc', fileKey, iv);
    const sealed = Buffer.concat([iv, cipher.update('3 0 4 10'), cipher.final()]);
    expect(Buffer.from((decrypt as (n: number, g: number, d: Uint8Array) => Uint8Array)(5, 0, sealed)).toString('latin1')).toBe('3 0 4 10');
  });

  it('reports /R 5 that only another user password opens', () => {
    expect(emptyPasswordStreams(r5(fileKey, 'secret'), new Uint8Array(0), lookup)).toBe('password');
  });
});
