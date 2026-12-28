import path from 'path';
import sharp from 'sharp';
import { IMAGE_PRESETS } from '../types';
import type { PDFDocumentProxy, PDFLoadingTask } from '../types/pdfjs';
import { composePageText, composeDocumentText } from './pdf-text-layout';
import { positiveIntOr } from '../utils/semaphore';

/**
 * Reading a PDF: its text, and pictures of the pages that need them. Apart from
 * processing-pipeline because it runs in a child process (pdf-reader), which
 * should not load Magika's TensorFlow as well.
 */

interface PdfLoadParams {
  data: Uint8Array;
  disableWorker: boolean;
  standardFontDataUrl?: string;
  cMapUrl?: string;
  cMapPacked?: boolean;
}

/**
 * pdf.js's bundled font and CMap data, as directory paths (pdf.js reads them
 * from disk in Node). Without them the standard 14 fonts and CJK text fail to
 * load: rendering drops the text and extraction logs a warning per font.
 */
function pdfjsAssetPaths(): Pick<PdfLoadParams, 'standardFontDataUrl' | 'cMapUrl' | 'cMapPacked'> {
  const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
  return {
    standardFontDataUrl: `${path.join(root, 'standard_fonts')}${path.sep}`,
    cMapUrl: `${path.join(root, 'cmaps')}${path.sep}`,
    cMapPacked: true,
  };
}

// The legacy build is pdf.js's Node build: it polyfills Path2D, DOMMatrix and
// ImageData from @napi-rs/canvas, which page rendering needs (text is drawn
// through Path2D). The modern build assumes a browser.
const pdfjs = () => import('pdfjs-dist/legacy/build/pdf.mjs');

async function loadPdf(bytes: Buffer): Promise<PDFDocumentProxy> {
  const pdfjsLib = await pdfjs();
  const getDocument = pdfjsLib.getDocument as unknown as (params: PdfLoadParams) => PDFLoadingTask;
  return getDocument({
    data: new Uint8Array(bytes),
    disableWorker: true,
    ...pdfjsAssetPaths(),
  }).promise;
}

export interface PdfContent {
  text: string;
  pageCount: number;
  /** 1-based pages whose text layer is under LOW_TEXT_CHARS_PER_PAGE: scans, figures, blanks. */
  lowTextPageNumbers: number[];
}

/**
 * Open a PDF once for everything done with it (text, then maybe rendering) and
 * release it after. Loading copies and parses the whole file, which for a large
 * scan is the expensive part to repeat.
 */
export async function withPdf<T>(bytes: Buffer, work: (pdf: PDFDocumentProxy) => Promise<T>): Promise<T> {
  const pdf = await loadPdf(bytes);
  try {
    return await work(pdf);
  } finally {
    await pdf.destroy().catch(() => {});
  }
}

/** The PDF's text layer, its page count, and which pages have almost no text. */
export async function extractPdfContent(pdf: PDFDocumentProxy): Promise<PdfContent> {
  const parts: string[] = [];
  const lowTextPageNumbers: number[] = [];
  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const pageText = composePageText(textContent.items);
    if (nonWhitespaceLength(pageText) < LOW_TEXT_CHARS_PER_PAGE) lowTextPageNumbers.push(pageNum);
    parts.push(pageText);
  }
  return { text: composeDocumentText(parts).replace(/\0/g, '').trim(), pageCount: pdf.numPages, lowTextPageNumbers };
}

/**
 * Below this many non-whitespace characters, a page's text layer is not its
 * content: a scan with a page number or a stamp, or no text at all.
 */
export const LOW_TEXT_CHARS_PER_PAGE = 32;

const nonWhitespaceLength = (value: string): number => value.replace(/\s+/g, '').length;

/**
 * Whether a PDF has no real text layer — a scan — so it is marked `visual`.
 * Averaged over the file on purpose: a document whose text layer stands for it
 * (a report with blank separator pages, a bundle of typed index pages and
 * scanned exhibits) stays a `completed` text document, and only its low-text
 * pages that paint an image are rendered (pdfPagesPaintingImages), so text
 * readers never lose its text.
 */
export function isScanLikePdf({ text, pageCount }: Pick<PdfContent, 'text' | 'pageCount'>): boolean {
  return nonWhitespaceLength(text) < LOW_TEXT_CHARS_PER_PAGE * Math.max(pageCount, 1);
}

/** A scan's pages to render: its leading pages, up to `maxPages`. */
export function leadingPdfPages(pageCount: number, maxPages: number): number[] {
  return Array.from({ length: Math.min(maxPages, pageCount) }, (_, i) => i + 1);
}

/** pdf.js operators that paint a raster image (a scan, a photo, a bitmap figure). */
const IMAGE_PAINT_OPS = [
  'paintImageXObject',
  'paintInlineImageXObject',
  'paintInlineImageXObjectGroup',
  'paintImageXObjectRepeat',
  'paintImageMaskXObject',
  'paintImageMaskXObjectGroup',
  'paintImageMaskXObjectRepeat',
  'paintSolidColorImageMask',
] as const;

/**
 * Of `candidates`, the pages whose content paints a raster image, in order, up
 * to `limit`. Read from pdf.js's operator list, which parses the page's content
 * stream without decoding the images. A text document's low-text pages are
 * rendered only when they pass this: a blank separator, a text-only cover or an
 * empty page has nothing a picture would add.
 */
export async function pdfPagesPaintingImages(pdf: PDFDocumentProxy, candidates: number[], limit: number): Promise<number[]> {
  const { OPS } = (await pdfjs()) as unknown as { OPS: Record<string, number> };
  const imageOps = new Set(IMAGE_PAINT_OPS.map((name) => OPS[name]));
  const found: number[] = [];
  for (const pageNumber of candidates) {
    if (found.length >= limit) break;
    if (pageNumber < 1 || pageNumber > pdf.numPages) continue;
    const page = await pdf.getPage(pageNumber);
    try {
      const { fnArray } = await page.getOperatorList();
      if (fnArray.some((op) => imageOps.has(op))) found.push(pageNumber);
    } catch {
      // A page whose content can't be parsed is not offered as an image.
    } finally {
      page.cleanup();
    }
  }
  return found;
}

/** Cache preset name for a rasterized PDF page (1-based). Served by /cache/:hash/:preset. */
export function pdfPagePreset(pageNumber: number): string {
  return `pdf-page-${pageNumber}`;
}

/**
 * Most pages of one PDF that are rasterized. Rendering is the slow part of
 * processing a scan, and each page is one cache object.
 */
export const DEFAULT_MAX_RASTERIZED_PDF_PAGES = 50;

export function resolveMaxRasterizedPdfPages(env: Record<string, string | undefined> = process.env): number {
  return positiveIntOr(env.PDF_RASTER_MAX_PAGES, DEFAULT_MAX_RASTERIZED_PDF_PAGES);
}

/** Lets queued timers and I/O run (the /cache route read_page uses) between pages. */
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export interface RasterizedPdfPage {
  pageNumber: number;
  buffer: Buffer;
  mimeType: 'image/jpeg';
}

export interface RasterizePdfResult {
  /** Pages rendered and handed to onPage, in order. */
  rendered: number[];
}

/**
 * Render the listed pages to JPEG, each fitted inside the ai-vision preset's
 * 2048px budget on its long side and encoded at its quality, and hand each to
 * `onPage` as soon as it is ready, so only one page is held at a time. A page
 * past the end or one that fails to render is skipped; an `onPage` failure
 * stops the run.
 */
export async function rasterizePdfPages(
  pdf: PDFDocumentProxy,
  options: { pages: number[]; onPage: (page: RasterizedPdfPage) => Promise<void> },
): Promise<RasterizePdfResult> {
  const budget = IMAGE_PRESETS['ai-vision'];
  const rendered: number[] = [];
  for (const pageNumber of options.pages) {
    if (pageNumber < 1 || pageNumber > pdf.numPages) continue;
    let buffer: Buffer;
    try {
      buffer = await renderPdfPage(pdf, pageNumber, budget.maxWidth, budget.quality);
    } catch {
      // One unrenderable page (a broken image stream) must not cost the rest.
      continue;
    }
    await options.onPage({ pageNumber, buffer, mimeType: 'image/jpeg' });
    rendered.push(pageNumber);
    await yieldToEventLoop();
  }
  return { rendered };
}

async function renderPdfPage(pdf: PDFDocumentProxy, pageNumber: number, maxSide: number, quality: number): Promise<Buffer> {
  const page = await pdf.getPage(pageNumber);
  try {
    const base = page.getViewport({ scale: 1 });
    // Fitting the viewport, not resizing afterwards, keeps the long side within budget.
    const viewport = page.getViewport({ scale: Math.min(maxSide / base.width, maxSide / base.height) });
    const width = Math.max(1, Math.floor(viewport.width));
    const height = Math.max(1, Math.floor(viewport.height));
    const target = pdf.canvasFactory.create(width, height);
    try {
      await page.render({ canvasContext: target.context, viewport }).promise;
      // Raw pixels straight into sharp: no PNG encode and decode per page.
      return await sharp(target.canvas.data(), { raw: { width, height, channels: 4 } })
        // A page is white paper, whatever the canvas left transparent.
        .flatten({ background: '#ffffff' })
        // Plain progressive JPEG: mozjpeg is several times slower for ~20% smaller
        // files, and these renders are cache presets, not user-facing images.
        .jpeg({ quality, progressive: true })
        .toBuffer();
    } finally {
      pdf.canvasFactory.destroy(target);
    }
  } finally {
    page.cleanup();
  }
}

export interface PdfText {
  text: string;
  pageCount: number;
  /** No real text layer, so the page is shown as pictures (isScanLikePdf). */
  scan: boolean;
}

export interface ReadPdfOptions {
  /** Most pages to render. */
  maxPages: number;
  /** Called once, before any page is rendered: what a caller keeps if rendering goes wrong. */
  onText: (text: PdfText) => void;
  /** Called with each page as soon as it is rendered, one at a time. */
  onPage: (page: RasterizedPdfPage) => Promise<void>;
}

/** One pass over a PDF: its text, then pictures of the pages that need them. */
export async function readPdf(bytes: Buffer, { maxPages, onText, onPage }: ReadPdfOptions): Promise<void> {
  await withPdf(bytes, async (pdf) => {
    const content = await extractPdfContent(pdf);
    const { text, pageCount } = content;
    const scan = isScanLikePdf(content);
    onText({ text, pageCount, scan });
    // A scan renders its leading pages. A text document renders only low-text
    // pages that paint an image (a scanned exhibit, a photo), not its blank
    // separators or text-only covers.
    const pages = scan
      ? leadingPdfPages(pageCount, maxPages)
      : await pdfPagesPaintingImages(pdf, content.lowTextPageNumbers, maxPages);
    if (pages.length > 0) await rasterizePdfPages(pdf, { pages, onPage });
  });
}
