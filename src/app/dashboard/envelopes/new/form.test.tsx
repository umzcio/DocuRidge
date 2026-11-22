// @vitest-environment happy-dom
import React, { act, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The builder must show and count the server's canonical copy of each upload
// (previewDocumentAction), never the local file. The copy is flattened
// (pictures of the pages), so what needs text reads the upload: anchor tags,
// the text hints of field suggestions, and page edits.

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  /** Every buffer handed to pdf.js, decoded as latin1. */
  opened: [] as string[],
  scanned: [] as string[],
  editorProps: [] as Array<{ file: File; onApply: (file: File, pages: unknown[]) => Promise<void> }>,
  suggestionProps: [] as Array<{ file: File; textFile?: File; onAddSigner: (name: string, email: string) => string }>,
  toastError: vi.fn(),
}));

vi.mock('./actions', () => ({ createAndSendEnvelopeAction: vi.fn(), previewDocumentAction: mocks.preview }));
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: ({ data }: { data: ArrayBuffer }) => {
    mocks.opened.push(Buffer.from(data).toString('latin1'));
    const page = { getViewport: () => ({ width: 100, height: 100 }), render: () => ({ promise: Promise.resolve() }) };
    return { promise: Promise.resolve({ numPages: 1, getPage: async () => page, destroy: async () => {} }) };
  },
}));
vi.mock('@/lib/pdf/anchor-tags', () => ({
  scanAnchorTags: async (buf: ArrayBuffer) => {
    mocks.scanned.push(Buffer.from(buf).toString('latin1'));
    return { pageCount: 1, matches: [{ page: 1, type: 'SIGNATURE', recipientOrder: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.06, marker: '{{sig:1}}' }] };
  },
}));
// next/dynamic: load the (mocked) module and render it.
vi.mock('next/dynamic', () => ({
  default: (load: () => Promise<React.ComponentType<Record<string, unknown>>>) => {
    const Lazy = React.lazy(async () => ({ default: await load() }));
    return function Dynamic(props: Record<string, unknown>) {
      return <Suspense fallback={null}><Lazy {...props} /></Suspense>;
    };
  },
}));
vi.mock('@/components/pdf/pdf-editor', () => ({
  PdfEditor: (props: (typeof mocks.editorProps)[number]) => { mocks.editorProps.push(props); return null; },
}));
vi.mock('@/components/pdf/field-suggestions-dialog', () => ({
  FieldSuggestionsDialog: (props: (typeof mocks.suggestionProps)[number]) => { mocks.suggestionProps.push(props); return null; },
}));

import { NewEnvelopeForm, REVIEW_TIMEOUT_MS } from './form';

// form.tsx uses the classic JSX runtime without importing React.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React });
const host = document.createElement('div');
document.body.appendChild(host);
let root = createRoot(host);

const SHA = 'c'.repeat(64);
const canonicalFor = (text: string) => ({ ok: true, canonical: new Uint8Array(Buffer.from(text, 'latin1')), sha256: SHA, pageCount: 1 });
const text = async (file: File) => Buffer.from(await file.arrayBuffer()).toString('latin1');

function button(name: string | RegExp) {
  const el = [...document.querySelectorAll('button')].find(b => (typeof name === 'string' ? b.textContent?.trim() === name : name.test(b.textContent ?? '') || name.test(b.getAttribute('aria-label') ?? '')));
  if (!el) throw new Error(`Missing button: ${name}`);
  return el;
}
async function settle() { for (let i = 0; i < 10; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); }); }
async function addFile(file: File) {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Add PDF documents"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  await settle();
}

beforeEach(() => {
  mocks.preview.mockReset();
  mocks.toastError.mockReset();
  mocks.opened.length = 0; mocks.scanned.length = 0; mocks.editorProps.length = 0; mocks.suggestionProps.length = 0;
});
afterEach(async () => { await act(() => root.unmount()); root = createRoot(host); });

describe('the envelope builder and the canonical copy', () => {
  it('asks the server for the canonical copy when a file is added and renders from it; edits, tags and text hints read the upload', async () => {
    mocks.preview.mockResolvedValue(canonicalFor('%PDF-CANONICAL'));
    await act(async () => root.render(<NewEnvelopeForm />));
    await addFile(new File(['%PDF-ORIGINAL'], 'contract.pdf', { type: 'application/pdf' }));

    // The upload went to the server as it is.
    expect(mocks.preview).toHaveBeenCalledOnce();
    const sent = (mocks.preview.mock.calls[0]![0] as FormData).get('document') as File;
    expect(await text(sent)).toBe('%PDF-ORIGINAL');
    expect(document.body.textContent).toContain('1 page ·');
    // The page count is the server's: the original was never opened.
    expect(mocks.opened).toEqual([]);

    // The submitted descriptor carries the reviewed copy's sha256.
    const documents = JSON.parse(document.querySelector<HTMLInputElement>('input[name=documents]')!.value);
    expect(documents).toEqual([expect.objectContaining({ filename: 'contract.pdf', pageCount: 1, canonicalSha256: SHA })]);

    // Page edits apply to the upload, and the server flattens the result.
    await act(async () => button('Edit PDF').click());
    await settle();
    expect(await text(mocks.editorProps.at(-1)!.file)).toBe('%PDF-ORIGINAL');

    await act(async () => button(/Continue to prepare/).click());
    await settle();
    // Every page is drawn from the canonical copy.
    expect(mocks.opened.length).toBeGreaterThan(0);
    expect(new Set(mocks.opened)).toEqual(new Set(['%PDF-CANONICAL']));

    await act(async () => button('AI: Suggest fields').click());
    await settle();
    const suggestions = mocks.suggestionProps.at(-1)!;
    // The page images are the copy's; the text hints are the upload's.
    expect(await text(suggestions.file)).toBe('%PDF-CANONICAL');
    expect(await text(suggestions.textFile!)).toBe('%PDF-ORIGINAL');

    // Anchor tags are text: read from the upload.
    await act(async () => { suggestions.onAddSigner('Alice', 'alice@example.com'); });
    await act(async () => button(/Auto-detect anchor tags/).click());
    await settle();
    expect(mocks.scanned).toEqual(['%PDF-ORIGINAL']);
  });

  it('applies an edit by asking for the edited file\'s canonical copy and submitting its sha256', async () => {
    mocks.preview.mockResolvedValueOnce(canonicalFor('%PDF-CANONICAL'));
    await act(async () => root.render(<NewEnvelopeForm />));
    await addFile(new File(['%PDF-ORIGINAL'], 'contract.pdf', { type: 'application/pdf' }));
    await act(async () => button('Edit PDF').click());
    await settle();

    mocks.preview.mockResolvedValueOnce({ ok: true, canonical: new Uint8Array(Buffer.from('%PDF-EDITED-CANONICAL')), sha256: 'e'.repeat(64), pageCount: 1 });
    await act(async () => mocks.editorProps.at(-1)!.onApply(new File(['%PDF-EDITED'], 'contract.pdf'), [{ sourcePage: 1, rotation: 90 }]));
    await settle();

    expect(await text((mocks.preview.mock.calls[1]![0] as FormData).get('document') as File)).toBe('%PDF-EDITED');
    const documents = JSON.parse(document.querySelector<HTMLInputElement>('input[name=documents]')!.value);
    expect(documents).toEqual([expect.objectContaining({ canonicalSha256: 'e'.repeat(64) })]);
    // The next edit starts from the edited upload.
    await act(async () => button('Edit PDF').click());
    await settle();
    expect(await text(mocks.editorProps.at(-1)!.file)).toBe('%PDF-EDITED');
  });

  it('shows the server\'s refusal as soon as the file is added, and keeps the file out', async () => {
    mocks.preview.mockResolvedValue({ ok: false, error: 'File does not look like a PDF.' });
    await act(async () => root.render(<NewEnvelopeForm />));
    await addFile(new File(['not a pdf'], 'notes.pdf', { type: 'application/pdf' }));

    expect(mocks.toastError).toHaveBeenCalledWith('notes.pdf: File does not look like a PDF.');
    expect(document.querySelector('input[name=documents]')!.getAttribute('value')).toBe('[]');
    expect(document.body.textContent).not.toContain('Continue to prepare');
  });

  it('keeps Continue disabled while a file is still being prepared', async () => {
    let finish!: (value: unknown) => void;
    mocks.preview.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await act(async () => root.render(<NewEnvelopeForm />));
    await addFile(new File(['%PDF-ORIGINAL'], 'contract.pdf', { type: 'application/pdf' }));

    expect(document.body.textContent).toContain('Preparing the copy recipients will see');
    expect(button(/Continue to prepare/).disabled).toBe(true);
    await act(async () => { finish(canonicalFor('%PDF-CANONICAL')); });
    await settle();
    expect(document.body.textContent).not.toContain('Preparing the copy recipients will see');
    expect(button(/Continue to prepare/).disabled).toBe(false);
  });

  it('gives up on a copy the server never answers, so the builder is not left waiting', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.preview.mockReturnValueOnce(new Promise(() => {}));
      await act(async () => root.render(<NewEnvelopeForm />));
      await addFile(new File(['%PDF-HANGS'], 'hangs.pdf', { type: 'application/pdf' }));
      expect(document.body.textContent).toContain('Preparing the copy recipients will see');

      await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_TIMEOUT_MS + 1); });
      await settle();
      expect(mocks.toastError).toHaveBeenCalledWith('hangs.pdf: Checking this PDF took too long. Add it again in a minute.');
      expect(document.body.textContent).not.toContain('Preparing the copy recipients will see');

      // The next file is not stuck behind it.
      mocks.preview.mockResolvedValueOnce(canonicalFor('%PDF-CANONICAL'));
      await addFile(new File(['%PDF-ORIGINAL'], 'contract.pdf', { type: 'application/pdf' }));
      expect(button(/Continue to prepare/).disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Save and Send disabled while a document\'s copy is still being prepared', async () => {
    mocks.preview.mockResolvedValueOnce(canonicalFor('%PDF-CANONICAL'));
    await act(async () => root.render(<NewEnvelopeForm />));
    await addFile(new File(['%PDF-ORIGINAL'], 'contract.pdf', { type: 'application/pdf' }));
    await act(async () => button('Edit PDF').click());
    await settle();
    const apply = mocks.editorProps.at(-1)!.onApply;
    await act(async () => button(/Continue to prepare/).click());
    await settle();
    expect(button(/Send for signature/).disabled).toBe(false);
    expect(button(/Save draft/).disabled).toBe(false);

    // An edit's copy is requested from the server and not answered yet.
    let finish!: (value: unknown) => void;
    mocks.preview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    let applied!: Promise<void>;
    await act(async () => { applied = apply(new File(['%PDF-EDITED'], 'contract.pdf'), [{ sourcePage: 1, rotation: 90 }]); });
    await settle();
    expect(button(/Send for signature/).disabled).toBe(true);
    expect(button(/Save draft/).disabled).toBe(true);

    await act(async () => { finish(canonicalFor('%PDF-EDITED-CANONICAL')); await applied; });
    await settle();
    expect(button(/Send for signature/).disabled).toBe(false);
    expect(button(/Save draft/).disabled).toBe(false);
  });
});
