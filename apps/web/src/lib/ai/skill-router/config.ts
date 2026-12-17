/**
 * Which embedder and decision model this deployment's router uses, from env.
 * Config only: a missing endpoint or key means the router abstains on every
 * turn (agents still have tool_search + load_skill), never that the turn fails.
 *
 * Env (reported in the PR):
 *   SKILL_ROUTER_EMBEDDINGS_URL     OpenAI-compatible embeddings base URL (TEI / Ollama / vLLM).
 *                                   Falls back to `${OLLAMA_BASE_URL}/v1`.
 *   SKILL_ROUTER_EMBEDDINGS_MODEL   default qwen3-embedding:0.6b
 *   SKILL_ROUTER_EMBEDDINGS_API_KEY optional bearer token
 *   SKILL_ROUTER_DECIDER            jev | pplx-decider | clef | self-hosted | reranker
 *                                   (default: cloud/tenant DEFAULT_HOSTED_DECIDER, onprem self-hosted)
 *   OPENROUTER_DEFAULT_API_KEY      jev, pplx-decider and clef, all on OpenRouter's decisions API
 *                                   (existing key; OPENROUTER_BASE_URL honoured)
 *   SKILL_ROUTER_DECIDER_URL, SKILL_ROUTER_DECIDER_MODEL   self-hosted (default `${OLLAMA_BASE_URL}/v1/systemone`, d1:3b)
 *   SKILL_ROUTER_RERANKER_URL, SKILL_ROUTER_RERANKER_MODEL reranker (TEI; default BAAI/bge-reranker-v2-m3)
 */

import type { DeploymentMode } from '@pagespace/lib/deployment-mode';

export type DeciderKind = 'jev' | 'pplx-decider' | 'clef' | 'self-hosted' | 'reranker';
const DECIDER_KINDS: readonly DeciderKind[] = ['jev', 'pplx-decider', 'clef', 'self-hosted', 'reranker'];
const HOSTED: ReadonlySet<DeciderKind> = new Set(['jev', 'pplx-decider', 'clef']);

/**
 * The cloud/tenant decider when SKILL_ROUTER_DECIDER is unset. Set to the
 * bake-off winner; see the PR for the numbers behind the choice.
 */
export const DEFAULT_HOSTED_DECIDER: DeciderKind = 'jev';

/**
 * The hosted deciders, all served by OpenRouter's decisions API under one key.
 * Pinned to a release: an alias moves when a release ships, and thresholds are
 * fitted per version. OpenRouter answers with the dated checkpoint (e.g.
 * jev-1.14-20261014), which keys the calibration. `typesafe/jev-router` is a
 * different product (an LLM picker), not a decider. Decider v1.1 has no
 * endpoint any more; v1.2 is its successor with the same API.
 */
export const JEV_MODEL = 'typesafe/jev-1.14';
export const PPLX_DECIDER_MODEL = 'perplexity/pplx-decider-v1.2';
export const CLEF_MODEL = 'cloudflare/clef';

const HOSTED_MODELS = { jev: JEV_MODEL, 'pplx-decider': PPLX_DECIDER_MODEL, clef: CLEF_MODEL } as const;
export const SELF_HOSTED_DECIDER_MODEL = 'd1:3b';
export const RERANKER_MODEL = 'BAAI/bge-reranker-v2-m3';
export const EMBEDDINGS_MODEL = 'qwen3-embedding:0.6b';

export interface EmbedderSettings {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string | undefined;
}

export type DeciderSettings =
  | {
      readonly type: 'system-one';
      readonly kind: Exclude<DeciderKind, 'reranker'>;
      readonly url: string;
      readonly model: string;
      readonly apiKey: string | undefined;
      readonly extraBody?: Record<string, unknown>;
    }
  | { readonly type: 'reranker'; readonly url: string; readonly model: string; readonly apiKey: string | undefined };

export interface RouterConfig {
  readonly embedder: EmbedderSettings | null;
  readonly decider: DeciderSettings | null;
}

type Env = Readonly<Record<string, string | undefined>>;

const trimSlash = (url: string) => url.replace(/\/+$/, '');
const nonEmpty = (value: string | undefined) => (value && value.trim() ? value.trim() : undefined);

function resolveDecider(kind: DeciderKind, env: Env): DeciderSettings | null {
  const ollama = nonEmpty(env.OLLAMA_BASE_URL);
  switch (kind) {
    case 'jev':
    case 'pplx-decider':
    case 'clef': {
      const apiKey = nonEmpty(env.OPENROUTER_DEFAULT_API_KEY);
      if (!apiKey) return null;
      // OPENROUTER_BASE_URL names the v1 API; decisions live beside it under /alpha.
      const api = trimSlash(nonEmpty(env.OPENROUTER_BASE_URL) ?? 'https://openrouter.ai/api/v1').replace(/\/v1$/, '');
      return {
        type: 'system-one',
        kind,
        url: `${api}/alpha/decisions`,
        model: HOSTED_MODELS[kind],
        apiKey,
        // Zero data retention, and no silent fallback to a provider that keeps data.
        extraBody: { provider: { zdr: true, data_collection: 'deny', allow_fallbacks: false } },
      };
    }
    case 'self-hosted': {
      const url = nonEmpty(env.SKILL_ROUTER_DECIDER_URL) ?? (ollama ? `${trimSlash(ollama)}/v1/systemone` : undefined);
      if (!url) return null;
      return {
        type: 'system-one',
        kind,
        url,
        model: nonEmpty(env.SKILL_ROUTER_DECIDER_MODEL) ?? SELF_HOSTED_DECIDER_MODEL,
        apiKey: nonEmpty(env.SKILL_ROUTER_DECIDER_API_KEY),
      };
    }
    case 'reranker': {
      const url = nonEmpty(env.SKILL_ROUTER_RERANKER_URL);
      if (!url) return null;
      return {
        type: 'reranker',
        url,
        model: nonEmpty(env.SKILL_ROUTER_RERANKER_MODEL) ?? RERANKER_MODEL,
        apiKey: nonEmpty(env.SKILL_ROUTER_RERANKER_API_KEY),
      };
    }
  }
}

export function resolveRouterConfig(env: Env, mode: DeploymentMode): RouterConfig {
  const embeddingsUrl =
    nonEmpty(env.SKILL_ROUTER_EMBEDDINGS_URL) ??
    (nonEmpty(env.OLLAMA_BASE_URL) ? `${trimSlash(env.OLLAMA_BASE_URL!.trim())}/v1` : undefined);
  const embedder = embeddingsUrl
    ? {
        baseUrl: embeddingsUrl,
        model: nonEmpty(env.SKILL_ROUTER_EMBEDDINGS_MODEL) ?? EMBEDDINGS_MODEL,
        apiKey: nonEmpty(env.SKILL_ROUTER_EMBEDDINGS_API_KEY),
      }
    : null;

  const requested = nonEmpty(env.SKILL_ROUTER_DECIDER);
  let kind: DeciderKind | null;
  if (requested === undefined) kind = mode === 'onprem' ? 'self-hosted' : DEFAULT_HOSTED_DECIDER;
  else kind = (DECIDER_KINDS as readonly string[]).includes(requested) ? (requested as DeciderKind) : null;
  // Onprem has no external AI: a hosted decider is replaced, not called.
  if (kind && mode === 'onprem' && HOSTED.has(kind)) kind = 'self-hosted';

  return { embedder, decider: kind ? resolveDecider(kind, env) : null };
}
