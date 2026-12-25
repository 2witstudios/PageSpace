/**
 * The `fetch` the OpenRouter provider uses when a call runs on the person's own key (ADR 0009). It never
 * holds the key: each request the AI SDK makes becomes one `requestInference` — a fresh one-use grant over
 * the exact body — and the Response that comes back IS OpenRouter's answer, streamed through the
 * credential plane with the key scrubbed.
 *
 * A request that cannot run on the person's key is answered with an OpenRouter-shaped error the SDK
 * surfaces as the turn's error, so the person reads why. It is never sent anywhere else: there is no path
 * from here to PageSpace's own key (I7).
 */
import type { AccountAuthority, InferenceRefusal } from '@pagespace/lib/agent-accounts/account-authority-executor';
import type { ConversationId, RunId, SessionId, UserId } from '@pagespace/lib/agent-accounts/grant';
import { INFERENCE_URL } from '@pagespace/lib/agent-accounts/inference/model-key';
import { BYOK_UNAVAILABLE_MESSAGE } from './byok-responses';

export type PlaneInferenceContext = {
  readonly userId: string;
  readonly sessionId: string | null;
  readonly conversationId: string;
  readonly runId: string;
};

type FetchInput = Parameters<typeof fetch>[0];

const urlOf = (input: FetchInput) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** What the person is told, per refusal. None of it names an account id or anything an agent could use. */
export const BYOK_REFUSALS: Record<InferenceRefusal['reason'], { readonly status: number; readonly message: string }> = {
  no_model_key: { status: 403, message: 'Your OpenRouter key is not available any more (it was removed or revoked). Add it again in Settings → AI.' },
  request_refused: { status: 400, message: 'This request could not be sent with your OpenRouter key.' },
  limits_exceeded: { status: 429, message: 'Your OpenRouter key reached its PageSpace limit for this hour. Try again shortly.' },
  refused: { status: 403, message: 'The credential plane refused this call on your OpenRouter key.' },
  upstream_unreachable: { status: 502, message: 'OpenRouter could not be reached with your key.' },
  audit_unavailable: { status: 503, message: 'Your OpenRouter key cannot be used right now (the audit log is unavailable). Nothing was sent.' },
  plane_unavailable: { status: 503, message: 'Your OpenRouter key cannot be used right now (the credential plane is unavailable). Nothing was sent.' },
  // Not a 5xx: the AI SDK retries 408/409/429/5xx on its own, and a call that may already have run (and been billed
  // by OpenRouter) on the person's key must never be sent again automatically. 424 is not retried.
  outcome_unknown: { status: 424, message: 'The call on your OpenRouter key did not finish; it may have been billed by OpenRouter.' },
};

export function byokErrorResponse(reason: InferenceRefusal['reason'] | 'byok_unavailable'): Response {
  const copy = reason === 'byok_unavailable' ? { status: 503, message: BYOK_UNAVAILABLE_MESSAGE } : BYOK_REFUSALS[reason];
  return new Response(JSON.stringify({ error: { message: copy.message, code: copy.status, metadata: { byok: reason } } }), { status: copy.status, headers: { 'content-type': 'application/json' } });
}

const isRefusal = (reason: string): reason is InferenceRefusal['reason'] => Object.prototype.hasOwnProperty.call(BYOK_REFUSALS, reason);

/**
 * What we answered when the call that decided this error was refused on the person's key; null for any other
 * error. A retried call keeps every attempt's error, and only the last one is why it failed.
 */
export function byokRefusalMessage(error: unknown): string | null {
  const { lastError, responseBody } = (error ?? {}) as { lastError?: unknown; responseBody?: unknown };
  if (lastError !== undefined) return byokRefusalMessage(lastError);
  const reason = byokReason(responseBody);
  if (reason === null) return null;
  return reason === 'byok_unavailable' ? BYOK_UNAVAILABLE_MESSAGE : BYOK_REFUSALS[reason].message;
}

/** The reason in an answer byokErrorResponse wrote; null for any other body. */
function byokReason(responseBody: unknown): InferenceRefusal['reason'] | 'byok_unavailable' | null {
  if (typeof responseBody !== 'string') return null;
  try {
    const reason: unknown = JSON.parse(responseBody)?.error?.metadata?.byok;
    return typeof reason === 'string' && (reason === 'byok_unavailable' || isRefusal(reason)) ? reason : null;
  } catch {
    // Not ours: byokErrorResponse always answers JSON.
    return null;
  }
}

/**
 * Whether a failed model call certainly cost nothing: every attempt was refused before the model ran, by us or by a
 * 4xx from OpenRouter (a wrong key, no credit, an unknown model). A timeout, a 5xx or a lost answer may have been billed.
 */
export function refusedBeforeModel(error: unknown): boolean {
  const { errors, statusCode, responseBody } = (error ?? {}) as { errors?: unknown; statusCode?: unknown; responseBody?: unknown };
  if (Array.isArray(errors)) return errors.length > 0 && errors.every(refusedBeforeModel);
  const reason = byokReason(responseBody);
  if (reason !== null) return reason !== 'outcome_unknown';
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 && statusCode !== 408;
}

async function bodyText(input: FetchInput, init: RequestInit | undefined): Promise<string | null> {
  const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return null;
}

export function createPlaneInferenceFetch({ authority, context }: { readonly authority: AccountAuthority | null; readonly context: PlaneInferenceContext }): typeof fetch {
  const planeFetch = async (input: FetchInput, init?: RequestInit): Promise<Response> => {
    if (authority === null) return byokErrorResponse('byok_unavailable');
    // Only the pinned chat-completions endpoint: anything else the SDK might ask for is not a model call we send.
    if (urlOf(input).split('?')[0] !== INFERENCE_URL) return byokErrorResponse('request_refused');
    const body = await bodyText(input, init);
    if (body === null) return byokErrorResponse('request_refused');
    const result = await authority.requestInference({
      caller: {
        userId: context.userId as UserId,
        sessionId: context.sessionId as SessionId | null,
        conversationId: context.conversationId as ConversationId,
        runId: context.runId as RunId,
      },
      body,
      signal: init?.signal ?? undefined,
    });
    return result.ok ? result.response : byokErrorResponse(result.reason);
  };
  return planeFetch as typeof fetch;
}
