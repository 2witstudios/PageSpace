/**
 * `createPinnedHttpsStreamClient` — the inference executor's network shell
 * (ADR 0009). I/O only. The buffered client's rules, for a streamed response:
 *
 * - DNS pinning: resolve once, refuse the whole answer if any record is not
 *   public (`decidePinnedAddress`), connect only to the chosen address, verify
 *   TLS against the hostname.
 * - No redirects (never followed: a 3xx streams back as the upstream's answer),
 *   no upgrades, no connection reuse, no proxy, no decompression (we ask for
 *   `identity`, and the bytes are passed on as sent).
 * - Limits: a total time for the whole exchange and a byte ceiling on the
 *   response; past either the socket is destroyed and the stream ends early.
 * - Phase: a failure before the TLS handshake completed is `before_send`;
 *   anything later is `after_send` (the request may have been billed upstream).
 */
import { request as httpsRequest } from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import type { OutboundRequest } from '../build-outbound-request';
import { decidePinnedAddress } from '../decide-pinned-address';
import type { ResolveHost } from './pinned-https-client';

export type PinnedStreamLimits = {
  readonly totalTimeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxConcurrent: number;
};

/** Ten minutes covers the longest reasoning step we run; 64 MiB is far past any chat completion. */
export const DEFAULT_PINNED_STREAM_LIMITS: PinnedStreamLimits = { totalTimeoutMs: 600_000, maxResponseBytes: 64 * 1024 * 1024, maxConcurrent: 64 };

export type StreamedResponse = {
  readonly kind: 'response';
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  /** The upstream bytes, in order, until the response ends, errors, hits a limit, or `abort` is called. */
  readonly body: AsyncIterable<Uint8Array>;
  /** Settles once the exchange is over: `complete` only when the upstream ended its response normally. */
  readonly closed: Promise<'complete' | 'cut'>;
  readonly abort: () => void;
};

export type StreamSendOutcome =
  | StreamedResponse
  | { readonly kind: 'refused'; readonly reason: 'dns_failed' | 'no_address' | 'non_public_address' | 'busy' }
  | { readonly kind: 'failed'; readonly phase: 'before_send' | 'after_send'; readonly reason: 'tls' | 'connect' | 'timeout' | 'upgrade_refused' | 'network' | 'aborted' };

export type PinnedHttpsStreamClient = {
  /** `signal`: the caller went away. Before any byte is sent nothing is; after, the exchange is cut as `abort` does. */
  readonly stream: (request: OutboundRequest, options?: { readonly signal?: AbortSignal }) => Promise<StreamSendOutcome>;
};

export function createPinnedHttpsStreamClient({
  resolveHost,
  isPublic,
  limits = DEFAULT_PINNED_STREAM_LIMITS,
  ca,
}: {
  readonly resolveHost: ResolveHost;
  readonly isPublic: (address: string) => boolean;
  readonly limits?: PinnedStreamLimits;
  /** Extra trust anchors — tests only; production uses the system store. */
  readonly ca?: string;
}): PinnedHttpsStreamClient {
  let inFlight = 0;

  return {
    async stream(outbound, { signal } = {}) {
      if (signal?.aborted) return { kind: 'failed', phase: 'before_send', reason: 'aborted' };
      if (inFlight >= limits.maxConcurrent) return { kind: 'refused', reason: 'busy' };
      inFlight += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        inFlight -= 1;
      };
      let answers: readonly { readonly address: string; readonly family: 4 | 6 }[];
      try {
        answers = await resolveHost(outbound.hostname);
      } catch {
        release();
        return { kind: 'refused', reason: 'dns_failed' };
      }
      const pinned = decidePinnedAddress({ addresses: answers.map((answer) => ({ ...answer, isPublic: isPublic(answer.address) })) });
      if (!pinned.ok) {
        release();
        return { kind: 'refused', reason: pinned.reason };
      }
      const outcome = await streamPinned(outbound, pinned, limits, ca, signal);
      if (outcome.kind === 'response') void outcome.closed.finally(release);
      else release();
      return outcome;
    },
  };
}

function streamPinned(
  outbound: OutboundRequest,
  pinned: { readonly address: string; readonly family: 4 | 6 },
  limits: PinnedStreamLimits,
  ca: string | undefined,
  signal: AbortSignal | undefined,
): Promise<StreamSendOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ kind: 'failed', phase: 'before_send', reason: 'aborted' });
    let settled = false;
    let handshakeDone = false;
    let response: IncomingMessage | null = null;
    let closeResult: (how: 'complete' | 'cut') => void = () => undefined;
    const closed = new Promise<'complete' | 'cut'>((done) => {
      closeResult = done;
    });
    const settle = (outcome: StreamSendOutcome) => {
      if (settled) return;
      settled = true;
      if (outcome.kind !== 'response') {
        clearTimeout(timer);
        closeResult('cut');
      }
      resolve(outcome);
    };

    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all === true) callback(null, [{ address: pinned.address, family: pinned.family } satisfies LookupAddress]);
      else callback(null, pinned.address, pinned.family);
    };
    const url = new URL(outbound.url);
    const headers: Record<string, string> = {};
    for (const [name, value] of outbound.headers) headers[name] = value;

    const req = httpsRequest({
      host: outbound.hostname,
      servername: outbound.hostname,
      port: outbound.port,
      method: outbound.method,
      path: `${url.pathname}${url.search}`,
      headers,
      agent: false,
      ca,
      lookup: pinnedLookup,
    });

    const abort = () => {
      response?.destroy();
      req.destroy();
    };
    const timer = setTimeout(() => {
      abort();
      settle({ kind: 'failed', phase: handshakeDone ? 'after_send' : 'before_send', reason: 'timeout' });
      closeResult('cut');
    }, limits.totalTimeoutMs);
    const onAbort = () => {
      abort();
      settle({ kind: 'failed', phase: handshakeDone ? 'after_send' : 'before_send', reason: 'aborted' });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    void closed.finally(() => signal?.removeEventListener('abort', onAbort));

    req.on('socket', (socket) => {
      socket.once('secureConnect', () => {
        handshakeDone = true;
      });
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      settle({ kind: 'failed', phase: 'after_send', reason: 'upgrade_refused' });
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      if (handshakeDone) return settle({ kind: 'failed', phase: 'after_send', reason: 'network' });
      const tls = typeof error.code === 'string' && (error.code.startsWith('ERR_TLS') || error.code.includes('CERT') || error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || error.code === 'SELF_SIGNED_CERT_IN_CHAIN');
      settle({ kind: 'failed', phase: 'before_send', reason: tls ? 'tls' : 'connect' });
    });
    req.on('response', (res) => {
      response = res;
      if (res.statusCode === 101) {
        abort();
        return settle({ kind: 'failed', phase: 'after_send', reason: 'upgrade_refused' });
      }
      const pairs: [string, string][] = [];
      for (let index = 0; index + 1 < res.rawHeaders.length; index += 2) pairs.push([res.rawHeaders[index]!.toLowerCase(), res.rawHeaders[index + 1]!]);
      let ended = false;
      res.once('end', () => {
        ended = true;
      });
      res.once('close', () => {
        clearTimeout(timer);
        closeResult(ended ? 'complete' : 'cut');
      });
      async function* body(): AsyncGenerator<Uint8Array> {
        let size = 0;
        try {
          for await (const chunk of res as AsyncIterable<Buffer>) {
            const room = limits.maxResponseBytes - size;
            if (chunk.byteLength > room) {
              if (room > 0) yield new Uint8Array(chunk.subarray(0, room));
              abort();
              return;
            }
            size += chunk.byteLength;
            yield new Uint8Array(chunk);
          }
        } catch {
          // A reset mid-stream ends the stream; `closed` reports it as cut.
        } finally {
          if (!ended) abort();
        }
      }
      settle({ kind: 'response', status: res.statusCode ?? 0, headers: pairs, body: body(), closed, abort });
    });

    req.end(Buffer.from(outbound.body));
  });
}
