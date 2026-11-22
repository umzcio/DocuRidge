import { describe, expect, it } from 'vitest';
import { makeJpeg, makePng } from './__fixtures__/images';
import { accountDefaultsForRecipient, savedMarkImage } from './account-defaults';

const signaturePng = makePng({ width: 300, height: 100 }).toString('base64');
const initialsPng = makePng({ width: 100, height: 100, tag: 'initials' }).toString('base64');

const user = {
  id: 'u1',
  email: 'Victim@Example.com',
  jobTitle: 'Counsel',
  phone: '555-0100',
  address: '1 Main St',
  company: 'Example Co',
  defaultSignaturePngBase64: signaturePng,
  defaultTypedSignature: 'V. Victim',
  defaultInitialsPngBase64: initialsPng,
  defaultTypedInitials: 'VV',
};

describe('accountDefaultsForRecipient', () => {
  it('returns nothing to a visitor without a dashboard session', () => {
    expect(accountDefaultsForRecipient(null, 'victim@example.com')).toBeNull();
  });

  it('returns nothing when the signed-in user is someone other than the recipient', () => {
    const other = { ...user, id: 'u2', email: 'attacker@example.com' };
    expect(accountDefaultsForRecipient({ user: other }, 'victim@example.com')).toBeNull();
  });

  it('returns the signed-in recipient their own profile and saved marks', () => {
    expect(accountDefaultsForRecipient({ user }, 'victim@example.com')).toEqual({
      jobTitle: 'Counsel',
      phone: '555-0100',
      address: '1 Main St',
      company: 'Example Co',
      // As something an <img> can show and the form can post: never the bare column.
      signature: { imageSrc: `data:image/png;base64,${signaturePng}`, typed: 'V. Victim' },
      initials: { imageSrc: `data:image/png;base64,${initialsPng}`, typed: 'VV' },
    });
  });

  it('pre-fills no image from a saved default that is not a PNG a signature may be; the typed default remains', () => {
    const legacy = { ...user, defaultSignaturePngBase64: makeJpeg().toString('base64'), defaultInitialsPngBase64: 'c2ln' };
    expect(accountDefaultsForRecipient({ user: legacy }, 'victim@example.com')).toMatchObject({
      signature: { imageSrc: null, typed: 'V. Victim' },
      initials: { imageSrc: null, typed: 'VV' },
    });
  });
});

describe('savedMarkImage (a saved default, as a page may show it)', () => {
  const src = `data:image/png;base64,${signaturePng}`;

  it('makes a data URL of the stored PNG, however it was stored', () => {
    // As it is stored now: bare base64.
    expect(savedMarkImage(signaturePng)).toEqual({ src, unusable: false });
    // As it was stored before the image checks: as it arrived, prefix and all. With a prefix
    // glued on in front of that, the page showed a broken image.
    expect(savedMarkImage(src)).toEqual({ src, unusable: false });
    expect(savedMarkImage(` ${signaturePng}\n`)).toEqual({ src, unusable: false });
  });

  it('says so when what is stored is not a PNG a signature may be, rather than handing it to an <img>', () => {
    for (const stored of [
      makeJpeg().toString('base64'),
      `data:image/png;base64,${makeJpeg().toString('base64')}`,
      'c2ln',
      'not base64 at all!',
      `data:image/gif;base64,${signaturePng}`,
      makePng({ width: 5000, height: 10, idat: Buffer.alloc(1) }).toString('base64'),
    ]) {
      expect(savedMarkImage(stored), stored.slice(0, 40)).toEqual({ src: null, unusable: true });
    }
  });

  it('nothing saved is nothing to show, and nothing wrong', () => {
    expect(savedMarkImage(null)).toEqual({ src: null, unusable: false });
    expect(savedMarkImage(undefined)).toEqual({ src: null, unusable: false });
    expect(savedMarkImage('')).toEqual({ src: null, unusable: false });
  });
});
