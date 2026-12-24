/**
 * What a sandbox file's bytes are, for showing it to a model. Pure.
 *
 * The bytes decide, never the name: a PNG called `notes.txt` is an image, an SVG
 * is text, and a ZIP called `readme.md` is refused. `buffer.toString('utf8')`
 * alone turns any binary into replacement characters and sends all of them to
 * the model (#3321).
 *
 * Browser-safe on purpose (no `node:*`): `tool-runners` is reachable from client
 * bundles.
 */

import { looksLikeText, sniffContentType, type SniffedType } from '../../content-safety/scan-policy';

/** The image formats models read. Everything else, SVG included, is never sent as an image. */
export type ModelImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

const MODEL_IMAGE_TYPES: ReadonlySet<string> = new Set<ModelImageMediaType>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isModelImageMediaType(value: unknown): value is ModelImageMediaType {
  return typeof value === 'string' && MODEL_IMAGE_TYPES.has(value);
}

/**
 * Largest image shown to a model. Image input is billed to the payer, and a
 * provider refuses more than 5 MB of base64, which would fail the whole turn.
 * The side matches the `ai-vision` preset read_page uses.
 */
export const MAX_MODEL_IMAGE_BYTES = 3_750_000;
export const MAX_MODEL_IMAGE_SIDE = 2048;

export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

export type SandboxFileContent =
  | { kind: 'text'; text: string; encoding: TextEncoding }
  | { kind: 'image'; mediaType: ModelImageMediaType; width: number; height: number; animated: boolean }
  | { kind: 'binary'; fileType: string; advice: string };

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** Above this share of control characters, bytes that happen to decode are not text (a tar, a SQLite file). */
const MAX_CONTROL_SHARE = 0.1;

const decodeStrict = (bytes: Uint8Array, encoding: string): string | null => {
  try {
    // `ignoreBOM` keeps a leading BOM in the text, as `buffer.toString('utf8')` does.
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** Tab, LF, VT, FF, CR, backspace and ESC (coloured logs) are ordinary in text files. */
const isControl = (code: number): boolean => (code < 0x20 && !(code >= 0x08 && code <= 0x0d) && code !== 0x1b) || code === 0x7f;

function mostlyControl(text: string): boolean {
  let controls = 0;
  for (let i = 0; i < text.length; i++) if (isControl(text.charCodeAt(i))) controls++;
  return controls > text.length * MAX_CONTROL_SHARE;
}

function utf8Text(bytes: Uint8Array): string | null {
  const text = decodeStrict(bytes, 'utf-8');
  if (text === null || mostlyControl(text)) return null;
  // A NUL in a file with a known signature is that format's, not text's: a tar of text files is valid UTF-8.
  if (text.includes('\0') && sniffContentType(bytes) !== null) return null;
  return text;
}

/** Below this, a few letters separated by NULs look the same as UTF-16 without a byte order mark. */
const MIN_BARE_UTF16_BYTES = 32;

/** Which byte order UTF-16 text is in: by its BOM, else by NULs sitting only in the high bytes. */
function utf16Order(bytes: Uint8Array): { order: 'le' | 'be'; skip: number } | null {
  if (bytes.length < 2 || bytes.length % 2 !== 0) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { order: 'le', skip: 2 };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { order: 'be', skip: 2 };
  if (bytes.length < MIN_BARE_UTF16_BYTES) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    if (bytes[i] === 0) even++;
    if (bytes[i + 1] === 0) odd++;
  }
  const units = bytes.length / 2;
  if (even === 0 && odd > units * 0.4) return { order: 'le', skip: 0 };
  if (odd === 0 && even > units * 0.4) return { order: 'be', skip: 0 };
  return null;
}

function utf16Text(bytes: Uint8Array): { text: string; encoding: TextEncoding } | null {
  const found = utf16Order(bytes);
  if (!found) return null;
  let body = bytes.subarray(found.skip);
  if (found.order === 'be') {
    // Swapped by hand: not every runtime's TextDecoder knows utf-16be.
    const swapped = new Uint8Array(body.length);
    for (let i = 0; i < body.length; i += 2) {
      swapped[i] = body[i + 1];
      swapped[i + 1] = body[i];
    }
    body = swapped;
  }
  const text = decodeStrict(body, 'utf-16le');
  // A NUL character here means UTF-32 or data, not UTF-16 text.
  if (text === null || text.includes('\0') || mostlyControl(text)) return null;
  return { text, encoding: found.order === 'le' ? 'utf-16le' : 'utf-16be' };
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

interface ImageInfo {
  width: number;
  height: number;
  animated: boolean;
}

const tag = (bytes: Uint8Array, at: number, length = 4): string => String.fromCharCode(...bytes.subarray(at, at + length));
const be16 = (b: Uint8Array, at: number): number => (b[at] << 8) | b[at + 1];
const be32 = (b: Uint8Array, at: number): number => be16(b, at) * 0x10000 + be16(b, at + 2);
const le16 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const le24 = (b: Uint8Array, at: number): number => le16(b, at) | (b[at + 2] << 16);
const le32 = (b: Uint8Array, at: number): number => le16(b, at) + le16(b, at + 2) * 0x10000;

/** IHDR first, image data, and the closing IEND, every chunk within the file. */
function inspectPng(b: Uint8Array): ImageInfo | null {
  if (b.length < 33 || tag(b, 12) !== 'IHDR') return null;
  let hasData = false;
  for (let at = 8; at + 12 <= b.length; ) {
    const type = tag(b, at + 4);
    const end = at + 12 + be32(b, at);
    if (end > b.length) return null;
    if (type === 'IDAT') hasData = true;
    if (type === 'IEND') return hasData ? { width: be32(b, 16), height: be32(b, 20), animated: false } : null;
    at = end;
  }
  return null;
}

/** A frame header, a scan, and the end marker after it. */
function inspectJpeg(b: Uint8Array): ImageInfo | null {
  let size: { width: number; height: number } | null = null;
  for (let at = 2; at + 4 <= b.length; ) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) { at++; continue; } // fill byte
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    if (marker === 0xd9) return null;
    const length = be16(b, at + 2);
    if (length < 2 || at + 2 + length > b.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) return null;
      size = { height: be16(b, at + 5), width: be16(b, at + 7) };
    }
    if (marker === 0xda) {
      if (!size) return null;
      for (let end = b.length - 2; end >= at + 2 + length; end--) {
        if (b[end] === 0xff && b[end + 1] === 0xd9) return { ...size, animated: false };
      }
      return null;
    }
    at += 2 + length;
  }
  return null;
}

/** Walks the blocks to the trailer, counting frames. */
function inspectGif(b: Uint8Array): ImageInfo | null {
  if (b.length < 14 || !['GIF87a', 'GIF89a'].includes(tag(b, 0, 6))) return null;
  const tableBytes = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  const skipSubBlocks = (start: number): number => {
    let at = start;
    while (at < b.length && b[at] !== 0) at += b[at] + 1;
    return at + 1;
  };
  let frames = 0;
  for (let at = 13 + tableBytes(b[10]); at < b.length; ) {
    if (b[at] === 0x3b) return frames > 0 ? { width: le16(b, 6), height: le16(b, 8), animated: frames > 1 } : null;
    if (b[at] === 0x21) at = skipSubBlocks(at + 2);
    else if (b[at] === 0x2c && at + 10 < b.length) {
      frames++;
      at = skipSubBlocks(at + 10 + tableBytes(b[at + 9]) + 1);
    } else return null;
  }
  return null;
}

/** Every RIFF chunk within the file, with image data in one of them. */
function inspectWebp(b: Uint8Array): ImageInfo | null {
  const end = 8 + le32(b, 4);
  if (b.length < 20 || end > b.length) return null;
  let size: { width: number; height: number } | null = null;
  let hasData = false;
  let animated = false;
  for (let at = 12; at + 8 <= end; ) {
    const type = tag(b, at);
    const length = le32(b, at + 4);
    const body = at + 8;
    if (body + length > end) return null;
    if (type === 'VP8X' && length >= 10) {
      size = { width: le24(b, body + 4) + 1, height: le24(b, body + 7) + 1 };
      animated = (b[body] & 0x02) !== 0;
    } else if (type === 'VP8 ' && length >= 10) {
      hasData = true;
      size ??= { width: le16(b, body + 6) & 0x3fff, height: le16(b, body + 8) & 0x3fff };
    } else if (type === 'VP8L' && length >= 5) {
      hasData = true;
      const bits = le32(b, body + 1);
      size ??= { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (type === 'ANMF') hasData = true;
    at = body + length + (length % 2);
  }
  return size && hasData ? { ...size, animated } : null;
}

const INSPECTORS: Record<ModelImageMediaType, (bytes: Uint8Array) => ImageInfo | null> = {
  'image/png': inspectPng,
  'image/jpeg': inspectJpeg,
  'image/gif': inspectGif,
  'image/webp': inspectWebp,
};

// ---------------------------------------------------------------------------
// Everything else
// ---------------------------------------------------------------------------

const FILE_IT =
  'To file it in a drive, use copy_content with to.kind "new_file_page"';
const FILE_THEN_READ = `${FILE_IT}, then read_page the new page.`;
const CONVERT_IMAGE = `Convert it to PNG or JPEG with a tool in that environment and read the result. ${FILE_IT}.`;
const INSPECT = `Inspect it with a tool in that environment (for example \`file\`). ${FILE_IT}.`;

const DESCRIPTIONS: Partial<Record<SniffedType, { fileType: string; advice: string }>> = {
  'application/pdf': { fileType: 'PDF document', advice: `Extract its text with a tool in that environment (for example \`pdftotext\`). ${FILE_THEN_READ}` },
  zip_document: { fileType: 'Office or e-book document (zip container)', advice: `Convert it with a tool in that environment. ${FILE_THEN_READ}` },
  ole_document: { fileType: 'legacy Office document', advice: `Convert it with a tool in that environment. ${FILE_THEN_READ}` },
  archive: { fileType: 'archive', advice: `List or unpack it in that environment (for example \`unzip -l\` or \`tar -tf\`) and read the files inside. ${FILE_IT}.` },
  executable: { fileType: 'compiled program', advice: INSPECT },
  audio: { fileType: 'audio file', advice: INSPECT },
  font: { fileType: 'font', advice: INSPECT },
  encrypted_envelope: { fileType: 'encrypted data', advice: INSPECT },
};

const OTHER_ENCODING = {
  fileType: 'text in an encoding other than UTF-8 or UTF-16, or damaged text',
  advice:
    'Make a UTF-8 copy in that environment and read that. If the file is UTF-8 with a few damaged bytes, `iconv -c -f UTF-8 -t UTF-8 in.txt > out.txt` drops them. ' +
    'If it is in another encoding, name that one instead of UTF-8 after -f (`file -i` can suggest it).',
};

function describeBinary(bytes: Uint8Array): { fileType: string; advice: string } {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return OTHER_ENCODING;
  const sniffed = sniffContentType(bytes);
  if (isModelImageMediaType(sniffed)) {
    return { fileType: `${sniffed} image that is cut short or corrupt`, advice: 'Check how the file was written or downloaded, then create it again.' };
  }
  if (sniffed?.startsWith('image/')) return { fileType: `${sniffed} image`, advice: CONVERT_IMAGE };
  if (sniffed?.startsWith('video/')) return { fileType: `${sniffed} video`, advice: `Extract a frame with a tool in that environment (for example \`ffmpeg\`) and read that. ${FILE_IT}.` };
  const known = sniffed ? DESCRIPTIONS[sniffed] : undefined;
  if (known) return known;
  if (looksLikeText(bytes)) return OTHER_ENCODING;
  return { fileType: 'binary data', advice: INSPECT };
}

export function classifySandboxFile(bytes: Uint8Array): SandboxFileContent {
  const sniffed = sniffContentType(bytes);
  if (isModelImageMediaType(sniffed)) {
    const info = INSPECTORS[sniffed](bytes);
    if (info && info.width > 0 && info.height > 0) return { kind: 'image', mediaType: sniffed, ...info };
  }
  // A PDF can be plain ASCII, and its source is no use as text.
  if (sniffed !== 'application/pdf') {
    const utf16 = utf16Text(bytes);
    if (utf16) return { kind: 'text', ...utf16 };
    const text = utf8Text(bytes);
    if (text !== null) return { kind: 'text', text, encoding: 'utf-8' };
  }
  return { kind: 'binary', ...describeBinary(bytes) };
}

/** Why this image can't be shown to any model, or null when it is within the limits. */
export function imageLimitRefusal(image: { width: number; height: number; animated: boolean }, sizeBytes: number): string | null {
  if (image.animated) return 'Animated images are not shown. Extract one frame as a PNG in that environment and read that.';
  if (image.width > MAX_MODEL_IMAGE_SIDE || image.height > MAX_MODEL_IMAGE_SIDE || sizeBytes > MAX_MODEL_IMAGE_BYTES) {
    return (
      `It is over the limit for showing an image (${MAX_MODEL_IMAGE_SIDE} px per side, ${MAX_MODEL_IMAGE_BYTES / 1_000_000} MB). ` +
      'Make a smaller or cropped copy in that environment and read that.'
    );
  }
  return null;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1_000) return `${bytes} bytes`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
