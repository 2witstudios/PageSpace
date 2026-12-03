/** Server-only catalog. The grouped shape also supports policy and SDK selection by model family. */
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { MODEL_CONTEXT_WINDOWS } from '@pagespace/lib/monitoring/ai-monitoring';
import { hasVisionCapability, hasPdfInputCapability } from './vision-models';
import { getVisibleProviders, FREE_TIER_MODELS, getBackendProvider, isDynamicModelProvider } from './ai-providers-config';

export interface CatalogModel {
  /** Full OpenRouter model id, e.g. "z-ai/glm-5.3-flash". The value to store as an agent's aiModel. */
  id: string;
  /** Human-friendly display name from the catalog. */
  displayName: string;
  /** Provider key this model belongs to, e.g. "openai". */
  provider: string;
  /** True if the model is selectable on the free subscription tier. */
  free: boolean;
  /** Context window size in tokens, when known. */
  contextWindow?: number;
  capabilities?: { imageInput: boolean; pdfInput: boolean };
}

export interface CatalogProvider {
  /** Provider key, e.g. "openai", "anthropic", "ollama". */
  provider: string;
  /** Display name, e.g. "OpenAI". */
  name: string;
  /** True when models are discovered at runtime (local/Azure) — `models` is empty here. */
  dynamic: boolean;
  models: CatalogModel[];
}

/**
 * Build the model catalog grouped by provider, filtered to the providers visible
 * in the current deployment mode. No pricing is included by design.
 */
export function buildModelCatalog(): CatalogProvider[] {
  const visible = getVisibleProviders();
  return Object.entries(visible).map(([provider, cfg]) => ({
    provider,
    name: cfg!.name,
    dynamic: isDynamicModelProvider(provider),
    models: Object.entries(cfg!.models).map(([id, displayName]) => ({
      id,
      displayName: displayName as string,
      provider,
      free: FREE_TIER_MODELS.has(id),
      contextWindow: MODEL_CONTEXT_WINDOWS[id as keyof typeof MODEL_CONTEXT_WINDOWS],
    })),
  }));
}

/** Includes only curated hosted model families, independent of deployment credentials. */
export function buildHostedModelCatalog(): CatalogProvider[] {
  if (isOnPrem()) return [];
  return buildModelCatalog()
    .filter(({ provider }) => getBackendProvider(provider) === 'openrouter')
    .map((family) => ({
      ...family,
      models: family.models.map((model) => ({
        ...model,
        capabilities: {
          imageInput: hasVisionCapability(model.id),
          pdfInput: hasPdfInputCapability(model.id, model.provider),
        },
      })),
    }));
}
