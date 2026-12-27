/**
 * A safety net for the one assumption no unit test can prove: that Z.ai's
 * endpoint accepts a user message carrying a tool result's images and files
 * (its OpenAPI lists media under User Message `content[]` only, for the
 * GLM-5.4 and GLM-5.3-Flash series). If the endpoint refuses such a request
 * with a 4xx, the call is retried ONCE with the media stripped, so a turn ends
 * no worse than before the media was delivered at all — and never with base64
 * text in the context. Anything else (a 5xx, a rate limit, an auth failure, or a
 * refusal when the prompt carried no media) is rethrown untouched. Only the
 * model id and status code are ever logged, never message content.
 *
 * This has to wrap the model rather than be a middleware: a middleware's
 * `wrapGenerate`/`wrapStream` receive a `doGenerate()` bound to the already
 * transformed params, so there is no way to re-run with different params from
 * inside one.
 */
import { APICallError, type LanguageModelMiddleware } from 'ai';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { hasToolResultMedia, stripToolResultMedia } from './tool-result-media-relocation';

/**
 * The model a middleware sees. `ai`'s `LanguageModel` is a union (a model id or
 * a V2 model besides V3), so the V3 type — the one `wrapLanguageModel` takes and
 * returns — is taken from the public middleware instead of from
 * `@ai-sdk/provider`, which only reaches this package transitively.
 */
type Model = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['model'];
type CallOptions = Parameters<Model['doGenerate']>[0];
type Prompt = CallOptions['prompt'];

/** Z.ai's documented validation-refusal codes; a 5xx or 429 is not about the media. */
const REFUSAL_STATUS_CODES: ReadonlySet<number> = new Set([400, 422]);

function isMediaRefusal(error: unknown, prompt: Prompt): error is APICallError {
  if (!APICallError.isInstance(error)) return false;
  const statusCode = error.statusCode;
  return typeof statusCode === 'number' && REFUSAL_STATUS_CODES.has(statusCode) && hasToolResultMedia(prompt);
}

/**
 * Wraps a language model so that a 4xx refusal of a prompt carrying tool-result
 * media is retried once without it. The model's identity (provider, model id,
 * supportedUrls, specification version) is preserved.
 */
export function withToolResultMediaFallback(model: Model): Model {
  /** Shared by doGenerate and doStream: `call` is the inner method to invoke. */
  async function withFallback<T>(options: CallOptions, call: (options: CallOptions) => PromiseLike<T>): Promise<T> {
    try {
      return await call(options);
    } catch (error) {
      if (!isMediaRefusal(error, options.prompt)) throw error;
      loggers.ai.warn('Provider refused tool-result media; retrying without it', {
        model: model.modelId,
        provider: model.provider,
        statusCode: error.statusCode,
      });
      return await call({ ...options, prompt: stripToolResultMedia(options.prompt) });
    }
  }
  return {
    ...model,
    doGenerate: (options) => withFallback(options, model.doGenerate),
    doStream: (options) => withFallback(options, model.doStream),
  };
}
