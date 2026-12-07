import { describe, expect, it } from 'vitest';
import { envelopeForwardTemplate } from './templates';

describe('envelopeForwardTemplate — who shared the document', () => {
  const base = {
    recipientEmail: 'outsider@example.com',
    forwarderName: 'Bea Forwarder',
    documentTitle: 'Lease',
    viewUrl: 'https://sign.example.com/share/tok',
    note: 'Here is the signed lease.',
    expiresAt: new Date('2099-01-01T00:00:00Z'),
  };

  it('SECURITY: names the forwarder in the subject, the body and over the note, and the creator only as the original sender', () => {
    const mail = envelopeForwardTemplate({ ...base, originalSenderName: 'Ann Creator' });
    expect(mail.subject).toBe('Bea Forwarder shared a signed document: Lease');
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain('Bea Forwarder');
      expect(body).toMatch(/Note from (<\/?\w+>)?Bea Forwarder/);
      expect(body).toContain('Originally sent by Ann Creator.');
      // The creator's name appears in that one sentence and nowhere else.
      expect(body.split('Ann Creator').length - 1).toBe(1);
    }
  });

  it('says nothing about an original sender when the forwarder created the envelope', () => {
    const mail = envelopeForwardTemplate(base);
    expect(mail.text).not.toContain('Originally sent by');
    expect(mail.html).not.toContain('Originally sent by');
  });

  it('escapes the original sender\'s name in the HTML', () => {
    const mail = envelopeForwardTemplate({ ...base, originalSenderName: '<b>Ann</b>' });
    expect(mail.html).toContain('Originally sent by &lt;b&gt;Ann&lt;/b&gt;.');
  });
});
