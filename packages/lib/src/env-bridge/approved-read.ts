/**
 * What the owner of a connected computer let the agent read, from the
 * `request_env_approval` tool's output. Pure.
 *
 * The bridge returns the file as base64, and hands it to the chat as this tool's
 * result rather than as `readFile`'s. The same rules apply: text is text, an
 * image is shown only as an image, and nothing else reaches the model as bytes.
 */
import { classifySandboxFile, imageLimitRefusal, type SandboxFileContent } from '../services/sandbox/file-content';

export interface ApprovedRead {
  content: SandboxFileContent;
  /** The bytes themselves, base64: what an image part carries. */
  contentB64: string;
  /** Bytes returned, which is less than the file's size when `truncated`. */
  sizeBytes: number;
  truncated: boolean;
}

function readOf(output: unknown): { contentB64: string; truncated: boolean } | null {
  const answer = output as { outcome?: unknown; read?: { found?: unknown; contentB64?: unknown; truncated?: unknown } } | null;
  if (typeof answer !== 'object' || answer === null || answer.outcome !== 'allowed') return null;
  const read = answer.read;
  if (typeof read !== 'object' || read === null || read.found !== true || typeof read.contentB64 !== 'string') return null;
  return { contentB64: read.contentB64, truncated: read.truncated === true };
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** A cut can fall inside a character (up to 4 bytes), which would make text look like data. */
function classifyCut(bytes: Uint8Array): SandboxFileContent {
  for (let trim = 0; trim <= 3 && trim < bytes.length; trim++) {
    const content = classifySandboxFile(bytes.subarray(0, bytes.length - trim));
    if (content.kind === 'text') return content;
  }
  return classifySandboxFile(bytes);
}

/** Null when the output is not a completed read of a file. */
export function classifyApprovedRead(output: unknown): ApprovedRead | null {
  const read = readOf(output);
  const bytes = read && decodeBase64(read.contentB64);
  if (!read || !bytes) return null;
  return {
    content: read.truncated ? classifyCut(bytes) : classifySandboxFile(bytes),
    contentB64: read.contentB64,
    sizeBytes: bytes.length,
    truncated: read.truncated,
  };
}

/** Whether this output holds a whole image that may be shown to a model that sees images. */
export function isShowableApprovedImage(output: unknown): boolean {
  const read = classifyApprovedRead(output);
  return read !== null && !read.truncated && read.content.kind === 'image' && imageLimitRefusal(read.content, read.sizeBytes) === null;
}
