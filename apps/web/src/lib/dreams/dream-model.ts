/**
 * Which model a dream runs on (SLP-3.2). Pure.
 *
 * Cloud and tenant deployments use the background model every nightly pass
 * uses (`BACKGROUND_HEAVY_*`, as memory discovery does). An on-prem deployment
 * has no external AI, so a dream runs on the configured local model — the
 * agent's own when it is a local provider, else its owner's — and is skipped,
 * with a log entry, when neither is local. Gated on `isOnPrem()` by the
 * caller, never `!isCloud()`: a tenant has the cloud feature set.
 */

import {
  BACKGROUND_HEAVY_MODEL,
  BACKGROUND_HEAVY_PROVIDER,
  ONPREM_ALLOWED_PROVIDERS,
} from '@/lib/ai/core/ai-providers-config';

export type DreamModelChoice =
  | { ok: true; provider: string; model: string }
  | { ok: false; reason: 'no_local_model' };

export interface DreamModelInput {
  onPrem: boolean;
  agent: { provider: string | null; model: string | null };
  owner: { provider: string | null; model: string | null };
}

function local(pair: { provider: string | null; model: string | null }): { provider: string; model: string } | null {
  return pair.provider && pair.model && ONPREM_ALLOWED_PROVIDERS.has(pair.provider)
    ? { provider: pair.provider, model: pair.model }
    : null;
}

export function chooseDreamModel(input: DreamModelInput): DreamModelChoice {
  if (!input.onPrem) return { ok: true, provider: BACKGROUND_HEAVY_PROVIDER, model: BACKGROUND_HEAVY_MODEL };
  const chosen = local(input.agent) ?? local(input.owner);
  return chosen ? { ok: true, ...chosen } : { ok: false, reason: 'no_local_model' };
}
