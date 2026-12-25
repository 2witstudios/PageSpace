import {
  type UIMessage,
  type TextUIPart,
  type FileUIPart,
  type DynamicToolUIPart,
  type ToolUIPart,
} from 'ai';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  uploadChatAttachment,
  getChatAttachmentUrl,
  parseChatAttachmentStorageKey,
  parseChatAttachmentContentHash,
  hashAttachmentBuffer,
  isChatAttachmentStorageKey,
} from '@/lib/upload/chat-attachment-storage';
import { findBlockedUploads } from '@pagespace/lib/content-safety/upload-gate';
import { findBlockedHashes } from '@pagespace/lib/content-safety/blocklist';
import { VOICE_UNHEARD_MESSAGE_SOURCE } from '@/lib/ai/realtime/message-source';
import { toStoredToolOutput } from '@/lib/ai/core/persisted-tool-output';
import { withoutStoredDiff } from '@/lib/ai/core/sandbox-file-output';

/** Parse a `data:<mediaType>;base64,<data>` URL into its raw bytes and media type. */
function decodeDataUrl(dataUrl: string): { buffer: Buffer; mediaType: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) return null;
  const [, mediaType, base64Data] = match;
  return { buffer: Buffer.from(base64Data, 'base64'), mediaType };
}

/** Narrow a UIMessage part to TextUIPart */
function isTextPart(part: { type: string }): part is TextUIPart {
  return part.type === 'text';
}

/** Narrow a UIMessage part to FileUIPart */
function isFilePart(part: { type: string }): part is FileUIPart {
  return part.type === 'file';
}

/**
 * Narrow a UIMessage part to a tool invocation shape.
 * SDK tool parts have type `tool-${name}` and carry toolCallId/toolName/state etc.
 * We use DynamicToolUIPart as the closest match since our tools aren't statically typed.
 */
function isToolInvocationPart(
  part: { type: string }
): part is DynamicToolUIPart & { toolName: string; type: string } {
  return part.type.startsWith('tool-');
}

/**
 * Assistant utilities for AI tool calling and message handling
 * Provides helper functions for tool execution, permission checking, and message conversion
 */

/**
 * Safe debug logging utilities for AI content
 * Prevents sensitive user content from being logged while maintaining operational visibility
 */
const isAIDebugEnabled = process.env.AI_DEBUG_LOGGING === 'true';

function createContentMetadata(content: string): Record<string, unknown> {
  return {
    length: content.length,
    hasContent: content.length > 0,
    isEmpty: content.trim() === '',
    preview: content.length > 0 ? `[CONTENT_REDACTED:${content.length}chars]` : '[EMPTY]'
  };
}

function debugLogAI(message: string, data?: Record<string, unknown>): void {
  if (isAIDebugEnabled) {
    loggers.ai.debug(message, data);
  }
}

export interface ToolCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  // Track the SDK's tool-part state directly so it can't drift from the lifecycle
  // (incl. the v6 human-in-the-loop approval states).
  state: ToolUIPart['state'];
}

export interface ToolResult {
  toolCallId: string;
  toolName: string;
  output: unknown;
  state: 'output-available' | 'output-error';
  /** Populated when state is 'output-error' so the renderer can show the failure after refresh. */
  errorText?: string;
}

/** Local tool part shape for reconstructing parts from database data */
interface ToolPart {
  type: string; // "tool-{toolName}"
  toolCallId: string;
  toolName: string;
  input?: Record<string, unknown>;
  output?: unknown;
  state: 'input-streaming' | 'input-available' | 'output-available' | 'output-error';
}

/** Extended UIMessage with extra fields stored in our database */
type MessageStatus = 'streaming' | 'complete' | 'interrupted';

type ExtendedUIMessage = UIMessage & { editedAt?: Date | null; messageType: string; createdAt?: Date; userId?: string | null; userName?: string | null; userAccountType?: string | null; status?: MessageStatus; source?: string | null };

interface DatabaseMessage {
  id: string;
  /**
   * Structural only — nothing in this module reads it (verified), and since
   * the message-table merge (Phase 4 / D6) a page is DERIVED at read time from
   * `conversations.contextId` and can legitimately be absent for the rare
   * `type='client'` thread. Optional and nullable so the unified readers hand
   * their rows straight in, exactly as `GlobalAssistantMessage.userId` was
   * widened in the expand PR.
   */
  pageId?: string | null;
  userId: string | null;
  role: string;
  content: string;
  toolCalls: unknown;
  toolResults: unknown;
  createdAt: Date;
  isActive: boolean;
  editedAt?: Date | null;
  messageType?: 'standard' | 'todo_list';
  userName?: string | null;
  /** The author's `users.accountType`; carried to the UI so an agent author is marked. */
  userAccountType?: string | null;
  status?: MessageStatus;
  /**
   * The transport the row was authored over — `MESSAGE_SOURCE_VOICE` for a turn
   * spoken into a live call, null for a typed one. Already selected by every
   * unified reader (`unifiedColumns`); carried out to the UI here so a thread
   * can be honest about how it was made.
   */
  source?: string | null;
}


interface GlobalAssistantMessage {
  id: string;
  conversationId: string;
  /**
   * NULL for an agent/system-authored row. `messages.userId` became nullable
   * in migration 0249 (Phase 4 expand — see the attribution rule on the
   * `messages` table in packages/db/src/schema/conversations.ts). Nothing
   * writes NULL yet; this type widening is what lets the readers keep
   * compiling ahead of the dual-write PR. The field is structural here — this
   * converter never reads it.
   */
  userId: string | null;
  role: string;
  content: string;
  toolCalls: unknown;
  toolResults: unknown;
  createdAt: Date;
  isActive: boolean;
  editedAt?: Date | null;
  messageType?: 'standard' | 'todo_list';
  status?: MessageStatus;
}

interface ReconstructableMessage {
  id: string;
  role: string;
  toolCalls: unknown;
  toolResults: unknown;
  createdAt: Date;
  editedAt?: Date | null;
  messageType?: string;
}

/** Persisted shape of a custom `data-*` UI part (e.g. command execution feedback). */
interface PersistedDataPart {
  type: string;
  id?: string;
  data: unknown;
}

/** A persisted file part is either a fresh S3-backed `storageKey` or a legacy `url` (never both). */
interface PersistedFilePart {
  url?: string;
  storageKey?: string;
  mediaType?: string;
  filename?: string;
}

interface StructuredContentData {
  textParts: string[];
  fileParts?: PersistedFilePart[];
  dataParts?: PersistedDataPart[];
  partsOrder: Array<{ index: number; type: string; toolCallId?: string }>;
  originalContent?: string;
}

/** Whether a UIMessage part is a custom data part (`data-*`). */
function isDataPart(part: { type: string }): boolean {
  return part.type.startsWith('data-');
}

/**
 * Extract text content from UIMessage parts
 */
export function extractMessageContent(message: UIMessage): string {
  if (!message.parts) {
    debugLogAI('extractMessageContent: No parts in message');
    return '';
  }

  debugLogAI('extractMessageContent: Message analysis', {
    partsCount: message.parts.length,
    partTypes: message.parts.map(p => p.type)
  });

  const textParts = message.parts.filter(isTextPart);
  debugLogAI('extractMessageContent: Text parts analysis', {
    textPartsFound: textParts.length
  });

  // Create safe metadata for each text part
  const textPartsMetadata = textParts.map((part, index) => ({
    partIndex: index + 1,
    ...createContentMetadata(part.text || '')
  }));

  debugLogAI('extractMessageContent: Text parts metadata', {
    parts: textPartsMetadata
  });

  const textContent = textParts
    .map(part => part.text || '')
    .filter(text => text.trim() !== '')
    .join('');

  debugLogAI('extractMessageContent: Final result', createContentMetadata(textContent));

  return textContent;
}

/**
 * Extract tool calls from UIMessage parts
 */
export function extractToolCalls(message: UIMessage): ToolCall[] {
  if (!message.parts) return [];

  return message.parts
    .filter(isToolInvocationPart)
    .map(toolPart => ({
      toolCallId: toolPart.toolCallId,
      toolName: toolPart.toolName || toolPart.type.replace('tool-', ''),
      input: (toolPart.input as Record<string, unknown>) || {},
      state: toolPart.state,
    }));
}

/**
 * Extract tool results from UIMessage parts. Each output is capped to
 * PERSISTED_TOOL_OUTPUT_MAX_CHARS: the only callers persist what this returns.
 */
export function extractToolResults(message: UIMessage): ToolResult[] {
  if (!message.parts) return [];

  return message.parts
    .filter(isToolInvocationPart)
    .filter(toolPart => toolPart.state === 'output-available' || toolPart.state === 'output-error')
    .map(toolPart => {
      const state = toolPart.state as 'output-available' | 'output-error';
      const result: ToolResult = {
        toolCallId: toolPart.toolCallId,
        toolName: toolPart.toolName || toolPart.type.replace('tool-', ''),
        output: 'output' in toolPart
          ? toStoredToolOutput(toolPart.output)
          : undefined,
        state,
      };
      if (state === 'output-error') {
        const errorText = (toolPart as { errorText?: unknown }).errorText;
        if (typeof errorText === 'string') result.errorText = errorText;
      }
      return result;
    });
}

/**
 * Parse JSON-serialised tool calls from a database column.
 * The column is typed as `string | null` — this helper handles both
 * the expected JSON-string case and legacy array values defensively.
 */
function parseToolCalls(raw: unknown): ToolCall[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as ToolCall[];
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as ToolCall[] : [];
  } catch (error) {
    loggers.ai.warn('Failed to parse tool calls from database', { error, rawLength: typeof raw === 'string' ? raw.length : 0 });
    return [];
  }
}

function parseToolResults(raw: unknown): ToolResult[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as ToolResult[];
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as ToolResult[] : [];
  } catch (error) {
    loggers.ai.warn('Failed to parse tool results from database', { error, rawLength: typeof raw === 'string' ? raw.length : 0 });
    return [];
  }
}

/**
 * Parts for a row stored WITHOUT a parts envelope: its text, then each tool
 * call from the `toolCalls`/`toolResults` columns that reached a result. Rows
 * like this were written with tool columns but raw-text content (the v1
 * chat-completions route), and used to read back as text only: the tool record
 * was persisted and never served. The original order between text and tools
 * was not stored, so tools follow the text. A call with no result is left out:
 * replayed to a model, a dangling call fails the next turn.
 */
function plainRowParts(row: { content: string; toolCalls: unknown; toolResults: unknown }): UIMessage['parts'] {
  const parts: Array<TextUIPart | ToolPart> = [{ type: 'text', text: row.content || '' }];
  const results = new Map(parseToolResults(row.toolResults).map((r) => [r.toolCallId, r]));
  for (const call of parseToolCalls(row.toolCalls)) {
    const result = results.get(call.toolCallId);
    if (!result) continue;
    const part: ToolPart = {
      type: `tool-${call.toolName}`,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
      state: result.state,
    };
    if (result.state === 'output-error') {
      if (result.errorText) (part as ToolPart & { errorText?: string }).errorText = result.errorText;
    } else {
      part.output = result.output;
    }
    parts.push(part);
  }
  return parts as UIMessage['parts'];
}

/**
 * Convert database message to UIMessage format with tool parts
 */
export async function convertDbMessageToUIMessage(dbMessage: DatabaseMessage): Promise<UIMessage> {
  const parsed = parseStructuredContent(dbMessage.content);
  if (parsed) {
    debugLogAI('Reconstructing message with structured content', {
      textPartsCount: parsed.textParts.length,
      totalPartsCount: parsed.partsOrder.length
    });

    try {
      const structured = await reconstructFromStructuredContent(dbMessage, parsed);
      return { ...structured, userId: dbMessage.userId, userName: dbMessage.userName, userAccountType: dbMessage.userAccountType, status: dbMessage.status, source: dbMessage.source ?? null } as ExtendedUIMessage;
    } catch (error) {
      // Reconstruction failed (e.g. S3 presign error) — fall back to the
      // original plain-text content rather than leaking the raw structured
      // JSON to the user and the model.
      loggers.ai.error('Failed to reconstruct structured message content', error as Error, { messageId: dbMessage.id });
      return {
        id: dbMessage.id,
        role: dbMessage.role as 'user' | 'assistant' | 'system',
        parts: [{ type: 'text' as const, text: parsed.originalContent || '' }],
        createdAt: dbMessage.createdAt,
        editedAt: dbMessage.editedAt,
        messageType: dbMessage.messageType || 'standard',
        userId: dbMessage.userId,
        userName: dbMessage.userName,
        userAccountType: dbMessage.userAccountType,
        status: dbMessage.status,
        source: dbMessage.source ?? null,
      } as ExtendedUIMessage;
    }
  }

  // Simple text message. A 'streaming' row's content is '' here — the empty text part below
  // is already graceful (renders as nothing, not an error); `status` lets callers filter or
  // flag it explicitly instead of guessing from empty content.
  return {
    id: dbMessage.id,
    role: dbMessage.role as 'user' | 'assistant' | 'system',
    parts: plainRowParts(dbMessage),
    createdAt: dbMessage.createdAt,
    editedAt: dbMessage.editedAt,
    messageType: dbMessage.messageType || 'standard',
    status: dbMessage.status,
    userId: dbMessage.userId,
    userName: dbMessage.userName,
    userAccountType: dbMessage.userAccountType,
    source: dbMessage.source ?? null,
  } as ExtendedUIMessage;
}

/** Parse persisted structured content, returning null for plain-text (legacy) content. */
/**
 * The plain text of a stored message, whatever shape the column is in.
 *
 * `messages.content` does not hold prose. Any row saved with parts — which is
 * every typed assistant turn — stores a JSON envelope there
 * (`extractStructuredContentFromParts`), and a plain `select` returns the
 * envelope. Anything that wants the words and reads the column directly gets
 * `{"textParts":["Here they are."],…}` and treats it as something someone said.
 * The voice seed did exactly that, and replayed it at the model.
 *
 * A row with no text — a tool call, which renders from its parts — yields an
 * empty string, which is the honest answer: nothing was said.
 *
 * This is the ONE reader. `v1-conversations.ts` had a private copy of it, and
 * two functions that decode the same envelope are two that can disagree about
 * what a message says.
 */
export function readMessageText(content: string | null | undefined): string {
  if (!content) return '';
  // `parseStructuredContent` is the existing definition of "this is one of our
  // envelopes" — it requires BOTH `textParts` and `partsOrder`. Reusing it
  // rather than sniffing for a field means a message whose body happens to be
  // `{"textParts":["value"]}`, which someone can simply type, is treated as the
  // text it is instead of being decoded into `value`.
  const envelope = parseStructuredContent(content);
  if (!envelope) return content;

  if (typeof envelope.originalContent === 'string') return envelope.originalContent;
  return envelope.textParts.filter((part): part is string => typeof part === 'string').join('');
}

/** Whether a stored message holds a file, such as an image a model answered with. */
export function hasStoredFile(content: string | null | undefined): boolean {
  return (parseStructuredContent(content)?.fileParts?.length ?? 0) > 0;
}

function parseStructuredContent(content: string | null | undefined): StructuredContentData | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content);
    return parsed && parsed.textParts && parsed.partsOrder ? parsed as StructuredContentData : null;
  } catch {
    return null;
  }
}

/** The content hash a persisted attachment points at, from its storage key or a stored URL of ours. */
function persistedAttachmentHash(part: PersistedFilePart): string | null {
  const reference = part.storageKey ?? part.url;
  return reference ? parseChatAttachmentContentHash(reference) : null;
}

/**
 * Which of a message's persisted attachments have been taken down (their hash
 * is on the content blocklist). One query per message, and none at all for a
 * message with no stored attachment. A read is not an upload attempt, so
 * nothing is audited here.
 */
async function findRemovedAttachmentHashes(fileParts: readonly PersistedFilePart[]): Promise<Set<string>> {
  const hashes = fileParts.flatMap((part) => persistedAttachmentHash(part) ?? []);
  return hashes.length === 0 ? new Set() : findBlockedHashes(hashes);
}

/**
 * Make text that will be stored RAW in a message `content` column safe from
 * being read back as an envelope: the reader recognises envelopes by shape
 * alone, and anyone can type that shape. Such text is wrapped in a real
 * envelope whose single text part is the raw string; anything else is returned
 * unchanged. Tests with `parseStructuredContent` itself, so writer and reader
 * cannot disagree about what counts as an envelope.
 */
export function neutralizeEnvelopeShapedText(text: string): string {
  if (!parseStructuredContent(text)) return text;
  return JSON.stringify({
    textParts: [text],
    partsOrder: [{ index: 0, type: 'text' }],
    originalContent: text,
  });
}

/**
 * Shared helper: reconstruct a UIMessage from structured content data and
 * the common fields present on both DatabaseMessage and GlobalAssistantMessage.
 */
async function reconstructFromStructuredContent(
  msg: ReconstructableMessage,
  structuredData: StructuredContentData
): Promise<UIMessage> {
  const parts: Array<TextUIPart | ToolPart | FileUIPart | PersistedDataPart> = [];
  let textPartIndex = 0;
  let filePartIndex = 0;
  let dataPartIndex = 0;

  // Parse tool calls and results for lookup
  const toolCallsMap = new Map<string, ToolCall>();
  const toolResultsMap = new Map<string, ToolResult>();

  for (const tc of parseToolCalls(msg.toolCalls)) {
    toolCallsMap.set(tc.toolCallId, tc);
  }
  for (const tr of parseToolResults(msg.toolResults)) {
    toolResultsMap.set(tr.toolCallId, tr);
  }

  const fileParts = structuredData.fileParts || [];
  const dataParts = structuredData.dataParts || [];
  const removedAttachments = await findRemovedAttachmentHashes(fileParts);

  // Reconstruct parts in original order
  for (const partOrder of structuredData.partsOrder) {
    if (partOrder.type === 'text') {
      if (textPartIndex < structuredData.textParts.length) {
        const textContent = structuredData.textParts[textPartIndex];
        if (textContent && textContent.trim()) {
          parts.push({
            type: 'text',
            text: textContent,
          });
        }
        textPartIndex++;
      }
    } else if (partOrder.type === 'file') {
      if (filePartIndex < fileParts.length) {
        const fp = fileParts[filePartIndex];
        filePartIndex++;
        // A key the signer would refuse (see getChatAttachmentUrl) drops this
        // part rather than failing the whole read.
        if (fp.storageKey && !isChatAttachmentStorageKey(fp.storageKey)) {
          loggers.security.warn('Refused to sign chat attachment: storage key outside chat-attachments prefix', {
            messageId: msg.id,
            role: msg.role,
            keyPreview: String(fp.storageKey).slice(0, 96),
          });
          continue;
        }
        // Taken down: the bytes are gone, so the part is dropped rather than
        // handed to the client (or the model) as a dead link.
        if (removedAttachments.has(persistedAttachmentHash(fp) ?? '')) continue;
        const url = fp.storageKey ? await getChatAttachmentUrl(fp.storageKey) : fp.url;
        parts.push({
          type: 'file',
          url: url || '',
          mediaType: fp.mediaType || 'application/octet-stream',
          filename: fp.filename,
        });
      }
    } else if (partOrder.type.startsWith('tool-') && partOrder.toolCallId) {
      const toolCall = toolCallsMap.get(partOrder.toolCallId);
      const toolResult = toolResultsMap.get(partOrder.toolCallId);

      if (toolCall) {
        const reconstructed: ToolPart = {
          type: partOrder.type,
          toolCallId: toolCall.toolCallId,
          toolName: toolCall.toolName,
          input: toolCall.input,
          state: toolResult?.state ?? 'input-available',
        };
        if (reconstructed.state === 'output-error' && toolResult?.errorText) {
          (reconstructed as ToolPart & { errorText?: string }).errorText = toolResult.errorText;
        } else if (toolResult && reconstructed.state !== 'output-error') {
          reconstructed.output = toolResult.output;
        }
        parts.push(reconstructed);
      }
    } else if (partOrder.type.startsWith('data-')) {
      if (dataPartIndex < dataParts.length) {
        parts.push(dataParts[dataPartIndex]);
        dataPartIndex++;
      }
    } else if (partOrder.type === 'step-start') {
      // Skip step-start parts for now - they're AI SDK internal
    }
  }

  const resolvedParts: UIMessage['parts'] = parts.length > 0
    ? parts as UIMessage['parts']
    : [{ type: 'text' as const, text: structuredData.originalContent || '' }];

  return {
    id: msg.id,
    role: msg.role as 'user' | 'assistant' | 'system',
    parts: resolvedParts,
    createdAt: msg.createdAt,
    editedAt: msg.editedAt,
    messageType: msg.messageType || 'standard',
  } as ExtendedUIMessage;
}

/**
 * The content hash a file part would store or reference when persisted: the
 * hash inside an echoed chat-attachment key, or the hash of a new data: URL's
 * bytes. Null for anything else (an externally hosted URL is not our storage).
 */
function filePartContentHash(part: FileUIPart): string | null {
  const echoed = parseChatAttachmentContentHash(part.url);
  if (echoed) return echoed;
  const decoded = decodeDataUrl(part.url);
  return decoded ? hashAttachmentBuffer(decoded.buffer) : null;
}

/**
 * Screen a message's file parts against the content blocklist with ONE query,
 * before any bytes are written. Covers new uploads (data: URLs) and echoed
 * storage keys alike — an echoed key is a client-supplied reference to stored
 * bytes, so it gets the same check as the bytes themselves.
 *
 * Returns the parts with blocked file parts removed, and the blocked hashes
 * (each already audited). The caller decides what a block means: refuse the
 * message, or keep it without the part.
 *
 * Call this BEFORE opening the save transaction: it reads on the shared pool.
 */
export async function screenFilePartsAgainstBlocklist(
  uiParts: UIMessage['parts'],
  context: { userId?: string | null } = {},
): Promise<{ parts: UIMessage['parts']; blockedHashes: string[] }> {
  const hashByPart = new Map<UIMessage['parts'][number], string>();
  for (const part of uiParts) {
    if (!isFilePart(part)) continue;
    const hash = filePartContentHash(part);
    if (hash) hashByPart.set(part, hash);
  }
  if (hashByPart.size === 0) return { parts: uiParts, blockedHashes: [] };

  const blocked = await findBlockedUploads([...hashByPart.values()], {
    entryPoint: 'chat-attachment',
    userId: context.userId ?? undefined, // null = no user in scope (system write)
  });
  if (blocked.size === 0) return { parts: uiParts, blockedHashes: [] };

  return {
    parts: uiParts.filter((part) => !blocked.has(hashByPart.get(part) ?? '')),
    blockedHashes: [...blocked],
  };
}

/**
 * Extract structured content data from UIMessage parts for database storage.
 * Callers screen the parts with `screenFilePartsAgainstBlocklist` first.
 */
export async function extractStructuredContentFromParts(uiParts: UIMessage['parts'], originalContent: string): Promise<string> {
  const textParts = uiParts
    .filter(isTextPart)
    .map(p => p.text || '');

  const filePartsData: PersistedFilePart[] = await Promise.all(
    uiParts
      .filter(isFilePart)
      .map(async (fp): Promise<PersistedFilePart> => {
        // Echoed back from a previous reconstruction (resend/regenerate resubmits
        // history containing our own presigned GET URL) — recover the stable
        // storageKey instead of persisting the URL, which expires in an hour.
        const echoedStorageKey = parseChatAttachmentStorageKey(fp.url);
        if (echoedStorageKey) {
          return { storageKey: echoedStorageKey, mediaType: fp.mediaType, filename: fp.filename };
        }
        const decoded = decodeDataUrl(fp.url);
        if (!decoded) {
          return { url: fp.url, mediaType: fp.mediaType, filename: fp.filename };
        }
        const mediaType = fp.mediaType || decoded.mediaType;
        const { storageKey } = await uploadChatAttachment(decoded.buffer, mediaType);
        return { storageKey, mediaType, filename: fp.filename };
      })
  );

  const dataPartsData: PersistedDataPart[] = uiParts
    .filter(isDataPart)
    .map(p => {
      const dp = p as { type: string; id?: unknown; data?: unknown };
      return {
        type: dp.type,
        ...(typeof dp.id === 'string' ? { id: dp.id } : {}),
        data: dp.data,
      };
    });

  const partsOrder = uiParts.map((p, i) => ({
    index: i,
    type: p.type,
    toolCallId: isToolInvocationPart(p) ? p.toolCallId : undefined,
  }));

  return JSON.stringify({
    textParts,
    ...(filePartsData.length > 0 ? { fileParts: filePartsData } : {}),
    ...(dataPartsData.length > 0 ? { dataParts: dataPartsData } : {}),
    partsOrder,
    originalContent,
  });
}

/**
 * Thrown by the message repository's private raw savers
 * (apps/web/src/lib/repositories/message-repository.ts — the savers moved
 * there from this module in the Agent-Session SSoT epic, Phase 2) when a
 * client-supplied message id collides with a row that belongs to a DIFFERENT
 * conversation — the scoped upsert's `where` clause makes Postgres skip the
 * conflicting write entirely (never overwrite/re-parent it), and this is what
 * turns that silent no-op into a caller-visible failure instead of a save that
 * looks successful but never happened.
 */
export class MessageConversationConflictError extends Error {
  constructor(
    public readonly messageId: string,
    public readonly conversationId: string,
  ) {
    super(`Message id ${messageId} already belongs to a different conversation than ${conversationId}`);
    this.name = 'MessageConversationConflictError';
  }
}

/**
 * Convert Global Assistant database message to UIMessage format
 */
export async function convertGlobalAssistantMessageToUIMessage(dbMessage: GlobalAssistantMessage): Promise<UIMessage> {
  const parsed = parseStructuredContent(dbMessage.content);
  if (parsed) {
    debugLogAI('Global Assistant: Reconstructing message with structured content', {
      textPartsCount: parsed.textParts.length,
      totalPartsCount: parsed.partsOrder.length
    });

    try {
      const structured = await reconstructFromStructuredContent(dbMessage, parsed);
      return { ...structured, userId: dbMessage.userId, status: dbMessage.status } as ExtendedUIMessage;
    } catch (error) {
      loggers.ai.error('Failed to reconstruct structured global assistant message content', error as Error, { messageId: dbMessage.id });
      return {
        id: dbMessage.id,
        role: dbMessage.role as 'user' | 'assistant' | 'system',
        parts: [{ type: 'text' as const, text: parsed.originalContent || '' }],
        createdAt: dbMessage.createdAt,
        editedAt: dbMessage.editedAt,
        messageType: dbMessage.messageType || 'standard',
        userId: dbMessage.userId,
        status: dbMessage.status,
      } as ExtendedUIMessage;
    }
  }

  // Simple text message. A 'streaming' row's content is '' here — the empty text part below
  // is already graceful (renders as nothing, not an error); `status` lets callers filter or
  // flag it explicitly instead of guessing from empty content.
  return {
    id: dbMessage.id,
    role: dbMessage.role as 'user' | 'assistant' | 'system',
    parts: plainRowParts(dbMessage),
    createdAt: dbMessage.createdAt,
    editedAt: dbMessage.editedAt,
    messageType: dbMessage.messageType || 'standard',
    userId: dbMessage.userId,
    status: dbMessage.status,
  } as ExtendedUIMessage;
}

const isUnheardNote = (message: UIMessage): boolean => (message as ExtendedUIMessage).source === VOICE_UNHEARD_MESSAGE_SOURCE;

/**
 * Sanitize messages before passing to convertToModelMessages
 * - Drops system-role messages: the authoritative system prompt is always supplied via the
 *   `system:` option at every call site, so a system-role message in the array is never needed
 *   and trips the AI SDK's prompt-injection warning ("System messages in the prompt or messages
 *   fields can be a security risk..."), which floods logs inside agent retry loops.
 * - Drops the line that says a call could not be written down: it is for the reader, and nobody said it.
 * - Filters out tool parts without results to prevent "input-available" state errors.
 * - Leaves out the line diff an edit stores for its card, whether or not its tool is loaded this turn.
 */
export function sanitizeMessagesForModel(msgs: UIMessage[]): UIMessage[] {
  return msgs.filter(message => message.role !== 'system' && !isUnheardNote(message)).map(message => ({
    ...message,
    parts: message.parts?.filter(part => {
      // Keep text parts
      if (part.type === 'text') return true;

      // Keep file parts (image attachments for vision)
      if (part.type === 'file') return true;

      // For tool parts, only keep those with results
      if (isToolInvocationPart(part)) {
        // Only include tool parts that have output (completed executions)
        return part.state === 'output-available' && 'output' in part && part.output !== undefined;
      }

      // Keep other part types (step-start, etc.)
      return true;
    }).map(part => {
      if (!('output' in part)) return part;
      const output = withoutStoredDiff(part.output);
      return output === part.output ? part : { ...part, output } as typeof part;
    }) || []
  }));
}
