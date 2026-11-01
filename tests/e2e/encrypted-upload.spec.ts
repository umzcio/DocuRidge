import { test, expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { builderUploadAndContinue, builderAddRecipient, builderPlaceSignature, builderSend, waitForMailLink, toTestUrl, recipientTypedSign } from './helpers';

// PDFs that open without a password but are encrypted (owner password only),
// with their objects inside object streams: the upload is decrypted first and
// the decrypted copy is what gets checked and canonicalized.
const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', name));

test.beforeEach(async ({ page }) => {
  await page.goto('login');
  await page.getByLabel('Email', { exact: true }).fill('admin@example.com');
  await page.getByLabel('Password', { exact: true }).fill('CorrectHorseBatteryStaple-2026');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
});

for (const name of ['encrypted-aes128.pdf', 'encrypted-rc4.pdf']) {
  test(`an owner-password ${name} is prepared for review`, async ({ page }) => {
    await builderUploadAndContinue(page, { title: `Encrypted ${Date.now()}`, files: [{ name, mimeType: 'application/pdf', buffer: fixture(name) }] });
    await expect(page.getByRole('region', { name: 'Document preparation' }).getByRole('alert')).toHaveCount(0);
  });
}

test('an owner-password AES-256 PDF can be sent, signed and sealed', async ({ page, browser }) => {
  const email = `encrypted-${Date.now()}@example.com`;
  await builderUploadAndContinue(page, { title: `Encrypted Send ${Date.now()}`, files: [{ name: 'encrypted-aes256.pdf', mimeType: 'application/pdf', buffer: fixture('encrypted-aes256.pdf') }] });
  await builderAddRecipient(page, 'Encrypted Signer', email);
  await builderPlaceSignature(page);
  await builderSend(page);
  const link = await waitForMailLink(email, /\/sign\//);
  expect(link).not.toBeNull();
  const context = await browser.newContext();
  try {
    const signer = await context.newPage();
    await signer.goto(toTestUrl(link!));
    await recipientTypedSign(signer, 'Encrypted Signer');
  } finally { await context.close(); }
  await page.reload();
  const download = page.getByRole('link', { name: /download/i }).first();
  await expect(download).toBeVisible();
  const downloaded = page.waitForEvent('download');
  await download.click();
  const sealed = await PDFDocument.load(readFileSync((await (await downloaded).path())!));
  expect(sealed.isEncrypted).toBe(false);
  expect(sealed.getPageCount()).toBeGreaterThanOrEqual(2);
});
