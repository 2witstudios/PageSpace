/**
 * The plane-backed fetch (ADR 0009). Pinned: it holds no key, sends only the pinned chat-completions URL
 * through the authority with the exact body, and answers every refusal itself — never by reaching any
 * other key or endpoint.
 */
import { describe, it, expect, vi } from 'vitest';
import type { AccountAuthority } from '@pagespace/lib/agent-accounts/account-authority-executor';
import { byokErrorResponse, createPlaneInferenceFetch, refusedBeforeModel } from '../plane-inference-fetch';

const context = { userId: 'user_1', sessionId: 'sess_1', conversationId: 'conv_1', runId: 'run_1' };
const body = JSON.stringify({ model: 'openai/gpt-5.5', messages: [] });
const authorityWith = (requestInference: AccountAuthority['requestInference']) => ({ requestInference }) as unknown as AccountAuthority;

describe('createPlaneInferenceFetch', () => {
  it('given a chat-completions request, should send the exact body for this person and return OpenRouter\'s answer', async () => {
    const requestInference = vi.fn(async (_input: Parameters<AccountAuthority['requestInference']>[0]) => ({ ok: true as const, response: new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }) }));
    const planeFetch = createPlaneInferenceFetch({ authority: authorityWith(requestInference), context });
    const response = await planeFetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body, headers: { authorization: 'Bearer held-by-the-credential-plane' } });
    expect({ status: response.status, text: await response.text(), call: requestInference.mock.calls[0]?.[0] }).toEqual({
      status: 200,
      text: 'data: [DONE]\n\n',
      call: { caller: { userId: 'user_1', sessionId: 'sess_1', conversationId: 'conv_1', runId: 'run_1' }, body, signal: undefined },
    });
  });

  it('given any other URL, should refuse without asking the plane', async () => {
    const requestInference = vi.fn();
    const planeFetch = createPlaneInferenceFetch({ authority: authorityWith(requestInference), context });
    const response = await planeFetch('https://openrouter.ai/api/v1/auth/keys', { method: 'POST', body });
    expect([response.status, requestInference.mock.calls.length]).toEqual([400, 0]);
  });

  it('given a refusal from the plane, should answer an OpenRouter-shaped error the person can read', async () => {
    const planeFetch = createPlaneInferenceFetch({ authority: authorityWith(async () => ({ ok: false as const, reason: 'limits_exceeded' as const })), context });
    const response = await planeFetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body });
    const json = (await response.json()) as { error: { message: string; metadata: { byok: string } } };
    expect([response.status, json.error.metadata.byok, json.error.message.includes('limit')]).toEqual([429, 'limits_exceeded', true]);
  });

  it('given an outcome the plane could not confirm, should answer a status the AI SDK never retries, so a call that may have run on the person\'s key is not sent again', async () => {
    const planeFetch = createPlaneInferenceFetch({ authority: authorityWith(async () => ({ ok: false as const, reason: 'outcome_unknown' as const })), context });
    const response = await planeFetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body });
    const sdkRetries = [408, 409, 429].includes(response.status) || response.status >= 500;
    expect({ status: response.status, sdkRetries }).toEqual({ status: 424, sdkRetries: false });
  });

  it('given no credential plane at all, should refuse and never send anything', async () => {
    const response = await createPlaneInferenceFetch({ authority: null, context })('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body });
    expect(response.status).toBe(503);
  });
});

describe('refusedBeforeModel', () => {
  const answered = (statusCode: number, responseBody = '{"error":{"message":"No"}}') => Object.assign(new Error('No'), { statusCode, responseBody });
  const ours = async (reason: Parameters<typeof byokErrorResponse>[0]) => {
    const response = byokErrorResponse(reason);
    return answered(response.status, await response.text());
  };

  it.each([401, 402, 403, 404, 429])('given OpenRouter\'s %s, should be true', (status) => {
    expect(refusedBeforeModel(answered(status))).toBe(true);
  });

  it.each([200, 408, 500, 502])('given OpenRouter\'s %s, should be false, as the model may have run', (status) => {
    expect(refusedBeforeModel(answered(status))).toBe(false);
  });

  it('given our own refusal, should be true whatever its status, except for an outcome nobody knows', async () => {
    expect(await Promise.all((['no_model_key', 'plane_unavailable', 'byok_unavailable', 'outcome_unknown'] as const).map(async (reason) => refusedBeforeModel(await ours(reason))))).toEqual([true, true, true, false]);
  });

  it('given several attempts, should be true only when every one was refused', () => {
    expect([[answered(429), answered(401)], [answered(502), answered(401)], []].map((errors) => refusedBeforeModel(Object.assign(new Error('retried'), { errors })))).toEqual([true, false, false]);
  });

  it.each([new Error('socket closed'), undefined])('given an error without an answer (%s), should be false', (error) => {
    expect(refusedBeforeModel(error)).toBe(false);
  });
});
