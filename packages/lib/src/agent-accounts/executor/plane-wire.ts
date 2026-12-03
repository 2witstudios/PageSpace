/**
 * The web ↔ credential-plane wire shapes (L2·G2): one schema per route, used
 * by the plane to parse what arrives and by the client to type what it sends.
 * Nothing here is secret except `put.material`, which travels once, inbound,
 * over the plane's own listener, and is never echoed.
 */
import { z } from 'zod';
import type { PlaneConsenters } from '../store/store-adapter';
import { MAX_SESSION_SEALED_CHARS } from '../password/session-seal';

/** The kinds the plane holds and the HTTP executor presents (`api_key`, `bearer`, `oauth2`). */
export const PLANE_HTTP_KINDS = ['api_key', 'bearer', 'oauth2'] as const;
/** Every kind a plane ref may name on the wire. */
const PLANE_REF_KINDS = [...PLANE_HTTP_KINDS, 'ssh_key', 'password', 'session'] as const;
export type PlaneHttpKind = (typeof PLANE_HTTP_KINDS)[number];

const ref = z.object({ tenantId: z.string().min(1), accountId: z.string().min(1), kind: z.enum(PLANE_REF_KINDS) }).strict();

const material = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('api_key'),
      material: z.object({ value: z.string().min(1).max(8_192), placement: z.object({ in: z.enum(['header', 'query']), name: z.string().min(1).max(64) }).strict() }).strict(),
    })
    .strict(),
  z.object({ kind: z.literal('bearer'), material: z.object({ token: z.string().min(1).max(8_192), expiresAt: z.number().int().positive().nullable() }).strict() }).strict(),
  // A website login (slice 4): typed into a login form by the browser worker, never resolvable by any other executor.
  z
    .object({
      kind: z.literal('password'),
      material: z.object({ username: z.string().min(1).max(256), password: z.string().min(1).max(1_024), totpSecret: z.string().min(1).max(2_048).regex(/^otpauth:\/\/totp\//).nullable() }).strict(),
    })
    .strict(),
]);

const consenters = z.union([z.object({ kind: z.literal('owner') }).strict(), z.object({ kind: z.literal('pinned'), userIds: z.array(z.string().min(1)).min(1) }).strict()]);

export const planePutBody = z
  .object({
    ref,
    material,
    bindings: z.record(z.string(), z.unknown()),
    scope: z.record(z.string(), z.unknown()),
    consenters,
    /**
     * A model key's first write (ADR 0009): admitted only while its cleanup ref exists and is not fenced, checked
     * under the writer lock that serializes it with the sweep's delete, so a write still in flight never lands after it.
     */
    fence: z.literal('model_key_cleanup_ref').optional(),
  })
  .strict();

export const planeRevokeBody = z.object({ ref }).strict();
/** Erase material wherever it is (Infisical is searched even without a plane metadata row). */
export const planeDeleteBody = z.object({ ref }).strict();

/** Metadata only: the plane's stored policy version and consenters for a ref — never material. */
export const planeDescribeBody = z.object({ ref, includeOAuthScopes: z.literal(true).optional() }).strict();

/**
 * Rewrite the plane's bindings for a ref (ADR 0005 §2.2 `rebind`). The plane decides,
 * against ITS stored scope, whether this narrows (no consent) or widens (an
 * `OwnerConsent` signed under the consent key, from a consenter the plane pinned).
 */
export const planeRebindBody = z
  .object({
    ref,
    expectedVersion: z.number().int().min(1),
    bindings: z.record(z.string(), z.unknown()),
    scope: z.record(z.string(), z.unknown()),
    consenters,
    consent: z
      .object({
        consentId: z.string().min(1).max(128),
        consentingUserId: z.string().min(1).max(128),
        stepUpChallengeId: z.string().min(1).max(256),
        ref,
        bindingsDigest: z.string().min(1).max(256),
        consenters,
        issuedAt: z.number().int().positive(),
        signature: z.string().min(1).max(512),
      })
      .strict()
      .nullable(),
  })
  .strict();

/**
 * Connect an OAuth account: the plane exchanges the authorization code at the provider's PINNED token
 * endpoint with ITS OAuth client, checks the id token, and stores the tokens (an ingress `put`). Web sends
 * the code and PKCE verifier and gets back a version, the account's email and the granted scopes — never
 * a token.
 */
export const planeOAuthExchangeBody = z
  .object({
    ref: ref.extend({ kind: z.literal('oauth2') }),
    providerSlug: z.literal('google'),
    code: z.string().min(1).max(4_096),
    codeVerifier: z.string().min(43).max(128),
    redirectUri: z.string().url().max(2_048),
    requestedScopes: z.array(z.string().min(1).max(256)).min(1).max(20),
    reconnect: z.object({ expectedVersion: z.number().int().positive() }).strict().optional(),
    bindings: z.record(z.string(), z.unknown()),
    scope: z.record(z.string(), z.unknown()),
    consenters,
  })
  .strict();

/** The host key a server presents, so a person can confirm it before an SSH account is created. No authentication. */
export const planeSshHostKeyBody = z.object({ host: z.string().min(1).max(253), port: z.number().int().min(1).max(65_535) }).strict();

/**
 * Create an SSH account's key: the PLANE generates an ed25519 pair, pins the host key the person confirmed,
 * stores both (ingress `put`) and answers the PUBLIC key only — the private key never leaves the plane.
 */
export const planeSshEnrollBody = z
  .object({
    ref: z.object({ tenantId: z.string().min(1), accountId: z.string().min(1), kind: z.literal('ssh_key') }).strict(),
    username: z.string().min(1).max(64).regex(/^[a-z_][a-z0-9_.-]*$/i),
    hostKeySha256: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
    bindings: z.record(z.string(), z.unknown()),
    scope: z.record(z.string(), z.unknown()),
    consenters,
  })
  .strict();

/** Run ONE command under a signed `ssh-executor` grant (the SSH executor verifies it, as the HTTP one does). */
export const planeSshExecBody = z
  .object({
    grant: z.unknown(),
    signature: z.string().min(1).max(512),
    command: z.string().min(1).max(8_192),
    stdin: z.string().max(262_144),
    run: z
      .object({
        human: z.object({ userId: z.string().min(1), sessionId: z.string().min(1).nullable() }).strict(),
        agentPageId: z.string().min(1).nullable(),
        conversationId: z.string().min(1),
        runId: z.string().min(1),
      })
      .strict(),
  })
  .strict();

/**
 * One model call on a person's own model key (ADR 0009): the exact chat-completions body text, under a signed
 * `inference-executor` grant. The plane answers either a refusal (JSON) or the upstream's stream itself, marked
 * with `INFERENCE_UPSTREAM_HEADER`.
 */
export const planeInferenceStreamBody = z
  .object({
    grant: z.unknown(),
    signature: z.string().min(1).max(512),
    /** `chat` (default): a model call with `body`. `key_info`: the one-time key check, `body` empty. */
    call: z.enum(['chat', 'key_info']).default('chat'),
    body: z.string().max(8 * 1024 * 1024),
    run: z
      .object({
        human: z.object({ userId: z.string().min(1), sessionId: z.string().min(1).nullable() }).strict(),
        agentPageId: z.null(),
        conversationId: z.string().min(1),
        runId: z.string().min(1),
      })
      .strict(),
  })
  .strict();

/** Present (value `upstream`) when the plane's response body IS the upstream's response. */
export const INFERENCE_UPSTREAM_HEADER = 'x-pagespace-inference';
/** The upstream's own HTTP status, carried beside it. */
export const INFERENCE_UPSTREAM_STATUS_HEADER = 'x-pagespace-upstream-status';

/**
 * Seal a website login to ONE browser worker under a signed `browser-worker` grant (slice 4). The plane
 * verifies the grant, checks `origin` against ITS stored sites, resolves the `password` account and answers
 * the login sealed to `sealTo` (a one-time X25519 key the worker made) — web relays it and cannot read it.
 */
export const planeBrowserFillBody = z
  .object({
    grant: z.unknown(),
    signature: z.string().min(1).max(512),
    origin: z.string().min(1).max(2_048),
    sealTo: z.object({ fillId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/), publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
    run: z
      .object({
        human: z.object({ userId: z.string().min(1), sessionId: z.string().min(1).nullable() }).strict(),
        agentPageId: z.string().min(1).nullable(),
        conversationId: z.string().min(1),
        runId: z.string().min(1),
      })
      .strict(),
  })
  .strict();

const sealedBlob = (maxChars: number) =>
  z
    .object({ v: z.literal(1), epk: z.string().regex(/^[A-Za-z0-9_-]{43}$/), iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/), ct: z.string().min(1).max(maxChars).regex(/^[A-Za-z0-9_-]+$/), tag: z.string().regex(/^[A-Za-z0-9_-]{22}$/) })
    .strict();

/** The plane's capture key (public half), for a browser worker to seal a captured sign-in to (slice 4c). */
export const planeCaptureKeyBody = z.object({}).strict();

/**
 * Store a captured sign-in (slice 4c): sealed by the browser worker to the plane's capture key, relayed by web with the
 * new `session` account's bindings. The plane opens it, keeps only the account's sites, binds it to the person whose
 * login it came from, bounds it by `notAfter` (and its own ceiling), and stores it by an ingress `put`.
 */
export const planeSessionPutBody = z
  .object({
    ref: ref.extend({ kind: z.literal('session') }),
    sealed: sealedBlob(MAX_SESSION_SEALED_CHARS),
    notAfter: z.number().int().positive(),
    // What ingest reads is validated here, not asserted: a session's kind and its stored sites.
    bindings: z.object({ kind: z.literal('session'), allowedOrigins: z.array(z.string().min(1)).min(1).max(50) }).passthrough(),
    scope: z.record(z.string(), z.unknown()),
    consenters,
  })
  .strict();

/** The policy window's counters for a ref (the plane's own usage ledger). */
export const planeUsageBody = z.object({ ref }).strict();

export const planeExecuteBody = z
  .object({
    grant: z.unknown(),
    signature: z.string().min(1).max(512),
    request: z
      .object({
        method: z.string().min(1).max(16),
        url: z.string().min(1).max(8_192),
        headers: z.record(z.string(), z.string()),
        /** Base64 of the exact body bytes. ~1 MiB of body at most. */
        bodyBase64: z.string().max(1_400_000),
      })
      .strict(),
    run: z
      .object({
        human: z.object({ userId: z.string().min(1), sessionId: z.string().min(1).nullable() }).strict(),
        agentPageId: z.string().min(1).nullable(),
        conversationId: z.string().min(1),
        runId: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export type PlanePutBody = z.infer<typeof planePutBody>;
export type PlaneRevokeBody = z.infer<typeof planeRevokeBody>;
export type PlaneDeleteBody = z.infer<typeof planeDeleteBody>;
export type PlaneExecuteBody = z.infer<typeof planeExecuteBody>;
export type PlaneDescribeBody = z.infer<typeof planeDescribeBody>;
export type PlaneRebindBody = z.infer<typeof planeRebindBody>;
export type PlaneUsageBody = z.infer<typeof planeUsageBody>;
export type PlaneOAuthExchangeBody = z.infer<typeof planeOAuthExchangeBody>;
export type PlaneSshHostKeyBody = z.infer<typeof planeSshHostKeyBody>;
export type PlaneSshEnrollBody = z.infer<typeof planeSshEnrollBody>;
export type PlaneSshExecBody = z.infer<typeof planeSshExecBody>;
/** The input shape: `call` may be omitted (a model call). */
export type PlaneInferenceStreamBody = z.input<typeof planeInferenceStreamBody>;
/**
 * Why a model call did not stream back. The reasons are the person's, never an agent's. Every one but
 * `outcome_unknown` means nothing reached OpenRouter; `outcome_unknown` means the request was sent and the exchange
 * broke after, so OpenRouter may have run (and billed) it — never to be re-sent automatically.
 */
export type PlaneInferenceRefusal = { readonly ok: false; readonly reason: 'refused' | 'limits_exceeded' | 'upstream_unreachable' | 'audit_unavailable' | 'outcome_unknown' };
export type PlaneBrowserFillBody = z.infer<typeof planeBrowserFillBody>;
export type PlaneSessionPutBody = z.infer<typeof planeSessionPutBody>;
export type PlaneSshHostKeyResult = { readonly ok: true; readonly fingerprint: string; readonly algorithm: string } | { readonly ok: false; readonly reason: 'unresolvable' | 'address_refused' | 'unreachable' | 'timeout' | 'host_key_mismatch' | 'auth_failed' };
export type PlaneSshEnrollResult =
  | { readonly ok: true; readonly version: number; readonly publicKey: string }
  | { readonly ok: false; readonly reason: 'target_invalid' | 'store_unavailable' | 'kind_mismatch' | 'version_conflict' | 'write_unverified' | 'lock_unavailable' | 'consenters_invalid' | 'identity_refused' };
export type PlaneOAuthExchangeResult =
  | { readonly ok: true; readonly version: number; readonly email: string; readonly scopes: readonly string[] }
  | {
      readonly ok: false;
      readonly reason:
        /** No OAuth client for the provider on the plane. */
        | 'not_configured'
        /** The provider refused the code (expired, used, or for another client). */
        | 'exchange_refused'
        | 'exchange_failed'
        | 'no_refresh_token'
        | 'no_service_granted'
        | 'identity_invalid'
        | 'scope_mismatch'
        | 'malformed'
        | 'store_unavailable'
        | 'kind_mismatch'
        | 'version_conflict'
        | 'write_unverified'
        | 'lock_unavailable'
        | 'consenters_invalid'
        | 'identity_refused';
    };

export type PlaneDescribeResult =
  | { readonly ok: true; readonly policyVersion: number; readonly consenters: PlaneConsenters; readonly revoked: boolean; readonly oauth?: { readonly version: number; readonly scopes: readonly string[]; readonly hasGoogleIdentity?: boolean } }
  | { readonly ok: false; readonly reason: 'not_found' | 'identity_refused' | 'store_unavailable' };
export type PlaneUsageResult = { readonly ok: true; readonly usesThisHour: number; readonly bytesOutThisHour: number; readonly concurrent: number } | { readonly ok: false; readonly reason: 'store_unavailable' };

export const PLANE_ROUTES = {
  put: '/v1/accounts/put',
  revoke: '/v1/accounts/revoke',
  delete: '/v1/accounts/delete',
  describe: '/v1/accounts/describe',
  rebind: '/v1/accounts/rebind',
  usage: '/v1/accounts/usage',
  oauthExchange: '/v1/oauth/exchange',
  sshHostKey: '/v1/ssh/hostkey',
  sshEnroll: '/v1/ssh/enroll',
  sshExec: '/v1/ssh/exec',
  inferenceStream: '/v1/inference/stream',
  browserFill: '/v1/browser/fill',
  captureKey: '/v1/browser/capture-key',
  sessionPut: '/v1/browser/session/put',
  browserRestore: '/v1/browser/session/restore',
  execute: '/v1/http/execute',
} as const;
