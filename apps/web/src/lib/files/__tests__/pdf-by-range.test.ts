// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

import { PDF_BY_RANGE_OPTIONS, PdfTooLargeError, openPdf } from '../pdf-by-range';

const MIB = 1024 * 1024;
const PAGES = 3;

/** A real PDF with `gap` bytes before each page and before its contents. */
function buildPdf(gap: number): Uint8Array {
  const parts: string[] = [];
  const offsets: number[] = [];
  let at = 0;
  const add = (text: string) => { parts.push(text); at += text.length; };
  const object = (n: number, body: string) => { offsets[n] = at; add(`${n} 0 obj\n${body}\nendobj\n`); };
  // As a scan holds its images: a stream nobody asks for yet.
  const filler = (n: number) => object(n, `<</Length ${gap}>>stream\n${'x'.repeat(gap)}\nendstream`);
  add('%PDF-1.4\n');
  object(1, '<</Type/Catalog/Pages 2 0 R>>');
  object(2, `<</Type/Pages/Kids[${Array.from({ length: PAGES }, (_, i) => `${3 + i * 2} 0 R`).join(' ')}]/Count ${PAGES}>>`);
  for (let i = 0; i < PAGES; i++) {
    const text = `BT /F1 24 Tf 72 700 Td (Page number ${i + 1}) Tj ET`;
    filler(3 + (PAGES + i) * 2);
    object(3 + i * 2, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${4 + i * 2} 0 R/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>>>`);
    filler(4 + (PAGES + i) * 2);
    object(4 + i * 2, `<</Length ${text.length}>>stream\n${text}\nendstream`);
  }
  const xref = at;
  const count = 3 + PAGES * 4;
  add(`xref\n0 ${count}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${count}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
  return new TextEncoder().encode(parts.join(''));
}

/** Storage: signed URLs that can be made to expire, and the bytes sent. */
function storage(bytes: Uint8Array, { ranges = 'yes' as 'yes' | 'ignored' | 'blocked' } = {}) {
  const state = { signed: 0, valid: 0, sent: 0, down: false };
  fetchWithAuth.mockImplementation(async () => {
    state.signed++;
    state.valid = state.signed;
    return Response.json({ url: `https://storage.test/${state.signed}` });
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('Range');
    if (state.down || (range && ranges === 'blocked')) throw new TypeError('Failed to fetch');
    if (Number(url.split('/').pop()) !== state.valid) return new Response('expired', { status: 403 });
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(range && ranges === 'yes' ? range : '') ?? [];
    const body = from === undefined ? bytes : bytes.slice(Number(from), Number(to) + 1);
    state.sent += body.length;
    return new Response(new Uint8Array(body), {
      status: from === undefined ? 200 : 206,
      headers: from === undefined ? {} : { 'Content-Range': `bytes ${from}-${to}/${bytes.length}` },
    });
  }));
  return state;
}

const onError = vi.fn();
const open = (fileSize: number | undefined) =>
  openPdf('file-1', { fileSize, Transport: pdfjs.PDFDataRangeTransport, onError, retryDelayMs: 1 });

const rangeOf = (file: Awaited<ReturnType<typeof openPdf>>['file']) => {
  if (!('range' in file)) throw new Error('expected a PDF read by range');
  return file.range;
};

const readPage = async (pdf: pdfjs.PDFDocumentProxy, n: number) => {
  const { items } = await (await pdf.getPage(n)).getTextContent();
  return items.map((item) => ('str' in item ? item.str : '')).join('');
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('openPdf', () => {
  it('fetches only what pdf.js needs of a large PDF, and a new URL when the old one expires', async () => {
    const bytes = buildPdf(6 * MIB);
    const state = storage(bytes);
    // The size a page records is rounded; storage says the real length.
    const { file } = await open(bytes.length - 3);
    const pdf = await pdfjs.getDocument({ range: rangeOf(file), ...PDF_BY_RANGE_OPTIONS }).promise;
    expect(pdf.numPages).toBe(PAGES);
    expect(await readPage(pdf, 1)).toBe('Page number 1');
    expect(state.signed).toBe(1);

    state.valid = -1;
    expect(await readPage(pdf, 2)).toBe('Page number 2');
    expect(state.signed).toBe(2);
    expect(state.sent).toBeLessThan(4 * MIB);
    expect(onError).not.toHaveBeenCalled();
    await pdf.destroy();
  });

  it('says so when a range cannot be had, since pdf.js would wait for it forever', async () => {
    const bytes = buildPdf(6 * MIB);
    const state = storage(bytes);
    const { file } = await open(bytes.length);
    state.down = true;
    rangeOf(file).requestDataRange(5 * MIB, 6 * MIB);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
  });

  it('is silent about ranges still on their way when the PDF is closed', async () => {
    const bytes = buildPdf(6 * MIB);
    const state = storage(bytes);
    const { file, close } = await open(bytes.length);
    state.down = true;
    rangeOf(file).requestDataRange(5 * MIB, 6 * MIB);
    close();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onError).not.toHaveBeenCalled();
  });

  it('loads a small PDF whole', async () => {
    const bytes = buildPdf(10);
    storage(bytes);
    const { file } = await open(bytes.length);
    expect(new Uint8Array(file as ArrayBuffer)).toEqual(bytes);
  });

  it.each(['ignored', 'blocked'] as const)('loads a PDF whole when it fits and ranges are %s', async (ranges) => {
    const bytes = buildPdf(5 * MIB);
    storage(bytes, { ranges });
    expect(((await open(bytes.length)).file as ArrayBuffer).byteLength).toBe(bytes.length);
  });

  it('refuses one that does not fit and cannot be read in ranges', async () => {
    storage(buildPdf(10), { ranges: 'blocked' });
    await expect(open(5 * 1024 * MIB)).rejects.toBeInstanceOf(PdfTooLargeError);
  });

  it('asks once when the app refuses access', async () => {
    fetchWithAuth.mockResolvedValue(new Response(null, { status: 403 }));
    await expect(open(5 * 1024 * MIB)).rejects.toThrow('do not have access');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });
});
