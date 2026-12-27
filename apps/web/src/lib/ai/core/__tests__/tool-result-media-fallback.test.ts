/**
 * `withToolResultMediaFallback`: the one assumption no unit test can prove is
 * that Z.ai accepts a user message carrying a tool result's images and files
 * (its OpenAPI lists media under User Message content only). When the endpoint
 * refuses the request (4xx), the call is retried ONCE with the media stripped,
 * so a turn never ends worse than before the media was delivered at all.
 * Anything else — a 5xx, or a refusal when the prompt carried no media — is
 * rethrown untouched, and only the model id and status are ever logged.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { APICallError, type LanguageModelMiddleware } from 'ai';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { withToolResultMediaFallback } from '../tool-result-media-fallback';
import { MEDIA_REFUSED_NOTE } from '../tool-result-media-relocation';

type Model = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['model'];
type CallOptions = Parameters<Model['doGenerate']>[0];
type Prompt = CallOptions['prompt'];
type GenerateResult = Awaited<ReturnType<Model['doGenerate']>>;
type StreamResult = Awaited<ReturnType<Model['doStream']>>;

const PNG = 'iVBORw0KGgoAAAANSUhEUg==';

const apiError = (statusCode: number) =>
  new APICallError({
    message: `HTTP ${statusCode}: invalid messages`,
    url: 'https://api.z.ai/api/coding/paas/v4/chat/completions',
    requestBodyValues: {},
    statusCode,
  });

const withMedia: Prompt = [
  { role: 'user', content: [{ type: 'text', text: 'look' }] },
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'read_page', input: {} }] },
  {
    role: 'tool',
    content: [{
      type: 'tool-result', toolCallId: 't1', toolName: 'read_page',
      output: { type: 'content', value: [{ type: 'text', text: 'read_page returned:' }, { type: 'image-data', data: PNG, mediaType: 'image/png' }] },
    }],
  },
];

const withoutMedia: Prompt = [
  { role: 'user', content: [{ type: 'text', text: 'look' }] },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', toolName: 'list_pages', output: { type: 'json', value: { ok: true } } }] },
];

const callOptions = (prompt: Prompt): CallOptions => ({ prompt, tools: [] } as unknown as CallOptions);

/** A model whose first call fails as `first` says and whose second answers with a sentinel. */
function fakeModel(first: () => Promise<never>) {
  const generateSentinel: GenerateResult = { sentinel: 'generate' } as unknown as GenerateResult;
  const streamSentinel: StreamResult = { sentinel: 'stream' } as unknown as StreamResult;
  const doGenerate = vi.fn<Model['doGenerate']>().mockImplementationOnce(first).mockResolvedValue(generateSentinel);
  const doStream = vi.fn<Model['doStream']>().mockImplementationOnce(first).mockResolvedValue(streamSentinel);
  const supportedUrls: Model['supportedUrls'] = Promise.resolve({});
  const inner = { specificationVersion: 'v3', provider: 'glm', modelId: 'glm-5.4', supportedUrls, doGenerate, doStream } as unknown as Model;
  return { inner, doGenerate, doStream, generateSentinel, streamSentinel, supportedUrls };
}

describe('withToolResultMediaFallback', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([['generate', 'doGenerate', 'generateSentinel'], ['stream', 'doStream', 'streamSentinel']] as const)(
    'retries %s once without the media when the endpoint refuses the request with a 4xx', async (_name, method, sentinelKey) => {
      const fake = fakeModel(async () => { throw apiError(400); });
      const warn = vi.spyOn(loggers.ai, 'warn').mockImplementation(() => undefined);
      const model = withToolResultMediaFallback(fake.inner);

      const result = await model[method](callOptions(withMedia));

      expect(result).toBe(fake[sentinelKey]);
      expect(fake[method]).toHaveBeenCalledTimes(2);
      const retryPrompt = fake[method].mock.calls[1][0].prompt;
      expect(JSON.stringify(retryPrompt)).not.toContain(PNG);
      expect(JSON.stringify(retryPrompt)).toContain(MEDIA_REFUSED_NOTE);
      // The messages with no media are the very same objects: nothing was rebuilt.
      expect(retryPrompt[0]).toBe(withMedia[0]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][1]).toEqual(expect.objectContaining({ model: 'glm-5.4', statusCode: 400 }));
    },
  );

  it('treats a 422 as a refusal too', async () => {
    const fake = fakeModel(async () => { throw apiError(422); });
    vi.spyOn(loggers.ai, 'warn').mockImplementation(() => undefined);
    await withToolResultMediaFallback(fake.inner).doGenerate(callOptions(withMedia));
    expect(fake.doGenerate).toHaveBeenCalledTimes(2);
  });

  it.each([500, 429, 401])('rethrows HTTP %s untouched: a server, rate or auth problem is not about the media', async (statusCode) => {
    const fake = fakeModel(async () => { throw apiError(statusCode); });
    await expect(withToolResultMediaFallback(fake.inner).doGenerate(callOptions(withMedia))).rejects.toMatchObject({ statusCode });
    expect(fake.doGenerate).toHaveBeenCalledTimes(1);
  });

  it('does not retry a refusal when the prompt carried no tool-result media', async () => {
    const fake = fakeModel(async () => { throw apiError(400); });
    await expect(withToolResultMediaFallback(fake.inner).doGenerate(callOptions(withoutMedia))).rejects.toMatchObject({ statusCode: 400 });
    expect(fake.doGenerate).toHaveBeenCalledTimes(1);
  });

  it('rethrows a non-API error untouched', async () => {
    const fake = fakeModel(async () => { throw new TypeError('fetch failed'); });
    await expect(withToolResultMediaFallback(fake.inner).doStream(callOptions(withMedia))).rejects.toThrow('fetch failed');
    expect(fake.doStream).toHaveBeenCalledTimes(1);
  });

  it('passes a successful call straight through and keeps the model identity', async () => {
    const fake = fakeModel(async () => { throw new Error('not reached'); });
    fake.doGenerate.mockReset().mockResolvedValue(fake.generateSentinel);
    const model = withToolResultMediaFallback(fake.inner);

    const options = callOptions(withMedia);
    expect(await model.doGenerate(options)).toBe(fake.generateSentinel);
    expect(fake.doGenerate).toHaveBeenCalledTimes(1);
    expect(fake.doGenerate.mock.calls[0][0]).toBe(options);
    expect(model).toMatchObject({ specificationVersion: 'v3', provider: 'glm', modelId: 'glm-5.4' });
    expect(model.supportedUrls).toBe(fake.supportedUrls);
  });
});
