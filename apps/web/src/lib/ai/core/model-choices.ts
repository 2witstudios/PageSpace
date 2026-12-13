import { isOnPrem } from '@pagespace/lib/deployment-mode';
import {
  ADMIN_ONLY_PROVIDERS,
  AI_PROVIDERS,
  DIRECT_PLAN_PROVIDERS,
  ONPREM_ALLOWED_PROVIDERS,
  getBackendProvider,
  isDynamicModelProvider,
  isValidModel,
  validateAgentModelSelection,
} from './ai-providers-config';
import { getConfiguredAzureDeployment } from './azure-openai-config';
import { isProviderAvailable } from './ai-utils';
import { discoverOllamaModels } from './ollama-models';
import { discoverLmstudioModels } from './lmstudio-models';
import { offeredModels } from './org-model-policy';
import { requiresProSubscription } from '@/lib/subscription/rate-limit-middleware';

export function isModelProviderAvailable(provider: string) {
  return isProviderAvailable(provider, { isOnPrem: isOnPrem(), onPremAllowed: ONPREM_ALLOWED_PROVIDERS });
}

/**
 * Hosted selections use the curated catalog. A deployment without hosted chat can still offer its local models.
 * Direct-plan providers (glm, anthropic_direct) keep their own deployment credentials independent of OpenRouter, so
 * they are offered wherever their key is set — the admin gate (ADMIN_ONLY_PROVIDERS) restricts who may choose them.
 */
export function canChooseModelProvider(provider: string) {
  return getBackendProvider(provider) === 'openrouter'
    || DIRECT_PLAN_PROVIDERS.has(provider)
    || (ONPREM_ALLOWED_PROVIDERS.has(provider) && !isModelProviderAvailable('openrouter'));
}

const LOCAL_MODEL_FAMILIES: Readonly<Record<string, string>> = {
  ollama: 'local',
  lmstudio: 'local-compatible',
  azure_openai: 'configured',
};

export function modelProviderFromFamily(family: string) {
  return Object.keys(LOCAL_MODEL_FAMILIES).find((provider) => LOCAL_MODEL_FAMILIES[provider] === family) ?? family;
}

/** A configured Azure endpoint names its deployment. Local runtimes report their installed models. */
async function discoverLocalModels(provider: string, userId: string): Promise<Record<string, string> | null> {
  if (provider === 'azure_openai') {
    const deployment = getConfiguredAzureDeployment();
    return deployment ? { [deployment.model]: 'Configured model' } : null;
  }
  if (provider !== 'ollama' && provider !== 'lmstudio') return null;
  const result = await (provider === 'ollama' ? discoverOllamaModels(userId) : discoverLmstudioModels(userId));
  const discovery: { success: boolean; models?: Record<string, string> } = await result.json();
  return discovery.success ? discovery.models ?? {} : null;
}

export async function isDiscoverableModel(provider: string, model: string, userId: string) {
  const models = await discoverLocalModels(provider, userId);
  return models === null || Object.hasOwn(models, model);
}

export async function validateExplicitAgentModelChoice(
  provider: string | null | undefined,
  model: string | null | undefined,
  userId: string,
) {
  const invalid = validateAgentModelSelection(provider, model);
  if (invalid || !provider || !model) return invalid;
  if (!canChooseModelProvider(provider) || !(await isDiscoverableModel(provider, model, userId))) {
    return 'Choose an available chat model.';
  }
  return null;
}

export function isValidModelChoice(provider: string, model: unknown): model is string {
  return typeof model === 'string' && model.trim() === model && model.length > 0
    && (isDynamicModelProvider(provider) || isValidModel(provider, model));
}

function isSelectableProvider(provider: string) {
  return canChooseModelProvider(provider) && isModelProviderAvailable(provider);
}

export function hasChatModels() {
  return Object.keys(AI_PROVIDERS).some(isSelectableProvider);
}

/** The previous page-agent form indexes this map when rendering its picker. */
export function getLegacyChatProviders() {
  return Object.fromEntries(
    Object.keys(AI_PROVIDERS).filter(isSelectableProvider).map((provider) => [provider, { isAvailable: true }]),
  );
}

interface ModelScope {
  userId: string;
  isAdmin: boolean;
  tier?: string;
  driveId: string | null;
  currentProvider: string;
  currentModel: string;
}

export async function getChatModelChoices(scope: ModelScope) {
  const { userId, isAdmin, tier, driveId, currentProvider, currentModel } = scope;
  const policy = await offeredModels(driveId);
  const providers = Object.entries(AI_PROVIDERS).filter(([provider]) =>
    isSelectableProvider(provider)
    && (!ADMIN_ONLY_PROVIDERS.has(provider) || isAdmin)
    && (!policy || Object.hasOwn(policy, provider)));

  const choices = await Promise.all(providers.map(async ([provider, entry]) => {
    const discoveredModels = await discoverLocalModels(provider, userId);
    let models: Record<string, string> = discoveredModels ?? entry.models;
    // Keep existing selections for compatible endpoints that do not name a deployment.
    if (discoveredModels === null && provider === 'azure_openai' && currentProvider === provider && currentModel) {
      models = { [currentModel]: 'Configured model' };
    }

    const allowed = policy?.[provider];
    return Object.entries(models)
      .filter(([id]) => !allowed || allowed.includes(id))
      .map(([id, displayName]) => ({
        id,
        displayName,
        provider: LOCAL_MODEL_FAMILIES[provider] ?? provider,
        requiresPaidPlan: requiresProSubscription(provider, id, tier, isAdmin),
      }));
  }));
  return choices.flat().sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
}
