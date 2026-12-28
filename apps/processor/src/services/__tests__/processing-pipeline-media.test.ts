import { describe, it, expect } from 'vitest';
import sharp from 'sharp';

import {
  generateImageVariants,
  extractTextContent,
} from '../processing-pipeline';
import { extractPdfContent, withPdf } from '../pdf-pipeline';
import { buildDocx } from './build-docx';

const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n' +
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n' +
    'xref\n0 4\n0000000000 65535 f \n' +
    '0000000010 00000 n \n0000000060 00000 n \n0000000110 00000 n \n' +
    'trailer<</Size 4/Root 1 0 R>>\nstartxref\n180\n%%EOF\n',
  'binary',
);

// A real 300x300 image (above the thumbnail/preset width caps) so the resize
// branch is exercised and sharp has real pixels to work with.
async function make300pxPng(): Promise<Buffer> {
  return sharp({
    create: { width: 300, height: 300, channels: 3, background: { r: 120, g: 80, b: 200 } },
  }).png().toBuffer();
}

describe('generateImageVariants', () => {
  it('produces a buffer for each standard preset from real image bytes', async () => {
    const variants = await generateImageVariants(await make300pxPng());
    for (const preset of ['ai-chat', 'ai-vision', 'thumbnail', 'preview']) {
      expect(Buffer.isBuffer(variants[preset].buffer)).toBe(true);
      expect(variants[preset].buffer.length).toBeGreaterThan(0);
    }
  }, 30_000);

  it('reports each variant MIME type matching its encoded format', async () => {
    const variants = await generateImageVariants(await make300pxPng());
    expect(variants.thumbnail.mimeType).toBe('image/webp');
    expect(variants['ai-chat'].mimeType).toBe('image/jpeg');
    const thumbMeta = await sharp(variants.thumbnail.buffer).metadata();
    expect(thumbMeta.format).toBe('webp');
    expect(thumbMeta.width).toBeLessThanOrEqual(200);
  }, 30_000);
});

describe('extractTextContent', () => {
  it('decodes plain text content directly', async () => {
    const text = await extractTextContent(Buffer.from('hello world', 'utf-8'), 'text/plain');
    expect(text).toBe('hello world');
  });

  it('pretty-prints JSON content', async () => {
    const text = await extractTextContent(Buffer.from('{"a":1}', 'utf-8'), 'application/json');
    expect(text).toContain('"a": 1');
  });

  it('extracts a string from a valid PDF without throwing', async () => {
    const { text } = await withPdf(PDF_BYTES, extractPdfContent);
    expect(typeof text).toBe('string');
  }, 30_000);

  it('reads a Word document', async () => {
    const text = await extractTextContent(
      buildDocx(['Hello']),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(text).toBe('Hello');
  }, 30_000);

  it('returns null for an unsupported content type', async () => {
    const text = await extractTextContent(Buffer.from([0, 1, 2]), 'application/zip');
    expect(text).toBeNull();
  });
});
