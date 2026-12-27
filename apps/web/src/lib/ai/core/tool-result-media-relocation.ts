/**
 * Moves a tool result's images and files into a user message, for an
 * OpenAI-compatible endpoint whose tool messages take text only.
 *
 * Z.ai's OpenAPI (docs.z.ai/openapi.json) lists media (`image_url`, `file`,
 * `video_url`) under User Message `content[]` only; a Tool Message's `content`
 * is `oneOf: [string]`. @ai-sdk/openai-compatible 2.0.52 honours exactly that:
 * it JSON.stringifies every tool result into the tool message — an image
 * becomes megabytes of base64 text — while a user message's `file` parts go out
 * as real `image_url` / `file` content.
 *
 * So for the `glm` provider (provider-factory.ts) every run of consecutive tool
 * messages keeps its text and loses its media, and ONE user message carrying
 * that media follows the run. A request-time rewrite only: saved history keeps
 * its media parts, and the rewrite runs again on every request, so a result
 * saved on an earlier turn is delivered the same way as this turn's.
 *
 * Works on the language-model prompt (what a middleware's transformParams sees),
 * where the SDK has already turned a tool result's image-data / file-data
 * parts into `file` items. Types are derived from `ai`'s own public
 * `LanguageModelMiddleware`, which reaches this package directly.
 */
import type { LanguageModelMiddleware } from 'ai';

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['params'];
type Prompt = CallOptions['prompt'];
type Message = Prompt[number];

type ToolMessage = Extract<Message, { role: 'tool' }>;
type ToolResult = Extract<ToolMessage['content'][number], { type: 'tool-result' }>;
type ContentOutput = Extract<ToolResult['output'], { type: 'content' }>;
type ContentItem = ContentOutput['value'][number];

type UserMessage = Extract<Message, { role: 'user' }>;
type UserFilePart = Extract<UserMessage['content'][number], { type: 'file' }>;

/** Said in a tool result whose media now travels in the next user message. */
export const MEDIA_ATTACHED_NOTE =
  '[The images and files this tool returned are attached in the next message.]';

/**
 * Said in a tool result whose media was dropped because the provider refused
 * the request that carried it (tool-result-media-fallback.ts).
 */
export const MEDIA_REFUSED_NOTE =
  '[The images and files this tool returned could not be delivered: their provider refused them. To see them, call the tool again on a model that receives images in tool results.]';

/** The first part of the user message that carries a run's media. */
export function mediaUserMessageLabel(toolNames: readonly string[]): string {
  return `Images and files returned by ${toolNames.join(', ')}:`;
}

/** Anything in a tool result's content that carries bytes: a `file` item as the SDK shapes it, read structurally so a renamed variant still counts. */
interface MediaItem {
  readonly data: unknown;
  readonly mediaType: unknown;
  readonly filename?: unknown;
}

function isMediaItem(item: ContentItem): item is ContentItem & MediaItem {
  return 'data' in item && 'mediaType' in item;
}

/** The item as a user-message `file` part: just the bytes, nothing tool-specific. */
function toUserFilePart(item: ContentItem & MediaItem): UserFilePart {
  return {
    type: 'file',
    mediaType: item.mediaType,
    data: item.data,
    ...(typeof item.filename === 'string' ? { filename: item.filename } : {}),
  } as unknown as UserFilePart;
}

interface StrippedToolMessage {
  /** The same object when nothing changed, so untouched messages keep their identity. */
  message: Message;
  toolNames: string[];
  parts: UserFilePart[];
}

/** Takes the media out of every tool result in one tool message, leaving `note` behind. */
function stripToolMessageMedia(message: ToolMessage, note: string): StrippedToolMessage {
  let changed = false;
  const toolNames: string[] = [];
  const parts: UserFilePart[] = [];
  const content = message.content.map((part): ToolMessage['content'][number] => {
    if (part.type !== 'tool-result' || part.output.type !== 'content') return part;
    const media = part.output.value.filter(isMediaItem);
    if (media.length === 0) return part;
    changed = true;
    toolNames.push(part.toolName);
    parts.push(...media.map(toUserFilePart));
    const text = part.output.value.filter((item) => !isMediaItem(item));
    return { ...part, output: { type: 'content', value: [...text, { type: 'text', text: note }] } } as unknown as ToolResult;
  });
  return changed
    ? { message: { ...message, content } as Message, toolNames, parts }
    : { message: message as Message, toolNames, parts };
}

/** Whether any tool result in the prompt carries media. */
export function hasToolResultMedia(prompt: Prompt): boolean {
  return prompt.some(
    (message) =>
      message.role === 'tool' &&
      message.content.some(
        (part) => part.type === 'tool-result' && part.output.type === 'content' && part.output.value.some(isMediaItem),
      ),
  );
}

/**
 * Every tool result keeps its text and loses its media; one user message with
 * all of it follows each run of consecutive tool messages (parallel calls land
 * as several tool messages in a row, and a provider may require every tool
 * message to answer the tool calls before it without a user message between).
 * The same array when nothing changed.
 */
export function relocateToolResultMedia(prompt: Prompt): Prompt {
  if (!hasToolResultMedia(prompt)) return prompt;
  const out: Message[] = [];
  let pending: { toolNames: string[]; parts: UserFilePart[] } | null = null;
  const flush = () => {
    if (pending === null) return;
    out.push({
      role: 'user',
      content: [{ type: 'text', text: mediaUserMessageLabel(pending.toolNames) }, ...pending.parts],
    } as unknown as UserMessage);
    pending = null;
  };
  for (const message of prompt) {
    if (message.role !== 'tool') {
      flush();
      out.push(message);
      continue;
    }
    const stripped = stripToolMessageMedia(message, MEDIA_ATTACHED_NOTE);
    out.push(stripped.message);
    if (stripped.parts.length > 0) {
      pending ??= { toolNames: [], parts: [] };
      pending.toolNames.push(...stripped.toolNames);
      pending.parts.push(...stripped.parts);
    }
  }
  flush();
  return out as Prompt;
}

/**
 * Every tool result keeps its text and loses its media, with nothing attached
 * in its place: the retry after a provider refused the request that carried the
 * media. The same array when nothing changed.
 */
export function stripToolResultMedia(prompt: Prompt): Prompt {
  if (!hasToolResultMedia(prompt)) return prompt;
  return prompt.map((message) =>
    message.role === 'tool' ? stripToolMessageMedia(message, MEDIA_REFUSED_NOTE).message : message,
  ) as Prompt;
}

/**
 * The middleware that applies the relocation to every request (generate and
 * stream) before it reaches the provider SDK. Used for the `glm` provider in
 * provider-factory.ts, paired with withToolResultMediaFallback.
 */
export const toolResultMediaAsUserMessage: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  transformParams: async ({ params }) => ({ ...params, prompt: relocateToolResultMedia(params.prompt) }),
};
