import type { UIMessageChunk, UIMessageStreamWriter } from 'ai';

export interface PipeOptions {
  /** Drop the inner `start` envelope chunk (the caller owns the outer envelope). */
  suppressStart?: boolean;
  /** Drop the inner `finish` envelope chunk (the caller emits one finish at the very end). */
  suppressFinish?: boolean;
  /**
   * Drop inner `error` chunks. The retry shell owns error surfacing — a per-attempt
   * provider error must NOT reach the client mid-stream when we still intend to retry.
   */
  suppressError?: boolean;
  /**
   * Invoked the first time a non-framing CONTENT chunk is forwarded. Fires even if the
   * stream later throws, so the retry shell can refuse a from-scratch retry once content
   * is already on the wire (the append-only stream cannot retract it).
   */
  onContent?: () => void;
  /**
   * Observes every chunk the inner stream yields, before any suppression. The retry
   * shell uses it to see which step was still streaming when an abort landed, so the
   * interrupted step can be billed (see AbortedStepEstimate in run-agent-with-retry).
   */
  onChunk?: (chunk: UIMessageChunk) => void;
  /**
   * Receives the raw error behind each stream-level `error` chunk. streamText reports a provider
   * refusing a step (a context-length 400, say) ONLY as an `error` part — nothing throws, and the
   * chunk's text is redacted to a generic phrase — so this is the one place the retry shell can
   * see what went wrong (see isContextOverflowError). Tool input and output errors, which the
   * model can recover from within the run, are NOT reported here.
   */
  onStreamError?: (error: unknown) => void;
}

/** The SDK's own redacted default for every `errorText`; what the client always receives. */
const REDACTED_ERROR_TEXT = 'An error occurred.';

/**
 * Prefix of the per-error token `toUIMessageStream`'s `onError` returns when an observer is set.
 * The SDK calls `onError` for stream-level `error` parts AND for tool input/output errors, and
 * gives no other way to tell which chunk an error belongs to; the token travels in the chunk's
 * `errorText`, so the error is matched to its chunk, then the token is replaced by the redacted
 * text before anything is written.
 */
const ERROR_TOKEN_PREFIX = '__pagespace_stream_error_';

// Envelope/framing chunk types that carry no assistant content. Everything else
// (text-*, tool-*, reasoning-*, file, source-*, data-*) is "content" — once any of it
// reaches the client it cannot be retracted, so the retry shell must not re-stream it.
const FRAMING_CHUNK_TYPES = new Set<string>([
  'start',
  'finish',
  'start-step',
  'finish-step',
  'error',
  'message-metadata',
  'abort',
]);

/**
 * Pipes an AI result's UI message stream to a writer. The inner `start` chunk is
 * replaced with a bare `{ type: 'start' }` (its payload, incl. messageId, dropped) so
 * the outer createUIMessageStream's generateId/idInjectedStream stays the authoritative
 * source for the message ID.
 *
 * Write errors are swallowed so server-side processing (onFinish, DB save)
 * continues even when the client disconnects mid-stream.
 *
 * With no options the behavior is unchanged (forward a bare `start`, forward
 * everything else). The retry shell passes suppress* flags so it can run several
 * attempts under a single message envelope without emitting duplicate start/finish
 * chunks or leaking a per-attempt error that is about to be retried.
 *
 * Reports the first content chunk via `options.onContent` — the retry shell uses this to
 * refuse a from-scratch retry once content is already on the wire (which would otherwise
 * duplicate it, since the UI message stream is append-only). The callback fires even if
 * the stream subsequently throws.
 */
export async function pipeUIMessageStreamStrippingStart(
  aiResult: {
    toUIMessageStream(options?: { onError?: (error: unknown) => string }): AsyncIterable<UIMessageChunk>;
  },
  writer: UIMessageStreamWriter,
  options: PipeOptions = {},
): Promise<void> {
  let contentReported = false;
  const { onStreamError } = options;
  const errorsByToken = new Map<string, unknown>();
  let nextToken = 0;
  const stream = onStreamError
    ? aiResult.toUIMessageStream({
        onError: (error) => {
          const token = `${ERROR_TOKEN_PREFIX}${nextToken++}`;
          errorsByToken.set(token, error);
          return token;
        },
      })
    : aiResult.toUIMessageStream();
  for await (const raw of stream) {
    let chunk = raw;
    const errorText = 'errorText' in raw ? raw.errorText : undefined;
    if (typeof errorText === 'string' && errorsByToken.has(errorText)) {
      if (raw.type === 'error') onStreamError?.(errorsByToken.get(errorText));
      errorsByToken.delete(errorText);
      chunk = { ...raw, errorText: REDACTED_ERROR_TEXT } as UIMessageChunk;
    }
    options.onChunk?.(chunk);
    if (!contentReported && !FRAMING_CHUNK_TYPES.has(chunk.type)) {
      contentReported = true;
      options.onContent?.();
    }
    try {
      if (chunk.type === 'start') {
        if (!options.suppressStart) writer.write({ type: 'start' });
        continue;
      }
      if (chunk.type === 'finish' && options.suppressFinish) continue;
      if (chunk.type === 'error' && options.suppressError) continue;
      writer.write(chunk);
    } catch {
      // Client disconnected - continue processing to ensure onFinish fires
    }
  }
}
