import { fileChildPath, valueFromFileChild, type FileChildOverrides } from './file-child';

/**
 * Longest OCR may work on one image. A page dense with small text (16
 * megapixels) took a laptop 104 seconds. Other large files may wait for it, see
 * documentLine.
 */
export const OCR_TIME_LIMIT_MS = 10 * 60 * 1000;

/** Read the text in an image with Tesseract in a process of its own (see runFileChild). */
export function readImageTextInChild(bytes: Buffer, language: string, options: FileChildOverrides = {}): Promise<string> {
  const { timeLimitMs = OCR_TIME_LIMIT_MS, childPath = fileChildPath('ocr-reader-child') } = options;
  return valueFromFileChild<string>({ file: 'image', verb: 'read', childPath, args: [language], bytes, timeLimitMs });
}
