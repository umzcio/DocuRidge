import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makePng, realJpeg } from './__fixtures__/images';
import { checkImageSet, storedImageValue } from './image-set';
import { assertSealImagesEmbeddable } from './png-decode-check';
import { decodeStoredImageForEmbedding, sealImageSet, sealImageUses } from './signature-image';
import { imageDataUrl, readImageValue } from './stored-image';

/**
 * One reader for every image value. What the check reads when a value
 * arrives, what is stored, and what the seal reads back must be the same
 * bytes, for every form a value is accepted in.
 */

const png = makePng({ width: 30, height: 20 });
const jpeg = realJpeg();
const wrapped = (b64: string) => b64.replace(/(.{76})/g, '$1\r\n');

/** Every form an image value is accepted in, by name. */
const forms = (file: Buffer): Array<[string, string]> => {
  const b64 = file.toString('base64');
  return [
    ['bare base64', b64],
    ['a PNG data URL', `data:image/png;base64,${b64}`],
    ['a JPEG data URL', `data:image/jpeg;base64,${b64}`],
    ['bare base64 in lines', wrapped(b64)],
    ['a data URL with its base64 in lines', `data:image/png;base64,${wrapped(b64)}`],
    ['base64 wrapped in white space', `  ${b64}\n`],
  ];
};

describe('readImageValue', () => {
  it.each(forms(png))('reads %s as the same file, whatever its prefix says', (_form, value) => {
    const read = readImageValue(value);
    expect(read).toMatchObject({ ok: true, format: 'png', base64: png.toString('base64') });
    expect(read.ok && read.bytes.equals(png)).toBe(true);
  });

  it('tells the format from the bytes, never from the prefix', () => {
    expect(readImageValue(`data:image/png;base64,${jpeg.toString('base64')}`)).toMatchObject({ ok: true, format: 'jpeg' });
    expect(readImageValue(`data:image/jpeg;base64,${png.toString('base64')}`)).toMatchObject({ ok: true, format: 'png' });
    expect(readImageValue(Buffer.from('plain text here').toString('base64'))).toMatchObject({ ok: true, format: undefined });
  });

  it.each([
    ['nothing', '', 'empty'],
    ['null', null, 'empty'],
    ['only a prefix', 'data:image/png;base64,', 'empty'],
    ['another data URL', 'data:image/gif;base64,AAAA', 'not_base64'],
    ['a data URL without base64', 'data:image/png,AAAA', 'not_base64'],
    ['text', 'not base64!', 'not_base64'],
    ['base64 of the wrong length', 'AAAAA', 'not_base64'],
    ['base64 that is not canonical', 'AAAB====', 'not_base64'],
    ['a second prefix inside', `data:image/png;base64,data:image/png;base64,${png.toString('base64')}`, 'not_base64'],
  ])('refuses %s', (_what, value, reason) => {
    expect(readImageValue(value)).toEqual({ ok: false, reason });
  });

  it('refuses a value longer than it may be without walking it', () => {
    expect(readImageValue('A'.repeat(1000), 999)).toEqual({ ok: false, reason: 'too_long' });
    expect(readImageValue('AAAA', 4)).toMatchObject({ ok: true });
  });

  it('makes a data URL for display from the bytes, or none', () => {
    expect(imageDataUrl(`data:image/jpeg;base64,${png.toString('base64')}`)).toBe(`data:image/png;base64,${png.toString('base64')}`);
    expect(imageDataUrl(jpeg.toString('base64'))).toBe(`data:image/jpeg;base64,${jpeg.toString('base64')}`);
    expect(imageDataUrl('junk')).toBeNull();
    expect(imageDataUrl(null)).toBeNull();
  });
});

describe('the bytes checked are the bytes stored and the bytes a seal embeds', () => {
  beforeEach(() => vi.clearAllMocks());

  /** What the seal's embed reads from a stored value. */
  const sealed = (value: string, formats: Array<'png' | 'jpeg'>) => decodeStoredImageForEmbedding(value, formats).bytes;

  it.each(forms(png))('a signature, initials or drawing posted as %s', async (_form, value) => {
    const checked = await checkImageSet([value], ['png'], { key: 'sign:r1', org: 'org:1' });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    // Stored bare (a signature row) and as a DRAWING field's value.
    const bare = storedImageValue(checked.stored[0]!, 'bare')!;
    const drawing = storedImageValue(checked.stored[0]!, 'drawing')!;
    expect(bare).toBe(png.toString('base64'));
    expect(drawing).toBe(`data:image/png;base64,${png.toString('base64')}`);
    for (const stored of [bare, drawing]) {
      expect(readImageValue(stored)).toMatchObject({ ok: true, format: 'png' });
      expect(sealed(stored, ['png']).equals(png)).toBe(true);
    }
    // The seal's own check of what is stored takes both, read through the same reader.
    const uses = sealImageUses(
      [{ signatures: [{ imagePngBase64: bare }] }],
      [{ type: 'DRAWING', value: drawing }],
    );
    await expect(assertSealImagesEmbeddable(uses)).resolves.toBeUndefined();
  });

  it.each([...forms(png).map((f) => [...f, png] as const), ...forms(jpeg).map((f) => [...f, jpeg] as const)])(
    'a stamp posted as %s',
    async (_form, value, file) => {
      const checked = await checkImageSet([value], ['png', 'jpeg'], { key: 'user:u1', org: 'org:1' });
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;
      const stored = storedImageValue(checked.stored[0]!, 'bare')!;
      // A PNG stamp is stored as it is (this one is plain RGBA already); a JPEG as the PNG of its pixels.
      if (file === png) expect(stored).toBe(file.toString('base64'));
      expect(readImageValue(stored)).toMatchObject({ ok: true, format: 'png' });
      expect(checked.formats[0]).toBe(file === png ? 'png' : 'jpeg');
      const uses = [...sealImageUses([], [{ type: 'STAMP', value: null, meta: { stampImageBase64: stored } }])];
      await expect(assertSealImagesEmbeddable(uses)).resolves.toBeUndefined();
      // What the seal reads from the stored value is the stored image, byte for byte.
      expect(sealed(stored, ['png']).toString('base64')).toBe(stored);
    },
  );

  it('a drawing already stored under a JPEG prefix (a PNG inside) is read as its PNG by the seal, not as no image', async () => {
    // Rows written while the check and the seal read a value two ways: the
    // seal took the whole string for base64 and failed, on every retry.
    const value = `data:image/jpeg;base64,${png.toString('base64')}`;
    expect([...sealImageSet([], [{ type: 'DRAWING', value }])]).toEqual([value]);
    await expect(assertSealImagesEmbeddable(sealImageUses([], [{ type: 'DRAWING', value }]))).resolves.toBeUndefined();
    expect(sealed(value, ['png']).equals(png)).toBe(true);
  });

  it('a JPEG is still not a drawing or a signature, under any prefix', async () => {
    for (const value of [jpeg.toString('base64'), `data:image/png;base64,${jpeg.toString('base64')}`]) {
      expect(await checkImageSet([value], ['png'], { key: 'sign:r1', org: 'org:1' })).toMatchObject({ ok: false, reason: 'unreadable' });
      await expect(assertSealImagesEmbeddable(sealImageUses([], [{ type: 'DRAWING', value }]))).rejects.toMatchObject({
        limit: 'seal_image_unreadable',
      });
    }
  });

  it('refuses to hand back a stored form the seal would read as other bytes', () => {
    expect(storedImageValue('not base64', 'bare')).toBeNull();
    expect(storedImageValue(` ${png.toString('base64')}`, 'drawing')).toBeNull();
  });
});
