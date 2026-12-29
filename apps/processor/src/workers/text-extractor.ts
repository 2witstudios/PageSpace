import { loggers } from '@pagespace/lib/logging/logger-config';
import { contentStore } from '../server';
import type { TextExtractJobData, TextExtractResult } from '../types';
import { readWordInChild } from '../services/word-reader';
import { documentLine, inLineIfLarge } from '../services/document-line';
import { extractionLimitFor } from '../services/extraction-limits';
import { cleanExtractedText, shouldPersistExtractedText } from './extracted-text-policy';

/** Word documents in turn, text and JSON files when they are large (document-line). */
export async function extractText(data: TextExtractJobData): Promise<TextExtractResult> {
  if (isWord(data.mimeType)) return documentLine.run(() => extract(data));
  return inLineIfLarge((await contentStore.headOriginalSize(data.contentHash)) ?? 0, () => extract(data));
}

const isWord = (mimeType: string): boolean =>
  mimeType === 'application/msword' || mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function extract(data: TextExtractJobData): Promise<TextExtractResult> {
  const { contentHash, mimeType } = data;

  loggers.processor.info('Text extraction started', { contentHash, mimeType });

  // Get original file
  const fileBuffer = await contentStore.getOriginal(contentHash, extractionLimitFor(mimeType));
  if (!fileBuffer) {
    throw new Error(`Original file not found: ${contentHash}`);
  }

  let extractedText = '';

  try {
    switch (mimeType) {
      case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      case 'application/msword':
        extractedText = await extractDocxText(fileBuffer);
        break;

      case 'text/plain':
      case 'text/markdown':
      case 'text/csv':
        extractedText = fileBuffer.toString('utf-8');
        break;

      case 'application/json':
        const json = JSON.parse(fileBuffer.toString('utf-8'));
        extractedText = JSON.stringify(json, null, 2);
        break;

      default:
        loggers.processor.warn('Unsupported mime type for text extraction', { contentHash, mimeType });
        return {
          success: false,
          error: `Unsupported file type: ${mimeType}`
        };
    }

    // Clean extracted text - remove null bytes and other invalid UTF-8 characters
    extractedText = cleanExtractedText(extractedText);

    // GDPR #973: the extracted text is PII. It is always returned to the caller
    // (persisted to the DB for search). The redundant object-store cache copy is
    // written ONLY when it can be encrypted at rest — never as plaintext.
    const hasEncryptionKey = !!process.env.ENCRYPTION_KEY;
    const persisted = shouldPersistExtractedText({ hasEncryptionKey });
    if (persisted) {
      await contentStore.saveCache(contentHash, 'extracted-text.txt', Buffer.from(extractedText), 'text/plain');
    } else {
      loggers.processor.warn(
        'Skipping extracted-text cache write: no ENCRYPTION_KEY configured (would store PII unencrypted)',
        { contentHash, mimeType },
      );
    }

    loggers.processor.info('Text extraction succeeded', {
      contentHash,
      mimeType,
      textLength: extractedText.length,
    });

    return {
      success: true,
      text: extractedText,
      textLength: extractedText.length,
      metadata: {},
      cached: persisted
    };

  } catch (error) {
    loggers.processor.error(
      'Text extraction failed',
      error instanceof Error ? error : undefined,
      {
        contentHash,
        mimeType,
        ...(error instanceof Error ? {} : { rawError: String(error) }),
      },
    );
    throw error;
  }
}

async function extractDocxText(buffer: Buffer): Promise<string> {
  const { text, warningCount } = await readWordInChild(buffer);

  if (warningCount > 0) {
    loggers.processor.warn('DOCX extraction warnings', { messageCount: warningCount });
  }

  return text;
}

// Export function to check if a file needs text extraction. A PDF does not: it
// goes to processPdfPage.
export function needsTextExtraction(mimeType: string): boolean {
  const supportedTypes = [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'text/plain',
    'text/markdown',
    'text/csv',
    'application/json'
  ];

  return supportedTypes.includes(mimeType);
}
