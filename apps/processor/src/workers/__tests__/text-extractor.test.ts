import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockReadWord = vi.hoisted(() => vi.fn());
vi.mock('../../services/word-reader', () => ({ readWordInChild: mockReadWord }));

// Mock content store
const mockGetOriginal = vi.fn();
const mockSaveCache = vi.fn().mockResolvedValue({ contentHash: 'a'.repeat(64), preset: 'extracted-text.txt', path: 'cache/x/extracted-text.txt', size: 0, mimeType: 'text/plain', createdAt: new Date(), lastAccessed: new Date() });

vi.mock('../../server', () => ({
  contentStore: {
    headOriginalSize: async () => 1,
    getOriginal: (...args: unknown[]) => mockGetOriginal(...args),
    saveCache: (...args: unknown[]) => mockSaveCache(...args),
  },
}));

import { documentLine } from '../../services/document-line';
import { extractText, needsTextExtraction } from '../text-extractor';

const VALID_HASH = 'a'.repeat(64);

describe('extractText', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Compliant config: an encryption key is present so the cache copy is
    // persisted (encrypted at rest by ContentStore). See GDPR #973.
    process.env.ENCRYPTION_KEY = 'text-extractor-test-key-at-least-32-chars!!';
    mockGetOriginal.mockResolvedValue(Buffer.from('file-content'));
    mockSaveCache.mockResolvedValue({ contentHash: VALID_HASH, preset: 'extracted-text.txt', path: `cache/${VALID_HASH}/extracted-text.txt`, size: 0, mimeType: 'text/plain', createdAt: new Date(), lastAccessed: new Date() });
  });

  it('throws when original file not found', async () => {
    mockGetOriginal.mockResolvedValue(null);

    await expect(
      extractText({ contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/pdf', originalName: 'test.pdf' })
    ).rejects.toThrow(`Original file not found: ${VALID_HASH}`);
  });

  it('does not load a Word document before its turn', async () => {
    mockReadWord.mockResolvedValue({ text: 'words', warningCount: 0 });
    let finish = () => {};
    const ahead = documentLine.run(() => new Promise<void>((resolve) => { finish = resolve; }));
    const word = extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      originalName: 'a.docx',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mockGetOriginal).not.toHaveBeenCalled();

    finish();
    await ahead;
    expect((await word).text).toBe('words');
  });

  it('extracts text from plain text file', async () => {
    const content = 'Hello, world!';
    mockGetOriginal.mockResolvedValue(Buffer.from(content));

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'text/plain',
      originalName: 'test.txt',
    });

    expect(result.success).toBe(true);
    expect(result.text).toBe(content);
    expect(result.textLength).toBe(content.length);
  });

  it('extracts text from markdown file', async () => {
    const content = '# Hello\n\nThis is markdown.';
    mockGetOriginal.mockResolvedValue(Buffer.from(content));

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'text/markdown',
      originalName: 'test.md',
    });

    expect(result.success).toBe(true);
    expect(result.text).toBe(content);
  });

  it('extracts text from CSV file', async () => {
    const content = 'a,b,c\n1,2,3';
    mockGetOriginal.mockResolvedValue(Buffer.from(content));

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'text/csv',
      originalName: 'data.csv',
    });

    expect(result.success).toBe(true);
    expect(result.text).toBe(content);
  });

  it('extracts and formats JSON file', async () => {
    const jsonObj = { key: 'value', num: 42 };
    mockGetOriginal.mockResolvedValue(Buffer.from(JSON.stringify(jsonObj)));

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'application/json',
      originalName: 'data.json',
    });

    expect(result.success).toBe(true);
    expect(result.text).toContain('"key"');
    expect(result.text).toContain('"value"');
  });

  it('returns failure for unsupported mime type', async () => {
    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'application/octet-stream',
      originalName: 'binary.bin',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Unsupported file type');
  });

  it('leaves PDFs to the PDF reader', async () => {
    const result = await extractText({
      contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/pdf', originalName: 'test.pdf',
    });

    expect(result).toEqual({ success: false, error: 'Unsupported file type: application/pdf' });
  });

  it('extracts text from docx file', async () => {
    mockReadWord.mockResolvedValue({ text: 'Extracted DOCX text', warningCount: 0 });

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      originalName: 'doc.docx',
    });

    expect(result.success).toBe(true);
    expect(result.text).toBe('Extracted DOCX text');
  });

  it('extracts text from old .doc format', async () => {
    mockReadWord.mockResolvedValue({ text: 'Old Word document text', warningCount: 0 });

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'application/msword',
      originalName: 'doc.doc',
    });

    expect(result.success).toBe(true);
    expect(result.text).toBe('Old Word document text');
  });

  it('handles docx with extraction warnings', async () => {
    mockReadWord.mockResolvedValue({ text: 'Text with warnings', warningCount: 1 });

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      originalName: 'doc.docx',
    });

    expect(result.success).toBe(true);
    expect(result.text).toBe('Text with warnings');
  });

  it('removes null bytes from extracted text', async () => {
    const contentWithNulls = 'Hello\0World\0';
    mockGetOriginal.mockResolvedValue(Buffer.from(contentWithNulls));

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'text/plain',
      originalName: 'test.txt',
    });

    expect(result.success).toBe(true);
    expect(result.text).not.toContain('\0');
    expect(result.text).toBe('HelloWorld');
  });

  it('throws when a Word document cannot be read', async () => {
    mockReadWord.mockRejectedValue(new Error('not a zip file'));

    await expect(
      extractText({
        contentHash: VALID_HASH,
        fileId: 'page-1',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        originalName: 'bad.docx',
      })
    ).rejects.toThrow('not a zip file');
  });

  it('writes extracted text to cache', async () => {
    const content = 'Hello world';
    mockGetOriginal.mockResolvedValue(Buffer.from(content));

    await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'text/plain',
      originalName: 'test.txt',
    });

    expect(mockSaveCache).toHaveBeenCalledWith(
      VALID_HASH,
      'extracted-text.txt',
      Buffer.from('Hello world'),
      'text/plain'
    );
  });

  it('does NOT write extracted text to cache when no ENCRYPTION_KEY (no plaintext PII at rest)', async () => {
    delete process.env.ENCRYPTION_KEY;
    mockGetOriginal.mockResolvedValue(Buffer.from('sensitive text'));

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'text/plain',
      originalName: 'test.txt',
    });

    expect(mockSaveCache).not.toHaveBeenCalled();
    // Text is still returned so DB-backed search continues to work.
    expect(result.success).toBe(true);
    expect(result.text).toBe('sensitive text');
    expect(result.cached).toBe(false);
  });

  it('includes textLength in result', async () => {
    const content = 'Hello world test';
    mockGetOriginal.mockResolvedValue(Buffer.from(content));

    const result = await extractText({
      contentHash: VALID_HASH,
      fileId: 'page-1',
      mimeType: 'text/plain',
      originalName: 'test.txt',
    });

    expect(result.textLength).toBe(content.length);
  });
});

describe('needsTextExtraction', () => {
  it('returns false for application/pdf, which has its own reader', () => {
    expect(needsTextExtraction('application/pdf')).toBe(false);
  });

  it('returns true for docx', () => {
    expect(needsTextExtraction('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(true);
  });

  it('returns true for application/msword', () => {
    expect(needsTextExtraction('application/msword')).toBe(true);
  });

  it('returns true for text/plain', () => {
    expect(needsTextExtraction('text/plain')).toBe(true);
  });

  it('returns true for text/markdown', () => {
    expect(needsTextExtraction('text/markdown')).toBe(true);
  });

  it('returns true for text/csv', () => {
    expect(needsTextExtraction('text/csv')).toBe(true);
  });

  it('returns true for application/json', () => {
    expect(needsTextExtraction('application/json')).toBe(true);
  });

  it('returns false for image/jpeg', () => {
    expect(needsTextExtraction('image/jpeg')).toBe(false);
  });

  it('returns false for application/octet-stream', () => {
    expect(needsTextExtraction('application/octet-stream')).toBe(false);
  });

  it('returns false for unknown types', () => {
    expect(needsTextExtraction('video/mp4')).toBe(false);
  });
});
