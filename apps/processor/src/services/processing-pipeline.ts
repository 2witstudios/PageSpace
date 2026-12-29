import crypto from 'crypto';
import {
  detectContentTypeFromBytes,
  type DetectedContentType,
} from './content-detector';
import { renderImageInChild, type ImageVariants } from './image-renderer';
import { readWordDocument } from './word-reader';
import { IMAGE_PRESETS } from '../types';

/**
 * Pure processing pipeline — single-responsibility functions that accept bytes
 * and return typed results. The security core (hash verification + content-type
 * gating) lives here so the S3-pull adapter can verify stored bytes before any
 * Postgres write. Videos are not read as bytes: see video-reader. Magika is invoked through `detectContentType`, the sole
 * content-detection entry point.
 */

export type MagikaResult = DetectedContentType;

const HEX_64 = /^[0-9a-f]{64}$/i;

/**
 * Zero-trust: SHA-256 the actual bytes and compare to the client-supplied hash.
 * Content integrity (not a secret), so a direct compare is correct — there is no
 * preimage an attacker can grind out via timing.
 */
export function verifyContentHash(bytes: Buffer, expectedHash: string): boolean {
  if (!HEX_64.test(expectedHash)) return false;
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  return actual === expectedHash.toLowerCase();
}

/** `bytes` is the whole file, or its two ends from HeadTailSample: the answer is the same. */
export function detectContentType(bytes: Buffer): Promise<MagikaResult> {
  return detectContentTypeFromBytes(bytes);
}

// Magika labels that must never be stored regardless of declared MIME type:
// browser-executable markup, scripts, and native executables. Magika's actual
// bytes-classification overrides whatever Content-Type the client declared.
const BLOCKED_LABELS: ReadonlySet<string> = new Set([
  // executables / runnable binaries
  'elf', 'pebin', 'macho', 'msdos', 'dex', 'msi',
  // markup that executes script in a browser
  'html', 'xhtml', 'svg',
  // scripts
  'javascript', 'typescript', 'python', 'shell', 'batch', 'powershell',
  'ruby', 'perl', 'php', 'vba', 'lua', 'asp', 'jsp', 'awk', 'tcl', 'vbscript',
]);

export function isAllowedContentType(result: MagikaResult): boolean {
  return !BLOCKED_LABELS.has(result.label.toLowerCase());
}

const TEXT_DECODE_TYPES = new Set(['text/plain', 'text/markdown', 'text/csv']);

/**
 * Extract searchable text from a document. Text and JSON take time in
 * proportion to their size and are read here; a Word document is read in a
 * process of its own. Returns null for any content type with no text to extract.
 * PDFs are read by pdf-reader instead, since a scan is also rendered.
 */
export async function extractTextContent(bytes: Buffer, contentType: string): Promise<string | null> {
  // mammoth only reads OOXML .docx — not legacy binary .doc. .doc falls through
  // to null and is handled as a non-text (visual) file.
  if (contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return cleanText((await readWordDocument(bytes)).text);
  }
  if (TEXT_DECODE_TYPES.has(contentType)) {
    return cleanText(bytes.toString('utf-8'));
  }
  if (contentType === 'application/json') {
    return cleanText(JSON.stringify(JSON.parse(bytes.toString('utf-8')), null, 2));
  }
  return null;
}

function cleanText(text: string): string {
  return text.replace(/\0/g, '').trim();
}

/** Resize+re-encode the image into every standard preset. Bytes in, bytes per preset out. */
export function generateImageVariants(bytes: Buffer): Promise<ImageVariants> {
  return renderImageInChild(bytes, Object.keys(IMAGE_PRESETS));
}
