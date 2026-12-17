/**
 * Stage A's embedder: any OpenAI-compatible `/embeddings` endpoint. That one
 * shape covers every self-hosted server we'd run (Hugging Face TEI, Ollama,
 * vLLM, Infinity), so cloud, tenant and onprem differ only in the URL.
 *
 * Model: Qwen3-Embedding-0.6B. Queries carry its instruction prefix; documents
 * are embedded bare (per the model card).
 */

export const QWEN3_QUERY_INSTRUCTION =
  'Given a message to an AI assistant, retrieve the playbooks the assistant should follow to handle it';

export interface Embedder {
  /** Identifies the vector space: vectors from different models never mix. */
  readonly model: string;
  embedQuery(text: string, signal?: AbortSignal): Promise<number[]>;
  embedDocuments(texts: readonly string[], signal?: AbortSignal): Promise<number[][]>;
}

export interface EmbedderConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
}

interface EmbeddingsResponse {
  data?: { index?: number; embedding?: unknown }[];
}

export function createEmbedder({ baseUrl, model, apiKey, fetchImpl = fetch }: EmbedderConfig): Embedder {
  const url = `${baseUrl.replace(/\/+$/, '')}/embeddings`;

  async function embed(input: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, input }),
      signal,
    });
    if (!response.ok) throw new Error(`Embeddings request failed: HTTP ${response.status}`);
    const body = (await response.json()) as EmbeddingsResponse;
    const rows = body.data ?? [];
    if (rows.length !== input.length) {
      throw new Error(`Embeddings response had ${rows.length} vectors, expected ${input.length}`);
    }
    const vectors: number[][] = new Array(input.length);
    rows.forEach((row, position) => {
      const index = typeof row.index === 'number' ? row.index : position;
      if (!Array.isArray(row.embedding) || !row.embedding.every((n) => typeof n === 'number')) {
        throw new Error('Embeddings response had a malformed vector');
      }
      vectors[index] = row.embedding as number[];
    });
    return vectors;
  }

  return {
    model,
    async embedQuery(text, signal) {
      const [vector] = await embed([`Instruct: ${QWEN3_QUERY_INSTRUCTION}\nQuery:${text}`], signal);
      return vector;
    },
    embedDocuments(texts, signal) {
      return texts.length === 0 ? Promise.resolve([]) : embed(texts, signal);
    },
  };
}
