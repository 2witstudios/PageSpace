/**
 * What the owner of a connected computer let the agent read, from the
 * `request_env_approval` tool's output. Pure.
 *
 * The bridge returns the file as base64, and hands it to the chat as this tool's
 * result rather than as `readFile`'s. The same rules apply: text is text, an
 * image is shown only as an image, and nothing else reaches the model as bytes.
 */
import { classifySandboxFile, formatFileSize, imageLimitRefusal, type SandboxFileContent } from '../services/sandbox/file-content';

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

const READ_MORE =
  'To get all of it, ask the owner to allow this for the whole chat and call readFile again, or read it in parts or as a smaller copy with a tool on that computer.';

/** For a turn after the one the approval resumed. */
export const APPROVED_IMAGE_SHOWN_NOTE = 'It was already shown earlier in this conversation, to a model that can see images, and is not kept.';

/**
 * The output with the file described instead of carried: text as text, anything
 * else as what it is. `imageNote` says why a whole, showable image is not here.
 * Never holds base64. An output that is not a completed read is returned as it is.
 */
export function describeApprovedRead(output: unknown, imageNote: string): unknown {
  const read = classifyApprovedRead(output);
  if (!read) return output;
  const { content, sizeBytes, truncated } = read;
  const answered = (described: object) => ({ ...(output as object), read: { found: true, ...described, truncated } });
  const cutNote = `Only the first ${formatFileSize(sizeBytes)} of the file came back. ${READ_MORE}`;

  if (content.kind === 'text') return answered({ content: content.text, ...(truncated ? { notice: cutNote } : {}) });
  if (content.kind === 'binary') {
    return answered({
      message: truncated
        ? `The file is not text, and its content is not shown. ${cutNote}`
        : `The file is not text: ${content.fileType}, ${formatFileSize(sizeBytes)}. Its content is not shown. ${content.advice}`,
    });
  }
  const what = `The file is an image (${content.mediaType}, ${content.width}x${content.height} px, ${formatFileSize(sizeBytes)}).`;
  return answered({ message: `${what} ${truncated ? cutNote : imageLimitRefusal(content, sizeBytes) ?? imageNote}`.trimEnd() });
}
