import { fileChildPath, valueFromFileChild, type FileChildOverrides } from './file-child';

/**
 * Longest OCR may work on one image. A page dense with small text (16
 * megapixels) took a laptop 104 seconds, so OCR gets as long as its job can
 * give: nothing waits inside the job, and 5 of the 15 minutes pg-boss allows are
 * left for fetching the file and saving the text.
 */
export const OCR_TIME_LIMIT_MS = 10 * 60 * 1000;

/** Read the text in an image with Tesseract in a process of its own (see runFileChild). */
export function readImageTextInChild(bytes: Buffer, language: string, options: FileChildOverrides = {}): Promise<string> {
  const { timeLimitMs = OCR_TIME_LIMIT_MS, childPath = fileChildPath('ocr-reader-child') } = options;
  return valueFromFileChild<string>({ file: 'image', verb: 'read', childPath, args: [language], bytes, timeLimitMs });
}
