/**
 * ADR 0009 — the plane listener's inference route and its caller going away. Pinned here:
 * - the cancellation signal is installed BEFORE the executor waits for the upstream's headers, so a web
 *   process that disconnects meanwhile aborts it;
 * - an answer that arrives after the caller left is cancelled at once, never piped;
 * - a caller that stays connected gets the scrubbed stream with the upstream status beside it, as before;
 * - the pinned stream client sends nothing for a signal that aborted before it connected.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createHmac } from 'node:crypto';
import { createPlaneRequestHandler, type PlaneRequestHandlerDeps } from '../plane-http-adapter';
import { INFERENCE_UPSTREAM_STATUS_HEADER, PLANE_ROUTES } from '../plane-wire';
import { PLANE_SIGNATURE_HEADER, signPlaneRequest } from '../plane-request-signature';
import type { InferenceExecutor, InferenceRequest, InferenceStarted } from '../inference-executor';
import { createPinnedHttpsStreamClient } from '../pinned-https-stream';

const SECRET = 'plane-service-secret-0123456789abcdef';
const hmac = (key: string, text: string) => createHmac('sha256', key).update(text).digest('hex');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const untouched = (): never => {
  throw new Error('a plane operation was reached');
};

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function started(cancel: () => void): InferenceStarted {
  async function* body() {
    yield new TextEncoder().encode('data: hello\n\n');
  }
  return { ok: true, status: 202, contentType: 'text/event-stream', body: body(), cancel, finished: Promise.resolve() };
}

let server: Server | null = null;

async function listen(inference: InferenceExecutor | null): Promise<string> {
  const deps: PlaneRequestHandlerDeps = {
    secret: SECRET,
    store: { put: untouched, revoke: untouched, delete: untouched, describe: untouched, rebind: untouched },
    usage: { window: untouched },
    oauth: null,
    ssh: null,
    inference,
    browser: null,
    provisioner: { ensureTenant: untouched, identityOf: untouched, lookupIdentity: untouched },
    executor: { execute: untouched } as unknown as PlaneRequestHandlerDeps['executor'],
    hmac,
    sha256,
    now: () => Date.now(),
  };
  server = createServer(createPlaneRequestHandler(deps));
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closeServer(): Promise<void> {
  await new Promise<void>((resolve) => (server === null ? resolve() : server.close(() => resolve())));
  server = null;
}

afterEach(closeServer);

const envelope = JSON.stringify({ grant: {}, signature: 'sig', body: '{}', run: { human: { userId: 'u1', sessionId: 's1' }, agentPageId: null, conversationId: 'c1', runId: 'r1' } });

/** POST the signed inference envelope; the returned request can be destroyed to simulate the web process going away. */
function post(base: string, text: string = envelope) {
  const bytes = new TextEncoder().encode(text);
  const header = signPlaneRequest({ method: 'POST', path: PLANE_ROUTES.inferenceStream, body: bytes, secret: SECRET, now: Date.now(), hmac, sha256 });
  const response = deferred<{ status: number; upstreamStatus: string | undefined; text: string }>();
  const req = httpRequest(`${base}${PLANE_ROUTES.inferenceStream}`, { method: 'POST', headers: { 'content-type': 'application/json', [PLANE_SIGNATURE_HEADER]: header } }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => response.resolve({ status: res.statusCode ?? 0, upstreamStatus: res.headers[INFERENCE_UPSTREAM_STATUS_HEADER] as string | undefined, text: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', () => undefined);
  req.end(Buffer.from(bytes));
  return { req, response: response.promise };
}

describe('plane inference route', () => {
  it('given a caller that disconnects while the executor waits for the upstream, should abort its signal and cancel the late answer without piping it', async () => {
    const called = deferred<InferenceRequest>();
    const answer = deferred<void>();
    const cancelled = deferred<void>();
    const base = await listen({
      execute: async (input) => {
        called.resolve(input);
        await answer.promise;
        return started(() => cancelled.resolve());
      },
    });
    const { req } = post(base);
    const input = await called.promise;
    const abortedBeforeLeaving = input.signal?.aborted;
    const aborted = new Promise<void>((resolve) => input.signal?.addEventListener('abort', () => resolve(), { once: true }));
    req.destroy();
    await aborted;
    answer.resolve();
    await cancelled.promise;
    expect({ signalInstalled: input.signal !== undefined, abortedBeforeLeaving, abortedAfter: input.signal?.aborted }).toEqual({ signalInstalled: true, abortedBeforeLeaving: false, abortedAfter: true });
  });

  it('given an envelope that is not an inference call, inference switched off, or a refusal, should answer JSON and stream nothing', async () => {
    const executeRefusing = { execute: async () => ({ ok: false as const, reason: 'limits_exceeded' as const }) };
    const malformed = await post(await listen(executeRefusing), JSON.stringify({ grant: {}, signature: 'sig' })).response;
    await closeServer();
    const off = await post(await listen(null)).response;
    await closeServer();
    const refused = await post(await listen(executeRefusing)).response;
    expect([malformed.status, off.status, refused.status, JSON.parse(refused.text), refused.upstreamStatus]).toEqual([400, 404, 200, { ok: false, reason: 'limits_exceeded' }, undefined]);
  });

  it('given a caller that stays connected, should stream the answer with the upstream status beside it', async () => {
    const base = await listen({ execute: async () => started(() => undefined) });
    const { response } = post(base);
    expect(await response).toEqual({ status: 200, upstreamStatus: '202', text: 'data: hello\n\n' });
  });
});

describe('createPinnedHttpsStreamClient with a signal', () => {
  const outbound = { method: 'POST' as const, url: 'https://openrouter.ai/api/v1/chat/completions', hostname: 'openrouter.ai', port: 9, headers: [], body: new Uint8Array() };

  it('given a signal already aborted, should not even resolve the host', async () => {
    let lookups = 0;
    const client = createPinnedHttpsStreamClient({ resolveHost: async () => {
        lookups += 1;
        return [{ address: '127.0.0.1', family: 4 }];
      }, isPublic: () => true });
    const gone = new AbortController();
    gone.abort();
    expect([await client.stream(outbound, { signal: gone.signal }), lookups]).toEqual([{ kind: 'failed', phase: 'before_send', reason: 'aborted' }, 0]);
  });

  it('given a signal that aborts while the host resolves, should not connect', async () => {
    const gone = new AbortController();
    const client = createPinnedHttpsStreamClient({
      resolveHost: async () => {
        gone.abort();
        return [{ address: '127.0.0.1', family: 4 }];
      },
      isPublic: () => true,
    });
    // Port 9 refuses: a connection attempt would come back as `connect`, not `aborted`.
    expect(await client.stream(outbound, { signal: gone.signal })).toEqual({ kind: 'failed', phase: 'before_send', reason: 'aborted' });
  });

  it('given no address, only a private one, or a busy client, should refuse before connecting', async () => {
    const dns = await createPinnedHttpsStreamClient({ resolveHost: async () => { throw new Error('nxdomain'); }, isPublic: () => true }).stream(outbound);
    const privateOnly = await createPinnedHttpsStreamClient({ resolveHost: async () => [{ address: '10.0.0.1', family: 4 }], isPublic: () => false }).stream(outbound);
    const busy = await createPinnedHttpsStreamClient({ resolveHost: async () => [{ address: '127.0.0.1', family: 4 }], isPublic: () => true, limits: { totalTimeoutMs: 1_000, maxResponseBytes: 1_000, maxConcurrent: 0 } }).stream(outbound);
    expect([dns, privateOnly.kind, busy]).toEqual([{ kind: 'refused', reason: 'dns_failed' }, 'refused', { kind: 'refused', reason: 'busy' }]);
  });

  it('given an address that refuses the connection, should fail before send and free its slot for the next call', async () => {
    const client = createPinnedHttpsStreamClient({ resolveHost: async () => [{ address: '127.0.0.1', family: 4 }], isPublic: () => true, limits: { totalTimeoutMs: 5_000, maxResponseBytes: 1_000, maxConcurrent: 1 } });
    const first = await client.stream(outbound);
    const second = await client.stream(outbound);
    expect([first.kind, second.kind]).toEqual(['failed', 'failed']);
  });
});

