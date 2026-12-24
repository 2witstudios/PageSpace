/**
 * The per-result bound on tool outputs in stored assistant messages (CHAT-6).
 *
 * Kept apart from message-utils (which pulls in storage and content-safety)
 * so every writer — the chat turns, the v1 route, voice — imports the same
 * small module, and a test that mocks message-utils still runs the real cap.
 */
import type { UIMessage } from 'ai';
import { capToolOutput } from '@pagespace/lib/ai/tool-output-cap';
import { withoutStoredSandboxImage } from './sandbox-file-output';

/**
 * Most serialized characters one tool output may occupy in a stored message
 * (`messages.toolResults` and the emitted parts). One agent turn is one row
 * and clients page rows by count, not bytes, so an unbounded output makes the
 * row — and every reload and replay of it — unbounded too. Media bytes are not
 * counted (see `capToolOutput`).
 *
 * Outputs only. A tool call's input is what the model wrote, so the model's
 * output-token limit already bounds it, and truncating it would change the
 * call the transcript records. CHAT-6 bounds results.
 */
export const PERSISTED_TOOL_OUTPUT_MAX_CHARS = 256 * 1024;

/**
 * One tool output as it is stored: within PERSISTED_TOOL_OUTPUT_MAX_CHARS, and
 * without the bytes of an image read from a sandbox (the file is still there to
 * read again). Every writer of stored tool results uses this.
 */
export const toStoredToolOutput = (output: unknown): unknown =>
  capToolOutput(withoutStoredSandboxImage(output), PERSISTED_TOOL_OUTPUT_MAX_CHARS);

/**
 * The message with every tool part's `output` as `toStoredToolOutput` keeps it. Returns the message itself when nothing was
 * over budget. Every terminal write of an assistant message goes through this
 * (via buildAssistantPersistencePayload, or directly), so the parts a live
 * client receives in the emit match what a history read returns.
 */
export function capToolPartOutputs<T extends UIMessage>(message: T): T {
  if (!message.parts) return message;
  let changed = false;
  const parts = message.parts.map((part) => {
    if (!part.type.startsWith('tool-') || !('output' in part)) return part;
    const capped = toStoredToolOutput(part.output);
    if (capped === part.output) return part;
    changed = true;
    return { ...part, output: capped };
  });
  return changed ? { ...message, parts } : message;
}
