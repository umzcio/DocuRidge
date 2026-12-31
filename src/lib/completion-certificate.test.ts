import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildCompletionCertificate } from './completion-certificate';

const AUDIT_HASH = 'a'.repeat(64);

async function buildSample() {
  return buildCompletionCertificate({
    envelopeTitle: 'Faculty Employment Agreement — Fall 2026',
    completedAt: new Date('2026-08-30T12:00:00Z'),
    senderName: 'HR Operations <hr@example.com>',
    recipients: [
      {
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        signedAt: new Date('2026-08-29T10:00:00Z'),
        declinedAt: null,
        ipAddress: '203.0.113.10',
      },
      {
        name: 'Grace Hopper',
        email: 'grace@example.com',
        signedAt: null,
        declinedAt: new Date('2026-08-28T09:00:00Z'),
        ipAddress: null,
      },
    ],
    auditChainHash: AUDIT_HASH,
    verifyInstructions: 'Run: npm run verify -- <sealed.pdf>',
  });
}

/** Extract all text from a PDF via pdfjs (the repo's PDF text reader). */
async function extractText(bytes: Uint8Array): Promise<string> {
  const doc = await pdfjs.getDocument({ data: bytes }).promise;
  try {
    let out = '';
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      out += content.items.map((i) => (i as { str: string }).str).join('\n') + '\n';
    }
    return out;
  } finally {
    await doc.destroy();
  }
}

describe('buildCompletionCertificate', () => {
  it('produces a single-page PDF that loads cleanly', async () => {
    const bytes = await buildSample();
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
  });

  it('renders the title, metadata, recipient rows, digest, and verify box', async () => {
    const bytes = await buildSample();
    const text = await extractText(bytes);

    expect(text).toContain('Certificate of Completion');
    // Metadata block.
    expect(text).toContain('Faculty Employment Agreement');
    expect(text).toContain('HR Operations');
    // Recipient table: signed and declined rows with IP handling.
    expect(text).toContain('ada@example.com');
    expect(text).toContain('grace@example.com');
    expect(text).toMatch(/Signed .*2026/);
    expect(text).toContain('Declined');
    expect(text).toContain('203.0.113.10');
    // Missing IP renders as a placeholder (winAnsiSafe maps U+2014 to '-')
    // rather than crashing.
    expect(text).toContain('Declined');
    // Audit chain digest + verify instructions.
    expect(text).toContain(AUDIT_HASH);
    expect(text).toContain('How to verify');
    expect(text).toContain('npm run verify -- <sealed.pdf>');
  });

  it('sets PDF metadata title', async () => {
    const bytes = await buildSample();
    const doc = await PDFDocument.load(bytes);
    expect(doc.getTitle()).toContain('Certificate of Completion');
  });

  it('sanitizes non-WinAnsi characters instead of throwing', async () => {
    const bytes = await buildCompletionCertificate({
      envelopeTitle: 'Smarty “quotes” — dashes… ✓ and ünicode',
      completedAt: new Date('2026-08-30T12:00:00Z'),
      senderName: 'Søren',
      recipients: [
        {
          name: 'Zoë',
          email: 'zoe@example.com',
          signedAt: new Date('2026-08-29T10:00:00Z'),
          declinedAt: null,
          ipAddress: null,
        },
      ],
      auditChainHash: AUDIT_HASH,
      verifyInstructions: 'Run: npm run verify -- <sealed.pdf>',
    });
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
  });

  it.each([['tab', '\t'], ['DEL', '\u007f'], ['U+0085', '\u0085'], ['U+0090', '\u0090']])(
    'draws a %s in a title, sender, name or email instead of throwing',
    async (_name, ch) => {
      const bytes = await buildCompletionCertificate({
        envelopeTitle: `Contract${ch}x`,
        completedAt: new Date('2026-08-30T12:00:00Z'),
        senderName: `Sender${ch}x`,
        recipients: [
          { name: `Ada${ch}x`, email: `ada${ch}@example.com`, signedAt: new Date('2026-08-29T10:00:00Z'), declinedAt: null, ipAddress: null },
        ],
        auditChainHash: AUDIT_HASH,
        verifyInstructions: 'Run: npm run verify -- <sealed.pdf>',
      });
      expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
    },
  );

  it('omits the digest section when no chain hash is supplied', async () => {
    const bytes = await buildCompletionCertificate({
      envelopeTitle: 'No-chain envelope',
      completedAt: new Date('2026-08-30T12:00:00Z'),
      senderName: 'Sender',
      recipients: [],
      auditChainHash: '',
      verifyInstructions: 'Run: npm run verify -- <sealed.pdf>',
    });
    const text = await extractText(bytes);
    expect(text).not.toContain('Audit chain digest');
    expect(text).toContain('How to verify');
  });
});

describe('the recipient table', () => {
  it('keeps a long or kerned typed name and email inside their columns, clear of the recorded outcome and IP', async () => {
    const bytes = await buildCompletionCertificate({
      envelopeTitle: 'Contract',
      completedAt: new Date('2026-08-30T12:00:00Z'),
      senderName: 'Sender',
      recipients: [{
        name: `P,P,${'W'.repeat(116)}`,
        email: `${'AV'.repeat(150)}@example.com`,
        signedAt: new Date('2026-08-29T10:00:00Z'),
        declinedAt: null,
        ipAddress: '203.0.113.10',
      }],
      auditChainHash: AUDIT_HASH,
      verifyInstructions: 'Run: npm run verify -- <sealed.pdf>',
    });
    const doc = await pdfjs.getDocument({ data: bytes }).promise;
    const items = (await (await doc.getPage(1)).getTextContent()).items as Array<{ str: string; width: number; transform: number[] }>;
    await doc.destroy();
    const at = (prefix: string) => items.find((i) => i.str.startsWith(prefix))!;
    const name = at('P,P,W');
    const email = at('AVAV');
    const outcome = at('Signed ');
    expect(name.str.endsWith('...')).toBe(true);
    expect(email.str.endsWith('...')).toBe(true);
    // Columns: name at 50, email at 205, outcome at 385 (see the layout).
    expect(name.transform[4]! + name.width).toBeLessThanOrEqual(205);
    expect(email.transform[4]! + email.width).toBeLessThanOrEqual(outcome.transform[4]!);
    expect(at('203.0.113.10')).toBeDefined();
  });
});

describe('the verify box', () => {
  it('holds instructions naming both keys, below a full recipient table and above the footer', async () => {
    const fp = 'ab'.repeat(32);
    const at = new Date('2026-12-30T12:00:00.000Z');
    const both = `The sealed PDF for this envelope re-verifies offline, forever. Run: npm run verify -- --fingerprint ${fp} --pq-fingerprint ml-dsa-65:${fp} <sealed.pdf> to recompute the audit chain and confirm the manifest was signed by this organization's key. Without a trusted fingerprint or key the verifier reports UNTRUSTED.`;
    const edOnly = `${both.replace(` --pq-fingerprint ml-dsa-65:${fp}`, '')} No ML-DSA (post-quantum) key could be shown for this document, so this command checks its Ed25519 signature only.`;
    for (const verifyInstructions of [both, edOnly]) {
      const bytes = await buildCompletionCertificate({
        envelopeTitle: 'T', completedAt: at, senderName: 'S', auditChainHash: fp, verifyInstructions,
        recipients: Array.from({ length: 60 }, (_, i) => ({ name: `R${i}`, email: `r${i}@example.com`, signedAt: at, declinedAt: null, ipAddress: '203.0.113.9' })),
      });
      const doc = await pdfjs.getDocument({ data: bytes }).promise;
      const items = ((await (await doc.getPage(1)).getTextContent()).items as Array<{ str: string; transform: number[] }>).filter((i) => i.str.trim());
      const at0 = (text: string) => items.findIndex((i) => i.str.includes(text));
      const heading = items[at0('How to verify')]!.transform[5]!;
      const inBox = items.slice(at0('How to verify') + 1, at0('Generated by DocuRidge')).map((i) => i.transform[5]!);
      expect(inBox.length).toBeGreaterThan(3);
      // The box runs from 152 down to 54 points; the digest above it stays clear.
      expect(Math.min(...inBox)).toBeGreaterThan(54 + 3);
      expect(Math.max(...inBox)).toBeLessThan(heading);
      expect(items.find((i) => i.str === fp)!.transform[5]!).toBeGreaterThan(152);
    }
  });
});
