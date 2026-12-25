/**
 * Recognises a provider telling us the prompt does not fit the model's context window.
 *
 * Every provider says it differently, and the AI SDK hands all of them over as an ordinary
 * `APICallError` (or wrapped in a `RetryError`, or as the `cause` of another error), so
 * without this a transcript that outgrew the window looked like any other provider failure:
 * retried from scratch with the same oversized prompt, then ended with a generic error the
 * user could do nothing about. The retry shell (run-agent-with-retry.ts) uses this to cut
 * the context and try once more instead (CHAT-7).
 *
 * Pure: reads only the error object. The phrases are each provider's own wording, matched
 * narrowly so a rate limit that mentions tokens ("Request too large ... tokens per min") or an
 * output cap ("max_tokens ... maximum allowed number of output tokens") is never mistaken for
 * the prompt overflowing.
 */

const OVERFLOW_PATTERNS: readonly RegExp[] = [
  // Anthropic
  /prompt is too long/,
  /input length and `?max_tokens`? exceed context limit/,
  // Not Anthropic's 413 `request_too_large`: that is a byte limit, usually hit by attachments,
  // which cutting text would not fix — it stays an ordinary provider error.
  // OpenAI (Chat Completions and Responses) and every OpenAI-compatible server
  /context_length_exceeded/,
  /maximum context length/,
  /exceeds the context window/,
  // Google Gemini
  /input token count.*exceeds the maximum number of tokens/,
  // xAI
  /maximum prompt length is \d+/,
  // Ollama (current, then older releases)
  /input length exceeds the context length/,
  /exceeded max context length/,
  // LM Studio
  /context the overflows/,
  /loaded with context length of only/,
  /greater than the context length/,
];

/** The numbers each provider states as the model's limit, in the order to try them. */
const LIMIT_PATTERNS: readonly RegExp[] = [
  /tokens > ([\d,]+) maximum/, // Anthropic: "208310 tokens > 200000 maximum"
  /exceed context limit: [\d,]+ \+ [\d,]+ > ([\d,]+)/, // Anthropic: "188240 + 21333 > 200000"
  /maximum context length is ([\d,]+)/, // OpenAI, OpenRouter, vLLM
  /maximum number of tokens allowed \(([\d,]+)\)/, // Gemini
  /maximum prompt length is ([\d,]+)/, // xAI
  /context length of only ([\d,]+)/, // LM Studio
  /with ([\d,]+) maximum context length/, // Mistral
];

interface ErrorFields {
  message?: unknown;
  code?: unknown;
  statusCode?: unknown;
  responseBody?: unknown;
  cause?: unknown;
  lastError?: unknown;
  errors?: unknown;
}

const asFields = (error: unknown): ErrorFields | null =>
  typeof error === 'object' && error !== null ? (error as ErrorFields) : null;

/**
 * The provider errors this error stands for: itself, then whatever it wraps. A `RetryError`
 * keeps every attempt's error (the last is the one that decided the outcome); other wrappers
 * keep the original under `cause`. Bounded so a cyclic `cause` chain cannot loop.
 */
export function candidateErrors(error: unknown): ErrorFields[] {
  const out: ErrorFields[] = [];
  const queue: unknown[] = [error];
  while (queue.length > 0 && out.length < 8) {
    const fields = asFields(queue.shift());
    if (!fields || out.includes(fields)) continue;
    out.push(fields);
    if (fields.lastError !== undefined) queue.push(fields.lastError);
    if (Array.isArray(fields.errors)) queue.push(...fields.errors);
    if (fields.cause !== undefined) queue.push(fields.cause);
  }
  return out;
}

/** The lower-cased text a provider put in this error: its message and its raw body. */
function errorText(fields: ErrorFields): string {
  const parts = [fields.message, fields.responseBody].filter((value): value is string => typeof value === 'string');
  return parts.join('\n').toLowerCase();
}

/** The one provider error in this chain that reports an overflow, if any. */
function overflowError(error: unknown): ErrorFields | undefined {
  return candidateErrors(error).find((fields) => {
    // A 429 is always a rate limit, even when its message says the request was too large
    // for the per-minute token budget: cutting the prompt is not the fix for it.
    if (fields.statusCode === 429) return false;
    const text = errorText(fields);
    return text.length > 0 && OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
  });
}

/** Whether this error is a provider refusing the prompt because it exceeds the context window. */
export function isContextOverflowError(error: unknown): boolean {
  return overflowError(error) !== undefined;
}

/**
 * The context limit, in tokens, the provider stated in an overflow error — undefined when the
 * error is not an overflow or names no limit. Lets the recovery cut to the model's real limit
 * when our own window table over-estimates it (a local model loaded with a short context).
 */
export function contextOverflowLimitTokens(error: unknown): number | undefined {
  const fields = overflowError(error);
  if (!fields) return undefined;
  const text = errorText(fields);
  for (const pattern of LIMIT_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      const limit = Number(match[1].replace(/,/g, ''));
      if (Number.isFinite(limit) && limit > 0) return limit;
    }
  }
  return undefined;
}
