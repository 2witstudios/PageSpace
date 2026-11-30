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
      seen.push(result.ok ? { status: result.response.status, body: result.response.body, cancelled: cancelled() } : result.reason);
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
    const read = result.ok ? { status: result.response.status, text: await result.response.text() } : result.reason;
    expect(read).toEqual({ status: 200, text: 'data: hi\n\n' });
  });
});
