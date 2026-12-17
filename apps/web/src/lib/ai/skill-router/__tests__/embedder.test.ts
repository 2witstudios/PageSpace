import { describe, it, expect, vi } from 'vitest';
import { createEmbedder, QWEN3_QUERY_INSTRUCTION } from '../embedder';

const okJson = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('createEmbedder (OpenAI-compatible /embeddings)', () => {
  it('posts the inputs to {baseUrl}/embeddings and returns vectors in input order', async () => {
    const fetchImpl = vi.fn(async () =>
      okJson({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }),
    );
    const embedder = createEmbedder({ baseUrl: 'http://emb:80/v1/', model: 'qwen3-embedding:0.6b', fetchImpl });
    const vectors = await embedder.embedDocuments(['a', 'b']);
    expect(vectors).toEqual([[1, 0], [0, 1]]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://emb:80/v1/embeddings');
    expect(JSON.parse(init.body as string)).toEqual({ model: 'qwen3-embedding:0.6b', input: ['a', 'b'] });
  });

  it('prefixes queries with the Qwen3 retrieval instruction and leaves documents bare', async () => {
    const fetchImpl = vi.fn(async () => okJson({ data: [{ index: 0, embedding: [1] }] }));
    const embedder = createEmbedder({ baseUrl: 'http://emb/v1', model: 'm', fetchImpl });
    await embedder.embedQuery('build a site');
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.input).toEqual([`Instruct: ${QWEN3_QUERY_INSTRUCTION}\nQuery:build a site`]);
  });

  it('sends a bearer key when one is configured', async () => {
    const fetchImpl = vi.fn(async () => okJson({ data: [{ index: 0, embedding: [1] }] }));
    await createEmbedder({ baseUrl: 'http://e/v1', model: 'm', apiKey: 'k', fetchImpl }).embedDocuments(['x']);
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
  });

  it('throws on a non-2xx response or a malformed body (the caller fails open)', async () => {
    const bad = createEmbedder({ baseUrl: 'http://e', model: 'm', fetchImpl: async () => new Response('no', { status: 503 }) });
    await expect(bad.embedDocuments(['x'])).rejects.toThrow(/503/);
    const malformed = createEmbedder({ baseUrl: 'http://e', model: 'm', fetchImpl: async () => okJson({ data: [] }) });
    await expect(malformed.embedDocuments(['x'])).rejects.toThrow(/expected 1/);
  });

  it('passes the abort signal through', async () => {
    const fetchImpl = vi.fn(async () => okJson({ data: [{ index: 0, embedding: [1] }] }));
    const controller = new AbortController();
    await createEmbedder({ baseUrl: 'http://e', model: 'm', fetchImpl }).embedDocuments(['x'], controller.signal);
    expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].signal).toBe(controller.signal);
  });
});
