/**
 * The judge's and labelers' model calls: OpenRouter's OpenAI-compatible chat
 * endpoint over plain fetch (no SDK, so the scripts workspace needs no AI
 * dependency). Response caching is never requested: repeated judgments must
 * be fresh samples.
 */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOptions {
  apiKey: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  /** Ask for a JSON object back (models that support it). */
  json?: boolean;
  fetchImpl?: typeof fetch;
  retries?: number;
}

export interface ChatResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export async function chat(model: string, messages: ChatMessage[], options: ChatOptions): Promise<ChatResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${options.baseUrl ?? 'https://openrouter.ai/api/v1'}/chat/completions`;
  const body = JSON.stringify({
    model,
    messages,
    temperature: options.temperature ?? 0,
    max_tokens: options.maxTokens ?? 1024,
    ...(options.json && { response_format: { type: 'json_object' } }),
  });
  let lastError: unknown;
  for (let attempt = 0; attempt <= (options.retries ?? 3); attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
        body,
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 200)}`);
      if (!res.ok) throw Object.assign(new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`), { fatal: true });
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      return {
        text: json.choices?.[0]?.message?.content ?? '',
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      };
    } catch (error) {
      lastError = error;
      if ((error as { fatal?: boolean }).fatal) break;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Run `tasks` with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await task(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return results;
}
