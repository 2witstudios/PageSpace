import { describe, it } from 'vitest';
import { APICallError, RetryError } from 'ai';
import { assert } from '@/test/riteway';
import { isContextOverflowError, contextOverflowLimitTokens } from '../context-overflow-error';

/**
 * The provider error shapes below are the bodies each API actually returns for a prompt
 * that does not fit, wrapped the way the AI SDK provider packages wrap them: an
 * APICallError carrying the HTTP status, the provider's message and the raw body.
 */
const apiError = (statusCode: number, message: string, responseBody: string) =>
  new APICallError({
    message,
    url: 'https://provider.example/v1/chat',
    requestBodyValues: {},
    statusCode,
    responseBody,
    isRetryable: false,
  });

const anthropicTooLong = apiError(
  400,
  'prompt is too long: 208310 tokens > 200000 maximum',
  '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 208310 tokens > 200000 maximum"}}',
);

const anthropicInputPlusMaxTokens = apiError(
  400,
  'input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again',
  '{"type":"error","error":{"type":"invalid_request_error","message":"input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again"}}',
);

const anthropicRequestTooLarge = apiError(
  413,
  'Request exceeds the maximum size',
  '{"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
);

const openAiChat = apiError(
  400,
  "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens (134000 in the messages, 1000 in the functions). Please reduce the length of the messages or functions.",
  '{"error":{"message":"This model\'s maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens (134000 in the messages, 1000 in the functions). Please reduce the length of the messages or functions.","type":"invalid_request_error","param":"messages","code":"context_length_exceeded"}}',
);

const openAiResponses = apiError(
  400,
  'Your input exceeds the context window of this model. Please adjust your input and try again.',
  '{"error":{"message":"Your input exceeds the context window of this model. Please adjust your input and try again.","type":"invalid_request_error","param":"input","code":"context_length_exceeded"}}',
);

const gemini = apiError(
  400,
  'The input token count (1196032) exceeds the maximum number of tokens allowed (1048576).',
  '{"error":{"code":400,"message":"The input token count (1196032) exceeds the maximum number of tokens allowed (1048576).","status":"INVALID_ARGUMENT"}}',
);

const openRouter = apiError(
  400,
  "This endpoint's maximum context length is 200000 tokens. However, you requested about 213000 tokens (205000 of text input, 8000 in the output). Please reduce the length of either one, or use the \"middle-out\" transform to compress your prompt automatically.",
  '{"error":{"message":"This endpoint\'s maximum context length is 200000 tokens. However, you requested about 213000 tokens (205000 of text input, 8000 in the output). Please reduce the length of either one, or use the \\"middle-out\\" transform to compress your prompt automatically.","code":400,"metadata":{"provider_name":null}}}',
);

const xai = apiError(
  400,
  "This model's maximum prompt length is 131072 but the request contains 145000 tokens.",
  '{"code":"Client specified an invalid argument","error":"This model\'s maximum prompt length is 131072 but the request contains 145000 tokens."}',
);

const mistral = apiError(
  400,
  'Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length',
  '{"object":"error","message":"Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length","type":"invalid_request_error","code":3051}',
);

const ollama = apiError(
  400,
  'the input length exceeds the context length',
  '{"error":{"message":"the input length exceeds the context length","type":"invalid_request_error","param":null,"code":null}}',
);

const ollamaLegacy = apiError(500, 'prompt too long; exceeded max context length by 1200 tokens', '{"error":"prompt too long; exceeded max context length by 1200 tokens"}');

const lmStudio = apiError(
  400,
  'Trying to keep the first 9000 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input',
  '{"error":"Trying to keep the first 9000 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input"}',
);

const lmStudioKeep = apiError(
  400,
  'The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input',
  '{"error":"The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input"}',
);

/** A provider package that leaves the SDK's generic message and puts the detail only in the body. */
const genericMessageBodyOnly = apiError(
  400,
  'Bad Request',
  '{"error":{"message":"maximum context length exceeded","code":"context_length_exceeded"}}',
);

// ── Negative controls: errors that mention tokens or size but are NOT the prompt overflowing ──

const openAiTpmRateLimit = apiError(
  429,
  'Request too large for gpt-4o in organization org-abc on tokens per min (TPM): Limit 30000, Requested 45000. The input or output tokens must be reduced in order to run successfully.',
  '{"error":{"message":"Request too large for gpt-4o in organization org-abc on tokens per min (TPM): Limit 30000, Requested 45000.","type":"tokens","param":null,"code":"rate_limit_exceeded"}}',
);

const anthropicOutputCap = apiError(
  400,
  'max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-5',
  '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-5"}}',
);

const anthropicOverloaded = apiError(529, 'Overloaded', '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}');
const unauthorized = apiError(401, 'invalid x-api-key', '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');

describe('isContextOverflowError', () => {
  const positives: Array<[string, unknown]> = [
    ['Anthropic "prompt is too long"', anthropicTooLong],
    ['Anthropic input + max_tokens over the context limit', anthropicInputPlusMaxTokens],
    ['OpenAI chat context_length_exceeded', openAiChat],
    ['OpenAI Responses context window', openAiResponses],
    ['Gemini input token count over the maximum', gemini],
    ['OpenRouter endpoint maximum context length', openRouter],
    ['xAI maximum prompt length', xai],
    ['Mistral too large for the maximum context length', mistral],
    ['Ollama input exceeds the context length', ollama],
    ['older Ollama "exceeded max context length"', ollamaLegacy],
    ['LM Studio context overflow', lmStudio],
    ['LM Studio tokens to keep over the context length', lmStudioKeep],
    ['a generic message with the code only in the response body', genericMessageBodyOnly],
  ];

  for (const [name, error] of positives) {
    it(`recognises ${name}`, () => {
      assert({
        given: `the ${name} error`,
        should: 'classify it as a context overflow',
        actual: isContextOverflowError(error),
        expected: true,
      });
    });
  }

  it('looks through the SDK retry wrapper and an error cause', () => {
    const retried = new RetryError({ message: 'Failed after 3 attempts', reason: 'maxRetriesExceeded', errors: [anthropicOverloaded, openAiChat] });
    const wrapped = new Error('stream failed', { cause: gemini });
    assert({
      given: 'a RetryError whose last error is an overflow, and an Error caused by one',
      should: 'classify both as a context overflow',
      actual: [isContextOverflowError(retried), isContextOverflowError(wrapped)],
      expected: [true, true],
    });
  });

  const negatives: Array<[string, unknown]> = [
    ['an OpenAI tokens-per-minute 429 that says "Request too large"', openAiTpmRateLimit],
    ['an Anthropic max_tokens over the OUTPUT cap', anthropicOutputCap],
    ['an Anthropic overload', anthropicOverloaded],
    // A byte limit, usually from attachments: cutting text would not help, and "start a new
    // conversation" would be the wrong advice.
    ['an Anthropic 413 request_too_large (byte size, not tokens)', anthropicRequestTooLarge],
    ['an auth failure', unauthorized],
    ['our own route body limit message', new Error('Request body exceeded 10MB for /api/ai/chat')],
    ['an abort', new DOMException('The operation was aborted.', 'AbortError')],
    ['undefined', undefined],
    ['a bare string', 'context'],
  ];

  for (const [name, error] of negatives) {
    it(`does not classify ${name}`, () => {
      assert({
        given: name,
        should: 'not classify it as a context overflow',
        actual: isContextOverflowError(error),
        expected: false,
      });
    });
  }
});

describe('contextOverflowLimitTokens', () => {
  it('reads the limit each provider reports', () => {
    assert({
      given: 'overflow errors that state the model limit',
      should: 'return that limit in tokens',
      actual: [anthropicTooLong, anthropicInputPlusMaxTokens, openAiChat, gemini, openRouter, xai, mistral, lmStudio].map(
        contextOverflowLimitTokens,
      ),
      expected: [200000, 200000, 128000, 1048576, 200000, 131072, 32768, 4096],
    });
  });

  it('returns undefined when the error states no limit or is not an overflow', () => {
    assert({
      given: 'an overflow with no number in it, and a non-overflow error',
      should: 'return undefined for both',
      actual: [contextOverflowLimitTokens(ollama), contextOverflowLimitTokens(anthropicOutputCap)],
      expected: [undefined, undefined],
    });
  });
});
