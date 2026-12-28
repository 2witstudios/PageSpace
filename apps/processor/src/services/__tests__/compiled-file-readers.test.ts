/**
 * The same readers as plain JavaScript, as production runs them. There the
 * parent looks for a `.js` program and starts it without tsx, and import() has
 * been through the compiler: none of that is covered by the TypeScript source.
 */
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import sharp from 'sharp';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildDocx } from './build-docx';
import { buildPdf } from './build-pdf';

const PACKAGE = path.resolve(__dirname, '../../..');
let out: string;
const compiled = <T>(name: string): T => createRequire(path.join(out, 'services/x.js'))(`./${name}`) as T;

beforeAll(() => {
  // Inside the package, so that requires resolve as they do from dist.
  out = fs.mkdtempSync(path.join(PACKAGE, 'node_modules/.compiled-readers-'));
  const { config } = ts.readConfigFile(path.join(PACKAGE, 'tsconfig.json'), ts.sys.readFile);
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, PACKAGE);
  for (const dir of ['services', 'types', 'utils']) {
    fs.mkdirSync(path.join(out, dir));
    for (const file of fs.readdirSync(path.join(PACKAGE, 'src', dir)).filter((name) => /(?<!\.d)\.ts$/.test(name))) {
      const source = fs.readFileSync(path.join(PACKAGE, 'src', dir, file), 'utf8');
      const { outputText } = ts.transpileModule(source, { compilerOptions: { ...options, declaration: false, declarationMap: false } });
      fs.writeFileSync(path.join(out, dir, file.replace(/\.ts$/, '.js')), outputText);
    }
  }
}, 60_000);

afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

describe('the compiled readers', () => {
  it('read a PDF', async () => {
    const { readPdfInChild } = compiled<typeof import('../pdf-reader')>('pdf-reader');
    const pdf = buildPdf(['BT /F1 12 Tf 72 700 Td (The quarterly figures and the commentary that explains them) Tj ET']);
    const reading = await readPdfInChild(pdf, { maxPages: 1, onPage: vi.fn() });
    expect(reading.text).toBe('The quarterly figures and the commentary that explains them');
  }, 30_000);

  it('read a Word document', async () => {
    const { readWordInChild } = compiled<typeof import('../word-reader')>('word-reader');
    expect((await readWordInChild(buildDocx(['Hello']))).text.trim()).toBe('Hello');
  }, 30_000);

  it('convert a Word document', async () => {
    const { renderWordInChild } = compiled<typeof import('../word-renderer')>('word-renderer');
    expect((await renderWordInChild(buildDocx(['Hello']))).html).toBe('<p>Hello</p>');
  }, 30_000);

  it('resize an image', async () => {
    const { renderImageInChild } = compiled<typeof import('../image-renderer')>('image-renderer');
    const png = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#123456' } }).png().toBuffer();
    expect((await renderImageInChild(png, ['thumbnail'])).thumbnail.mimeType).toBe('image/webp');
  }, 30_000);

  it('report a Tesseract failure', async () => {
    const { readImageTextInChild } = compiled<typeof import('../ocr-reader')>('ocr-reader');
    await expect(readImageTextInChild(Buffer.from('x'), 'no-such-language')).rejects.toThrow(/no-such-language|fetch|network/i);
  }, 60_000);
});
