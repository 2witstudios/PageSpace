/**
 * `createPlaneClient` — how the web process reaches the credential plane
 * (L2·G2; ADR 0005 §3.4). I/O only.
 *
 * The web process holds NO store identity, no plane metadata access and no
 * write-digest key: it holds the plane's URL and service secret, and can ask
 * for: store this material (`put`, write-only), deny or erase this account
 * (`revoke`, `delete`), read its bindings' version and consenters
 * (`describe`, metadata only), rewrite its bindings (`rebind` — a widening is
 * refused by the plane unless it carries an `OwnerConsent`), read its policy
 * window's usage (`usage`), run a request under a signed grant
 * (`execute`), and have a website login sealed to a browser worker
 * (`browserFill` — web relays the sealed blob and cannot open it). It can never ask for material back: there is no such route.
 *
 * Every call is signed over method, path, body digest and time
 * (`signPlaneRequest`). A failed call is classified by `classifyPlaneCallFailure`:
 * an `execute` that may have reached the plane is `outcome_unknown` (it may have
 * run upstream — never report "nothing was sent"); only a provably unreached
 * plane is `plane_unavailable`. Never a thrown error a route turns into a 500.
 */
import { createHash, createHmac } from 'node:crypto';
import type { DeleteResult, PutResult, RebindResult, RevokeResult } from './store/store-adapter';
import type { HttpExecutionResult } from './executor/decide-execution-result';
import type { SshExecutionResult } from './executor/decide-ssh-result';
import type { BrowserFillResult } from './executor/browser-fill-executor';
import type { SessionIngestResult } from './executor/browser-session-executor';
import type { CaptureSealKey } from './password/session-seal';
import type {
  PlaneDeleteBody,
  PlaneDescribeBody,
  PlaneDescribeResult,
  PlaneExecuteBody,
  PlaneOAuthExchangeBody,
  PlaneOAuthExchangeResult,
  PlaneSshEnrollBody,
  PlaneSshEnrollResult,
  PlaneSshExecBody,
  PlaneBrowserFillBody,
  PlaneSessionPutBody,
  PlaneSshHostKeyBody,
  PlaneSshHostKeyResult,
  PlanePutBody,
  PlaneRebindBody,
  PlaneRevokeBody,
  PlaneUsageBody,
  PlaneUsageResult,
} from './executor/plane-wire';
import { INFERENCE_UPSTREAM_HEADER, INFERENCE_UPSTREAM_STATUS_HEADER, PLANE_ROUTES, type PlaneInferenceRefusal, type PlaneInferenceStreamBody } from './executor/plane-wire';
import { z } from 'zod';
import { PLANE_SIGNATURE_HEADER, signPlaneRequest } from './executor/plane-request-signature';
import { classifyPlaneCallFailure, type PlaneCallFailure, type PlaneRoute } from './classify-plane-call-failure';

export const PLANE_URL_VAR = 'AGENT_ACCOUNTS_PLANE_URL';
export const PLANE_SERVICE_SECRET_VAR = 'AGENT_ACCOUNTS_PLANE_SERVICE_SECRET';

export type PlaneUnavailable = { readonly ok: false; readonly reason: 'plane_unavailable' };

export type PlaneClient = {
  readonly put: (body: PlanePutBody) => Promise<PutResult | PlaneUnavailable>;
  readonly revoke: (body: PlaneRevokeBody) => Promise<RevokeResult | PlaneUnavailable>;
  /** Erase the material wherever it is — used for an account whose first put never committed. */
  readonly delete: (body: PlaneDeleteBody) => Promise<DeleteResult | PlaneUnavailable>;
  readonly describe: (body: PlaneDescribeBody) => Promise<PlaneDescribeResult | PlaneUnavailable>;
  /** An uncertain failure (`plane_unavailable`) may still have applied: re-`describe` before retrying. */
  readonly rebind: (body: PlaneRebindBody) => Promise<RebindResult | PlaneUnavailable>;
  readonly usage: (body: PlaneUsageBody) => Promise<PlaneUsageResult | PlaneUnavailable>;
  /** Connect an OAuth account: the plane exchanges the code and stores the tokens; only a version and the account's email come back. */
  readonly oauthExchange: (body: PlaneOAuthExchangeBody) => Promise<PlaneOAuthExchangeResult | PlaneUnavailable>;
  readonly sshHostKey: (body: PlaneSshHostKeyBody) => Promise<PlaneSshHostKeyResult | PlaneUnavailable>;
  /** The plane generates the key; only the public half comes back. */
  readonly sshEnroll: (body: PlaneSshEnrollBody) => Promise<PlaneSshEnrollResult | PlaneUnavailable>;
  readonly sshExec: (body: PlaneSshExecBody) => Promise<SshExecutionResult | PlaneUnavailable | { readonly ok: false; readonly reason: 'outcome_unknown' | 'refused' }>;
  /** Seal a website login to one browser worker's one-time key; only the sealed blob comes back. */
  readonly browserFill: (body: PlaneBrowserFillBody) => Promise<BrowserFillResult | PlaneUnavailable>;
  /** The plane's capture key (public half) a browser worker seals a captured sign-in to. */
  readonly captureKey: () => Promise<{ readonly ok: true; readonly key: CaptureSealKey } | PlaneUnavailable>;
  /** Store a sealed captured sign-in as a `session` account; web relays it and cannot open it. */
  readonly sessionPut: (body: PlaneSessionPutBody) => Promise<SessionIngestResult | PlaneUnavailable>;
  /** Restore a saved sign-in, sealed to a browser worker's one-time key. */
  readonly browserRestore: (body: PlaneBrowserFillBody) => Promise<BrowserFillResult | PlaneUnavailable>;
  readonly execute: (body: PlaneExecuteBody) => Promise<HttpExecutionResult | PlaneUnavailable>;
  /**
   * One model call on a person's own model key (ADR 0009). On success the Response IS OpenRouter's answer —
   * its status and content type, the body streamed through the plane with the key scrubbed. A refusal or a
   * plane that could not be reached is a typed reason, never a Response.
   */
  readonly inferStream: (body: PlaneInferenceStreamBody, options?: { readonly signal?: AbortSignal }) => Promise<{ readonly ok: true; readonly response: Response } | PlaneInferenceRefusal | PlaneUnavailable | { readonly ok: false; readonly reason: 'outcome_unknown' | 'refused' }>;
};

/** Statuses whose Response must have a null body (Fetch spec); an upstream may answer with one. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** A streamed model call may run for the executor's whole 10 minutes. */
const INFERENCE_TIMEOUT_MS = 11 * 60_000;

const hmac = (key: string, text: string) => createHmac('sha256', key).update(text).digest('hex');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function createPlaneClient({
  baseUrl,
  secret,
  fetchImpl = fetch,
  now = () => Date.now(),
  timeoutMs = 60_000,
}: {
  readonly baseUrl: string;
  readonly secret: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}): PlaneClient {
  const failed = (route: PlaneRoute, failure: PlaneCallFailure) => {
    const reason = classifyPlaneCallFailure({ route, failure });
    return { ok: false as const, reason };
  };

  /**
   * Saved sign-ins' replies are parsed, not cast (slice 4c): a 200 that is not one of the route's shapes is the plane
   * being unavailable. For `sessionPut` that is an UNCERTAIN outcome, so the caller keeps (and cleans up) its row rather
   * than assume nothing was stored.
   */
  const sealedReply = z.object({ v: z.literal(1), epk: z.string(), iv: z.string(), ct: z.string(), tag: z.string() }).strict();
  const refusedReply = z.object({ ok: z.literal(false), reason: z.string() });
  const captureKeyReply = z.object({ ok: z.literal(true), key: z.object({ keyId: z.string().min(1), publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }) });
  const sessionPutReply = z.union([z.object({ ok: z.literal(true), version: z.number().int().positive() }), refusedReply]);
  const restoreReply = z.union([z.object({ ok: z.literal(true), sealed: sealedReply, expiresAt: z.number() }), refusedReply]);
  async function parsed<T>(route: PlaneRoute, path: string, body: unknown, schema: z.ZodType): Promise<T | ReturnType<typeof failed>> {
    const reply = await call<unknown>(route, path, body);
    if (typeof reply === 'object' && reply !== null && (reply as { ok?: unknown }).ok === false && (reply as { reason?: unknown }).reason === 'plane_unavailable') return reply as ReturnType<typeof failed>;
    return schema.safeParse(reply).success ? (reply as T) : failed(route, { kind: 'status', status: 502 });
  }

  /** An SSH command may take the executor's whole 60 s, after DNS, describe and audit: give it room before calling it unknown. */
  const timeoutFor = (route: PlaneRoute) => (route === 'sshExec' ? Math.max(timeoutMs, 90_000) : timeoutMs);

  async function call<T>(route: PlaneRoute, path: string, body: unknown): Promise<T | ReturnType<typeof failed>> {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const header = signPlaneRequest({ method: 'POST', path, body: bytes, secret, now: now(), hmac, sha256 });
    try {
      const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLANE_SIGNATURE_HEADER]: header },
        body: bytes,
        signal: AbortSignal.timeout(timeoutFor(route)),
      });
      if (response.status !== 200) return failed(route, { kind: 'status', status: response.status });
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return failed(route, { kind: 'timeout' });
      const code = (error as { cause?: { code?: unknown } }).cause?.code ?? (error as { code?: unknown }).code;
      return failed(route, { kind: 'network', code: typeof code === 'string' ? code : null });
    }
  }

  async function inferStream(body: PlaneInferenceStreamBody, options: { readonly signal?: AbortSignal } = {}) {
    const path = PLANE_ROUTES.inferenceStream;
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const header = signPlaneRequest({ method: 'POST', path, body: bytes, secret, now: now(), hmac, sha256 });
    const signals = [AbortSignal.timeout(INFERENCE_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])];
    try {
      const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PLANE_SIGNATURE_HEADER]: header },
        body: bytes,
        signal: AbortSignal.any(signals),
      });
      if (response.status !== 200) return failed('inferenceStream', { kind: 'status', status: response.status });
      if (response.headers.get(INFERENCE_UPSTREAM_HEADER) !== 'upstream') return (await response.json()) as PlaneInferenceRefusal;
      const upstreamStatus = Number(response.headers.get(INFERENCE_UPSTREAM_STATUS_HEADER));
      const status = Number.isInteger(upstreamStatus) && upstreamStatus >= 200 && upstreamStatus <= 599 ? upstreamStatus : 502;
      // A null-body status cannot carry the transport's body stream (`new Response` throws): drop it.
      const nullBody = NULL_BODY_STATUSES.has(status);
      if (nullBody) await response.body?.cancel().catch(() => undefined);
      return {
        ok: true as const,
        response: new Response(nullBody ? null : response.body, {
          status,
          headers: { 'content-type': response.headers.get('content-type') ?? 'application/octet-stream' },
        }),
      };
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return failed('inferenceStream', { kind: 'timeout' });
      const code = (error as { cause?: { code?: unknown } }).cause?.code ?? (error as { code?: unknown }).code;
      return failed('inferenceStream', { kind: 'network', code: typeof code === 'string' ? code : null });
    }
  }

  return {
    inferStream,
    put: (body) => call<PutResult>('put', PLANE_ROUTES.put, body) as Promise<PutResult | PlaneUnavailable>,
    revoke: (body) => call<RevokeResult>('revoke', PLANE_ROUTES.revoke, body) as Promise<RevokeResult | PlaneUnavailable>,
    delete: (body) => call<DeleteResult>('delete', PLANE_ROUTES.delete, body) as Promise<DeleteResult | PlaneUnavailable>,
    describe: (body) => call<PlaneDescribeResult>('describe', PLANE_ROUTES.describe, body) as Promise<PlaneDescribeResult | PlaneUnavailable>,
    rebind: (body) => call<RebindResult>('rebind', PLANE_ROUTES.rebind, body) as Promise<RebindResult | PlaneUnavailable>,
    usage: (body) => call<PlaneUsageResult>('usage', PLANE_ROUTES.usage, body) as Promise<PlaneUsageResult | PlaneUnavailable>,
    sshHostKey: (body) => call<PlaneSshHostKeyResult>('sshHostKey', PLANE_ROUTES.sshHostKey, body) as Promise<PlaneSshHostKeyResult | PlaneUnavailable>,
    sshEnroll: (body) => call<PlaneSshEnrollResult>('sshEnroll', PLANE_ROUTES.sshEnroll, body) as Promise<PlaneSshEnrollResult | PlaneUnavailable>,
    sshExec: (body) => call<SshExecutionResult>('sshExec', PLANE_ROUTES.sshExec, body) as Promise<SshExecutionResult | PlaneUnavailable | { readonly ok: false; readonly reason: 'outcome_unknown' | 'refused' }>,
    oauthExchange: (body) => call<PlaneOAuthExchangeResult>('oauthExchange', PLANE_ROUTES.oauthExchange, body) as Promise<PlaneOAuthExchangeResult | PlaneUnavailable>,
    browserFill: (body) => call<BrowserFillResult>('browserFill', PLANE_ROUTES.browserFill, body) as Promise<BrowserFillResult | PlaneUnavailable>,
    captureKey: () => parsed<{ ok: true; key: CaptureSealKey }>('captureKey', PLANE_ROUTES.captureKey, {}, captureKeyReply) as Promise<{ readonly ok: true; readonly key: CaptureSealKey } | PlaneUnavailable>,
    sessionPut: (body) => parsed<SessionIngestResult>('sessionPut', PLANE_ROUTES.sessionPut, body, sessionPutReply) as Promise<SessionIngestResult | PlaneUnavailable>,
    browserRestore: (body) => parsed<BrowserFillResult>('browserRestore', PLANE_ROUTES.browserRestore, body, restoreReply) as Promise<BrowserFillResult | PlaneUnavailable>,
    execute: (body) => call<HttpExecutionResult>('execute', PLANE_ROUTES.execute, body) as Promise<HttpExecutionResult | PlaneUnavailable>,
  };
}
