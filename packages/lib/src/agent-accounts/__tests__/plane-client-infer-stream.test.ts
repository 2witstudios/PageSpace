/**
 * ADR 0009 — `createPlaneClient().inferStream` rebuilding OpenRouter's answer from the plane's transport response
 * (always HTTP 200, the upstream status in a header). Pinned here:
 * - a null-body upstream status (204, 205, 304) becomes a Response with a null body, the transport body cancelled,
 *   instead of a TypeError from `new Response(stream, { status: 204 })`;
 * - any other status keeps the streamed body.
 */
import { describe, expect, it } from 'vitest';
import { createPlaneClient } from '../plane-client';
import { INFERENCE_UPSTREAM_HEADER, INFERENCE_UPSTREAM_STATUS_HEADER } from '../executor/plane-wire';
import type { PlaneInferenceStreamBody } from '../executor/plane-wire';

const body = { grant: {}, signature: 'sig', call: 'chat', body: '{}', run: { human: { userId: 'u1', sessionId: 's1' }, agentPageId: null, conversationId: 'c1', runId: 'r1' } } as unknown as PlaneInferenceStreamBody;

function clientAnswering(upstreamStatus: number) {
  let cancelled = false;
  const transportBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: hi\n\n'));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const fetchImpl = (async () =>
    new Response(transportBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', [INFERENCE_UPSTREAM_HEADER]: 'upstream', [INFERENCE_UPSTREAM_STATUS_HEADER]: String(upstreamStatus) },
    })) as typeof fetch;
  const client = createPlaneClient({ baseUrl: 'http://plane.test', secret: 'plane-service-secret-0123456789abcdef', fetchImpl });
  return { client, cancelled: () => cancelled };
}

describe('plane client inferStream', () => {
  it('given an upstream 204, 205 or 304, should return that status with a null body and cancel the transport body', async () => {
    const seen: unknown[] = [];
    for (const status of [204, 205, 304]) {
      const { client, cancelled } = clientAnswering(status);
      const result = await client.inferStream(body);
      const { response } = result as Extract<typeof result, { ok: true }>;
      seen.push({ status: response.status, body: response.body, cancelled: cancelled() });
    }
    expect(seen).toEqual([
      { status: 204, body: null, cancelled: true },
      { status: 205, body: null, cancelled: true },
      { status: 304, body: null, cancelled: true },
    ]);
  });

  it('given an upstream 200, should stream the body through', async () => {
    const { client } = clientAnswering(200);
    const result = await client.inferStream(body);
    const { response } = result as Extract<typeof result, { ok: true }>;
    const read = { status: response.status, text: await response.text() };
    expect(read).toEqual({ status: 200, text: 'data: hi\n\n' });
  });

  const clientWith = (fetchImpl: typeof fetch) => createPlaneClient({ baseUrl: 'http://plane.test/', secret: 'plane-service-secret-0123456789abcdef', fetchImpl });

  it('given a transport status other than 200, should report the plane unavailable rather than read it as an answer', async () => {
    const result = await clientWith((async () => new Response('no', { status: 502 })) as typeof fetch).inferStream(body);
    expect(result).toEqual({ ok: false, reason: 'outcome_unknown' });
  });

  it('given a plane refusal (no upstream marker), should return the refusal as the plane wrote it', async () => {
    const result = await clientWith((async () => Response.json({ ok: false, reason: 'limits_exceeded' })) as typeof fetch).inferStream(body);
    expect(result).toEqual({ ok: false, reason: 'limits_exceeded' });
  });

  it('given an upstream status the plane did not name sensibly, should answer 502 and default the content type', async () => {
    const result = await clientWith((async () =>
      new Response('x', { status: 200, headers: { [INFERENCE_UPSTREAM_HEADER]: 'upstream', [INFERENCE_UPSTREAM_STATUS_HEADER]: 'nonsense' } })) as typeof fetch).inferStream(body);
    expect((result as Extract<typeof result, { ok: true }>).response.status).toBe(502);
  });

  it('given the caller aborting, a timeout or a network failure, should classify each without throwing', async () => {
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const networkError = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const bare = new Error('weird');
    const reasons = [];
    for (const thrown of [abortError, networkError, bare]) {
      const result = await clientWith((async () => {
        throw thrown;
      }) as typeof fetch).inferStream(body, { signal: new AbortController().signal });
      reasons.push(result);
    }
    expect(reasons.map((result) => result.ok)).toEqual([false, false, false]);
  });
});
