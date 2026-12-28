/**
 * The HTTP half of the preview proxy — ONE request, forwarded and streamed.
 *
 * The caller has already run the gate (`resolvePreviewTarget`) and hands over
 * the sprite URL it got from the control plane; this module never sees a
 * client-supplied host. What it does: builds the upstream URL from that
 * origin plus the request's raw path and query; forwards only the
 * allowlisted request headers plus the org token; streams the request body
 * up (bounded) and the response body down (bounded, idle-cut); relays only
 * the allowlisted response headers, sanitizes `Set-Cookie`, rewrites a
 * sprite-origin `Location`, and appends PageSpace's own framing/caching
 * headers. Every bound and every header rule is the pure policy's
 * (`preview-proxy-policy.ts`); this file is the plumbing.
 *
 * `fetch`, not `https.request`, because a Next route handler speaks Web
 * streams natively. Two consequences the policy already accounts for:
 * `Accept-Encoding` is not forwarded (so upstream sends identity and the
 * decoded body matches its headers), and `redirect: 'manual'` keeps a dev
 * server's redirects on the preview host instead of following them into the
 * sprite.
 */

import {
  PREVIEW_PROXY_LIMITS,
  buildPreviewResponseHeaders,
  buildPreviewUpstreamUrl,
  rewriteUpstreamLocation,
  selectForwardableRequestHeaders,
  selectForwardableResponseHeaders,
  type HeaderMap,
  type PreviewProxyLimits,
} from '@pagespace/lib/services/sandbox/preview/preview-proxy-policy';
import { startPreviewRecheck } from '@pagespace/lib/services/sandbox/preview/preview-payer-gate';
import { sanitizeUpstreamSetCookie } from '@pagespace/lib/services/sandbox/preview/preview-grant';

export interface ForwardPreviewRequestInput {
  request: Request;
  /** The request's path AND query below the preview origin (raw, still encoded). */
  pathAndQuery: string;
  spriteUrl: string;
  token: string;
  appOrigin: string | null;
  /** Asked on an interval from the start until `onDone` (a dev server's event stream stays open); `false` cuts the request. */
  mayContinue?: () => Promise<boolean>;
  /** Called once when `mayContinue` ends the response, for the caller's access log. */
  onCut?: () => void;
  recheckEveryMs?: number;
  /** Called once when nothing more flows either way, however the request ended: also when the visitor has gone and nobody reads the response. */
  onDone?: () => void;
  fetchImpl?: typeof fetch;
  limits?: Readonly<PreviewProxyLimits>;
}

export type ForwardPreviewOutcome =
  | { kind: 'response'; response: Response; upstreamStatus: number }
  | { kind: 'refused'; status: 413; reason: 'request-too-large' }
  | { kind: 'upstream-error'; status: 502 | 504; reason: string };

function flatten(headers: Headers): HeaderMap {
  const out: HeaderMap = {};
  headers.forEach((value, name) => {
    if (name.toLowerCase() === 'set-cookie') return;
    out[name.toLowerCase()] = value;
  });
  return out;
}

/** Why a stream ended in the ordinary course. The server that sends it reports any other kind of error as a fault of its own. */
function ordinaryEnd(message: string): DOMException {
  return new DOMException(message, 'AbortError');
}

/** A pass-through that fails the stream once more than `maxBytes` have flowed, and resets `onChunk` for the idle timer. */
function boundedStream(maxBytes: number, onChunk: () => void, onLimit: () => void): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        onLimit();
        controller.error(new Error('preview proxy byte limit exceeded'));
        return;
      }
      onChunk();
      controller.enqueue(chunk);
    },
  });
}

/** `body`, calling `onEnd` once when it is read to the end, fails, or its reader gives up on it. */
function endingWith(body: ReadableStream<Uint8Array>, onEnd: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        onEnd();
        controller.close();
      } catch (error) {
        onEnd();
        controller.error(error);
      }
    },
    async cancel(reason) {
      onEnd();
      await reader.cancel(reason);
    },
  });
}

/** The request, and `onDone` once whichever way it ends. */
export async function forwardPreviewRequest(input: ForwardPreviewRequestInput): Promise<ForwardPreviewOutcome> {
  let ended = false;
  const done = () => {
    if (ended) return;
    ended = true;
    input.onDone?.();
  };
  try {
    const outcome = await forward({ ...input, onDone: done });
    if (outcome.kind !== 'response' || outcome.response.body === null) done();
    return outcome;
  } catch (error) {
    done();
    throw error;
  }
}

async function forward({
  request,
  pathAndQuery,
  spriteUrl,
  token,
  appOrigin,
  mayContinue,
  onCut,
  recheckEveryMs,
  onDone,
  fetchImpl = fetch,
  limits = PREVIEW_PROXY_LIMITS,
}: ForwardPreviewRequestInput): Promise<ForwardPreviewOutcome> {
  const upstream = buildPreviewUpstreamUrl(spriteUrl, pathAndQuery);

  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > limits.maxRequestBodyBytes) {
    return { kind: 'refused', status: 413, reason: 'request-too-large' };
  }

  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let headersTimer: ReturnType<typeof setTimeout> | undefined;
  let limitHit = false;
  let finished = false;
  // The headers deadline is measured from the last byte the client sent, not
  // from the first: a large streaming upload must not be cut for taking
  // longer than the upstream is allowed to THINK about it.
  const armHeadersTimer = () => {
    if (finished) return;
    if (headersTimer) clearTimeout(headersTimer);
    headersTimer = setTimeout(() => controller.abort(new Error('preview proxy headers timeout')), limits.upstreamHeadersTimeoutMs);
  };
  const touch = () => {
    if (finished) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(ordinaryEnd('preview proxy idle timeout')), limits.streamIdleTimeoutMs);
  };
  const uploadProgress = () => { armHeadersTimer(); touch(); };
  armHeadersTimer();

  const stopRecheck = mayContinue === undefined
    ? undefined
    : startPreviewRecheck({ mayContinue, onRefused: () => { controller.abort(ordinaryEnd('preview no longer available')); onCut?.(); }, everyMs: recheckEveryMs });
  // A visitor who has gone ends it here and not at the response body: a server does not read, or cancel, a body it
  // has nobody to send to.
  const visitor = request.signal;
  const visitorLeft = () => controller.abort(ordinaryEnd('the visitor left'));
  const finish = () => {
    if (finished) return;
    finished = true;
    if (headersTimer) clearTimeout(headersTimer);
    if (idleTimer) clearTimeout(idleTimer);
    stopRecheck?.();
    visitor.removeEventListener('abort', visitorLeft);
    onDone?.();
  };
  // Every cut goes through the controller: the visitor, the idle limit, the byte limits and the re-check.
  controller.signal.addEventListener('abort', finish, { once: true });
  if (visitor.aborted) visitorLeft();
  else visitor.addEventListener('abort', visitorLeft, { once: true });

  const headers = new Headers(selectForwardableRequestHeaders(flatten(request.headers)));
  headers.set('authorization', `Bearer ${token}`);
  // Pinned, not merely omitted: undici adds `gzip, deflate` on its own and
  // decodes transparently, so the only way the relayed body and the relayed
  // headers describe the same bytes is to ask upstream for identity.
  headers.set('accept-encoding', 'identity');

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  const body = hasBody
    ? request.body!.pipeThrough(boundedStream(limits.maxRequestBodyBytes, uploadProgress, () => { limitHit = true; controller.abort(new Error('request body limit')); }))
    : undefined;

  let response: Response;
  try {
    response = await fetchImpl(upstream, {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
      signal: controller.signal,
      // Required by undici for a streaming request body; not in the lib.dom type yet.
      ...(hasBody ? { duplex: 'half' } : {}),
    } as RequestInit);
  } catch (error) {
    finish();
    if (limitHit) return { kind: 'refused', status: 413, reason: 'request-too-large' };
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: 'upstream-error', status: controller.signal.aborted ? 504 : 502, reason };
  }
  if (headersTimer) clearTimeout(headersTimer);
  touch();

  const relayed = new Headers(selectForwardableResponseHeaders(flatten(response.headers)));
  const location = relayed.get('location');
  if (location !== null) relayed.set('location', rewriteUpstreamLocation(location, upstream.origin));
  for (const raw of response.headers.getSetCookie()) {
    const safe = sanitizeUpstreamSetCookie(raw);
    if (safe !== null) relayed.append('set-cookie', safe);
  }
  for (const [name, value] of buildPreviewResponseHeaders(appOrigin)) {
    if (name === 'content-security-policy') relayed.append(name, value);
    else relayed.set(name, value);
  }

  const upstreamBody = response.body;
  const streamed = upstreamBody === null || request.method === 'HEAD'
    ? null
    : upstreamBody.pipeThrough(boundedStream(limits.maxResponseBodyBytes, touch, () => controller.abort(new Error('response body limit'))));

  const bodyWithCleanup = streamed === null ? null : endingWith(streamed, finish);
  if (bodyWithCleanup === null) finish();

  return {
    kind: 'response',
    response: new Response(bodyWithCleanup, { status: response.status, statusText: response.statusText, headers: relayed }),
    upstreamStatus: response.status,
  };
}
