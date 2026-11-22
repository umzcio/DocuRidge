import { describe, expect, it } from 'vitest';
import { getPdfSealLimits } from './seal-limits';
import { PdfWorkerError } from '../pdf-worker/errors';
import { deflateSync } from 'node:zlib';
import {
  CANONICAL_GROWTH_MESSAGE,
  CANONICAL_REFUSAL_MESSAGES,
  COPY_CHECKS_REVISION,
  COPY_CHECKS_VERSION,
  CURRENT_CANONICAL_VERSION,
  FLATTENER_ONLY_REFUSALS,
  canonicalRefusalUploadCode,
  parseCanonicalizeResult,
  parseLegacyCanonicalizeResult,
  unembeddedFontMessage,
  type CanonicalRefusalKey,
} from './canonical-result';
import { readFlattenedCopy, writeFlattenedCopy, type FlattenedPage } from '../flatten/writer';
import { FLATTEN_MIN_BYTES, flattenedCopyCost } from '../flatten/limits';

/** As the worker sends it: with the version it was built with. */
const v = (x: Record<string, unknown>) => ({ ...x, version: CURRENT_CANONICAL_VERSION });

/** A flattened copy (version 7) of `pages` small pages, as the flattener writes one. */
const flattened = (pages = 2, over: Partial<FlattenedPage> = {}) => writeFlattenedCopy(Array.from({ length: pages }, () => ({
  widthPt: 612, heightPt: 792, width: 2, height: 2, gray: true, predictor: false, data: deflateSync(Buffer.alloc(4, 255)), ...over,
})));

const result = () => {
  const bytes = flattened();
  return { ok: true, bytes, pageCount: 2, sealCost: flattenedCopyCost(readFlattenedCopy(bytes, { maxPages: 10 }).pages) };
};
const valid = () => v(result());

describe('parseCanonicalizeResult', () => {
  it('passes a valid result, with the seal cost computed from its pages', () => {
    expect(parseCanonicalizeResult(valid())).toEqual(result());
    // The worker's own seal cost is not taken: a claim that understates it changes nothing.
    expect(parseCanonicalizeResult({ ...valid(), sealCost: { pages: 2, objects: 1, bytes: 1 } })).toEqual(result());
  });

  it.each([
    ['none (a worker built before it reported one)', undefined],
    ['an earlier one', CURRENT_CANONICAL_VERSION - 1],
    ['a later one', CURRENT_CANONICAL_VERSION + 1],
    ['a string', String(CURRENT_CANONICAL_VERSION)],
  ])('throws PdfWorkerError unavailable, storing nothing, for a worker version that is %s', (_name, version) => {
    for (const output of [{ ...result(), version }, { ok: false, key: 'unreadable_pdf', version }]) {
      let caught: unknown;
      try {
        parseCanonicalizeResult(output);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PdfWorkerError);
      expect((caught as PdfWorkerError).reason).toBe('unavailable');
    }
  });

  it('passes the growth message through on pdf_too_complex only', () => {
    expect(parseCanonicalizeResult(v({ ok: false, key: 'pdf_too_complex', message: CANONICAL_GROWTH_MESSAGE })))
      .toEqual({ ok: false, key: 'pdf_too_complex', message: CANONICAL_GROWTH_MESSAGE });
    expect(parseCanonicalizeResult(v({ ok: false, key: 'unreadable_pdf', message: CANONICAL_GROWTH_MESSAGE })))
      .toEqual({ ok: false, key: 'unreadable_pdf' });
    expect(parseCanonicalizeResult(v({ ok: false, key: 'pdf_too_complex', message: `${CANONICAL_GROWTH_MESSAGE} x` })))
      .toEqual({ ok: false, key: 'pdf_too_complex' });
  });

  it.each([
    ['bytes that are not a flattened copy', { bytes: new Uint8Array(Buffer.from('%PDF-1.7\n' + ' '.repeat(64), 'latin1')) }],
    ['a flattened copy with a byte added', { bytes: new Uint8Array([...flattened(), 0x0a]) }],
    ['oversize bytes', { bytes: new Uint8Array(getPdfSealLimits().maxSealBytes + 1) }],
    ['empty bytes', { bytes: new Uint8Array(0) }],
    ['bytes that are not a Uint8Array', { bytes: Array.from(flattened()) }],
    ['a pageCount of 0', { pageCount: 0 }],
    ['a pageCount over the cap', { pageCount: getPdfSealLimits().maxPages + 1 }],
    ['a fractional pageCount', { pageCount: 1.5 }],
    ['a pageCount other than the copy holds', { pageCount: 3 }],
  ])('refuses %s as pdf_too_complex', (_name, patch) => {
    expect(parseCanonicalizeResult({ ...valid(), ...patch })).toEqual({ ok: false, key: 'pdf_too_complex' });
  });

  it('refuses a copy past its byte budget', () => {
    const big = flattened(1, { data: Buffer.concat([deflateSync(Buffer.alloc(4)), Buffer.alloc(FLATTEN_MIN_BYTES)]) });
    expect(parseCanonicalizeResult(v({ ok: true, bytes: big, pageCount: 1 }))).toEqual({ ok: false, key: 'pdf_too_complex' });
  });

  it.each([null, undefined, 'ok', 7, v({}), v({ ok: 'true' })])('refuses the malformed answer %j as pdf_too_complex', (x) => {
    expect(parseCanonicalizeResult(x)).toEqual({ ok: false, key: 'pdf_too_complex' });
  });

  it('refuses an unknown key as pdf_too_complex', () => {
    expect(parseCanonicalizeResult(v({ ok: false, key: 'something_else' }))).toEqual({ ok: false, key: 'pdf_too_complex' });
    expect(parseCanonicalizeResult(v({ ok: false, key: 'toString' }))).toEqual({ ok: false, key: 'pdf_too_complex' });
  });

  it.each([...Object.keys(CANONICAL_REFUSAL_MESSAGES).filter((key) => key !== 'unembedded_font'), 'encrypted'])('accepts the known key %s', (key) => {
    expect(parseCanonicalizeResult(v({ ok: false, key }))).toEqual({ ok: false, key });
  });

  it('names the font on unembedded_font only when its name is plain, and never shows the worker\'s text otherwise', () => {
    expect(parseCanonicalizeResult(v({ ok: false, key: 'unembedded_font', font: 'ABCDEF+Calibri-Bold' }))).toEqual({
      ok: false, key: 'unembedded_font', message: unembeddedFontMessage('Calibri-Bold'),
    });
    expect(unembeddedFontMessage('Calibri-Bold')).toContain('(Calibri-Bold)');
    for (const font of ['<script>', 'a'.repeat(65), '', undefined, 7, 'Font\u0000Name']) {
      expect(parseCanonicalizeResult(v({ ok: false, key: 'unembedded_font', font }))).toEqual({
        ok: false, key: 'unembedded_font', message: CANONICAL_REFUSAL_MESSAGES.unembedded_font,
      });
    }
  });

  it('drops a child message on a hidden_layers refusal', () => {
    expect(parseCanonicalizeResult(v({ ok: false, key: 'hidden_layers', message: 'Export a flattened PDF <script>' })))
      .toEqual({ ok: false, key: 'hidden_layers' });
  });

  it('passes a short /flattened PDF/ message through on unsupported_form only', () => {
    const message = 'This PDF uses XFA forms. Export a flattened PDF first.';
    expect(parseCanonicalizeResult(v({ ok: false, key: 'unsupported_form', message }))).toEqual({ ok: false, key: 'unsupported_form', message });
    expect(parseCanonicalizeResult(v({ ok: false, key: 'unsupported_form', message: 'Visit evil.example' })))
      .toEqual({ ok: false, key: 'unsupported_form' });
    expect(parseCanonicalizeResult(v({ ok: false, key: 'unsupported_form', message: `${'x'.repeat(300)} flattened PDF` })))
      .toEqual({ ok: false, key: 'unsupported_form' });
  });
});

describe('canonical refusal table', () => {
  it('maps every key to its upload code', () => {
    const codes: Record<CanonicalRefusalKey, string> = {
      need_appearances: 'unsupported_form',
      visible_annotations: 'unsupported_content',
      hidden_layers: 'unsupported_content',
      self_check: 'unreadable_pdf',
      unsupported_form: 'unsupported_form',
      no_pages: 'unreadable_pdf',
      unreadable_pdf: 'unreadable_pdf',
      pdf_too_complex: 'pdf_too_complex',
      password_protected: 'password_protected',
      xfa_form: 'unsupported_form',
      unembedded_font: 'unsupported_content',
      page_size: 'unsupported_content',
    };
    for (const [key, code] of Object.entries(codes)) {
      expect(canonicalRefusalUploadCode(key as CanonicalRefusalKey)).toBe(code);
    }
  });

  it('uses the fixed messages', () => {
    expect(CANONICAL_REFUSAL_MESSAGES.need_appearances).toBe(
      'This PDF form asks the viewer to redraw its fields, so it may not look the same when signed. Export a flattened PDF first.',
    );
    expect(CANONICAL_REFUSAL_MESSAGES.hidden_layers).toMatch(/^This PDF has hidden layers/);
    expect(CANONICAL_REFUSAL_MESSAGES.no_pages).toBe('PDF has no pages.');
  });
});

describe('parseLegacyCanonicalizeResult (a row with no copy, at its seal)', () => {
  const pdf = () => {
    const bytes = new Uint8Array(64);
    bytes.set(Buffer.from('%PDF-1.7\n', 'latin1'));
    return bytes;
  };
  const answer = (version: unknown, checksRevision: unknown = COPY_CHECKS_REVISION) => ({
    ok: true, bytes: pdf(), pageCount: 2, sealCost: { pages: 2, objects: 40, bytes: 1000 }, version, checksRevision,
  });

  it('takes a version 6 answer as the version 6 canonicalizer gave it', () => {
    expect(parseLegacyCanonicalizeResult(answer(COPY_CHECKS_VERSION))).toEqual({
      ok: true, bytes: pdf(), pageCount: 2, sealCost: { pages: 2, objects: 40, bytes: 1000 },
    });
    expect(parseLegacyCanonicalizeResult({ ...answer(COPY_CHECKS_VERSION), sealCost: { pages: 3, objects: 1, bytes: 1 } }))
      .toEqual({ ok: false, key: 'pdf_too_complex' });
  });

  it('stores nothing from a worker of another version', () => {
    for (const version of [CURRENT_CANONICAL_VERSION, undefined, 5]) {
      expect(() => parseLegacyCanonicalizeResult(answer(version))).toThrow(PdfWorkerError);
    }
  });

  it('stores nothing from a worker built with another revision of the version 6 checks', () => {
    // Its copy would be recorded as having passed this revision's checks.
    for (const revision of [COPY_CHECKS_REVISION - 1, COPY_CHECKS_REVISION + 1, null, String(COPY_CHECKS_REVISION)]) {
      expect(() => parseLegacyCanonicalizeResult(answer(COPY_CHECKS_VERSION, revision))).toThrow(PdfWorkerError);
    }
  });

  it('knows which refusals only the flattener makes', () => {
    expect([...FLATTENER_ONLY_REFUSALS].sort()).toEqual(['page_size', 'unembedded_font', 'xfa_form']);
  });
});
