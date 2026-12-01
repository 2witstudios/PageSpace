/**
 * A PERSON'S OWN MODEL KEY (ADR 0009) — the request model the authority and the
 * plane's inference executor share. Pure.
 *
 * A model key is an ordinary user-owned `api_key` agent account with one
 * reserved `providerSlug`, pinned to OpenRouter. It is never an agent's tool:
 * `authorize` (http_request) refuses it, and only `authorizeInference` issues
 * grants for it, with audience `inference-executor` and `agentPageId: null` —
 * the key belongs to the person's model calls, not to any one agent page.
 *
 * One model call is one CanonicalRequest: POST to the pinned chat-completions
 * path, the body digested byte for byte, the model id bound as a resource (so
 * the audit says which model ran, and a restriction could narrow it).
 */
import type { AccountApprovalPolicy, ApprovalScope } from '../approval';
import type { CanonicalOrigin, CanonicalRequest } from '../canonical-request';
import type { HashBytes, OperationRef, UserId } from '../grant';

/** The reserved slug that makes an agent account a person's model key. */
export const MODEL_KEY_PROVIDER_SLUG = 'openrouter-model-key';
export const MODEL_KEY_ACCOUNT_NAME = 'OpenRouter model key';
/** Canonical form (explicit port), as `normalizeOrigin` writes every stored origin. */
export const INFERENCE_ORIGIN = 'https://openrouter.ai:443' as CanonicalOrigin;
export const INFERENCE_PATH = '/api/v1/chat/completions';
/** What the AI SDK's OpenRouter provider posts to; any other URL is refused before a grant is asked for. */
export const INFERENCE_URL = `https://openrouter.ai${INFERENCE_PATH}`;
/** `write`: it spends the person's money, so it needs a bounded policy, but it is never irreversible or privileged. */
export const INFERENCE_OPERATION: OperationRef = { class: 'write', name: 'openrouter.chat_completion' };
/** OpenRouter's "who am I" for a key: free, read-only, used once to check a key when it is added. */
export const KEY_INFO_PATH = '/api/v1/key';
export const KEY_INFO_URL = `https://openrouter.ai${KEY_INFO_PATH}`;
export const KEY_INFO_OPERATION: OperationRef = { class: 'read', name: 'openrouter.key_info' };

/** The two calls a model key can make: a model call, and the one-time key check. */
export type InferenceCall = 'chat' | 'key_info';
/** Large contexts with images run to a few MiB; anything past this is not a model call we send. */
export const MAX_INFERENCE_BODY_BYTES = 8 * 1024 * 1024;
/** The key is sent as a bearer token; stored with this placement for the record (the executor builds the header itself). */
export const MODEL_KEY_PLACEMENT = { in: 'header', name: 'authorization' } as const;

/** How long the standing consent for unattended runs lasts before the person re-adds or renews the key. */
export const MODEL_KEY_DELEGATION_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * The bounded always-allow the person agrees to when they add the key: model calls only, on OpenRouter only,
 * with hourly and concurrency ceilings so a runaway loop (or a prompt injection that keeps an agent busy)
 * cannot spend without limit.
 */
export const MODEL_KEY_LIMITS: AccountApprovalPolicy['limits'] = { maxUsesPerHour: 1200, maxBytesOut: 1024 * 1024 * 1024, maxConcurrent: 12 };

export const MODEL_KEY_SCOPE: ApprovalScope = { origins: [INFERENCE_ORIGIN], operations: [INFERENCE_OPERATION, KEY_INFO_OPERATION], resources: [] };

export function modelKeyApprovalPolicy({ approver }: { readonly approver: UserId }): AccountApprovalPolicy {
  return { scope: MODEL_KEY_SCOPE, trigger: 'irreversible_only', duration: null, limits: MODEL_KEY_LIMITS, approver };
}

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export type InferenceRequestRefusal = 'body_too_large' | 'body_not_json' | 'model_invalid';
export type InferenceRequestVerdict = { readonly ok: true; readonly canonical: CanonicalRequest; readonly model: string } | { readonly ok: false; readonly reason: InferenceRequestRefusal };

/**
 * Canonicalize one model call from the exact body text that will be sent. Both sides run this over the same
 * text — the authority to sign, the plane to verify — so a body changed in between is `digest_mismatch`.
 */
export function canonicalizeInferenceRequest({ body, sha256, call = 'chat' }: { readonly body: string; readonly sha256: HashBytes; readonly call?: InferenceCall }): InferenceRequestVerdict {
  if (call === 'key_info') {
    // A GET with no body: nothing to digest but the empty body, nothing to bind.
    if (body !== '') return { ok: false, reason: 'body_not_json' };
    return {
      ok: true,
      model: '',
      canonical: { channel: 'inference-executor', method: 'GET', origin: INFERENCE_ORIGIN, path: KEY_INFO_PATH, query: [], headers: [], bodySha256: sha256(new Uint8Array(0)), resources: [], operation: KEY_INFO_OPERATION },
    };
  }
  const bytes = new TextEncoder().encode(body);
  if (bytes.byteLength > MAX_INFERENCE_BODY_BYTES) return { ok: false, reason: 'body_too_large' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'body_not_json' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'body_not_json' };
  const model = (parsed as { model?: unknown }).model;
  if (typeof model !== 'string' || !MODEL_ID_RE.test(model)) return { ok: false, reason: 'model_invalid' };
  return {
    ok: true,
    model,
    canonical: {
      channel: 'inference-executor',
      method: 'POST',
      origin: INFERENCE_ORIGIN,
      path: INFERENCE_PATH,
      query: [],
      headers: [['content-type', 'application/json']],
      bodySha256: sha256(bytes),
      resources: [['model', model]],
      operation: INFERENCE_OPERATION,
    },
  };
}

/** Whether an agent account row is a person's model key. */
/**
 * The per-person lock every change to a model key runs under (web's saves and removals), and that the plane's
 * abandoned-model-key sweep takes before it acts on a cleanup ref: a save still running holds it, however long it
 * stalls, so the sweep never clears a ref a save is about to write under.
 */
export function modelKeyLockKey(userId: string): string {
  return `model-key:user:${userId}`;
}

/**
 * How long a save waits for OpenRouter's answer to its key check. Past it the key is kept, unverified (the person is
 * told it could not be checked), rather than holding the save — and the person's lock — open.
 */
export const MODEL_KEY_CHECK_TIMEOUT_MS = 20_000;

/** The person a model key's plane tenant belongs to (`user:<id>`); null for a tenant no model key has. */
export function modelKeyTenantUserId(tenantId: string): string | null {
  return tenantId.startsWith('user:') && tenantId.length > 'user:'.length ? tenantId.slice('user:'.length) : null;
}

export function isModelKeyAccount(row: { readonly providerSlug: string | null }): boolean {
  return row.providerSlug === MODEL_KEY_PROVIDER_SLUG;
}

const MODEL_KEY_RE = /^sk-or-[\x21-\x7e]{16,500}$/;

/** An OpenRouter key as a person pastes it: trimmed, printable, `sk-or-` prefixed. The value never leaves this check except to the plane. */
export function decideModelKeyInput({ apiKey }: { readonly apiKey: unknown }): { readonly ok: true; readonly apiKey: string } | { readonly ok: false; readonly reason: 'key_invalid' } {
  if (typeof apiKey !== 'string') return { ok: false, reason: 'key_invalid' };
  const trimmed = apiKey.trim();
  return MODEL_KEY_RE.test(trimmed) ? { ok: true, apiKey: trimmed } : { ok: false, reason: 'key_invalid' };
}
