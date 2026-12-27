/**
 * AI Provider Factory Service
 * Resolves managed provider credentials from deployment env vars and
 * instantiates the appropriate AI SDK client. No per-user keys.
 *
 * Every cloud vendor (OpenAI, Anthropic, Google, xAI, …) is served through
 * OpenRouter: the model id already carries the vendor prefix and is forwarded
 * verbatim. Local providers (Ollama, LM Studio, Azure OpenAI) keep their own
 * clients for on-prem deployments.
 */

import { NextResponse } from 'next/server';
import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel } from 'ai';
import { azureDeploymentFromEndpoint } from './azure-openai-config';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAnthropic, type AnthropicLanguageModelOptions } from '@ai-sdk/anthropic';
import { createOllama } from 'ollama-ai-provider-v2';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { getDrivePolicies, getOrgPolicies } from '@pagespace/lib/organizations/policy-reader';
import { modelDecision } from '@pagespace/lib/organizations/org-action-decisions';
import { randomUUID } from 'node:crypto';
import { getManagedProviderKey } from './ai-utils';
import { markManagedConversation, resolveModelKeySource, type ModelKeyDecision, type ModelKeySource } from './model-key-source';
import { createPlaneInferenceFetch } from './plane-inference-fetch';
import { BYOK_UNAVAILABLE_MESSAGE } from './byok-responses';
import { getBackendProvider } from './provider-backend';
import { toolResultMediaAsUserMessage } from './tool-result-media-relocation';
import { withToolResultMediaFallback } from './tool-result-media-fallback';
import { changedInputWarning } from './changed-input-warning';
import { checksThinkingPrefix } from './thinking-guard';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { AI_PROVIDERS, ONPREM_ALLOWED_PROVIDERS, resolveProviderModel } from './ai-providers-config';

// The local/on-prem providers (ONPREM_ALLOWED_PROVIDERS = ollama/lmstudio/azure_openai)
// serve runtime-discovered models that aren't in the static catalog, so catalog
// validation is skipped for them — only their provider name is gated.

export interface ProviderRequest {
  selectedProvider?: string;
  selectedModel?: string;
}

/** Minimal user fields consumed by the provider factory. */
export interface UserProviderRow {
  currentAiProvider: string;
  currentAiModel: string;
}

export interface ProviderFactoryOptions {
  /** Pre-loaded user row. When provided the factory skips its own DB select. */
  user?: UserProviderRow | null;
  /**
   * The drive whose org governs this call (POL-8): the drive of the session it runs in, the same drive its spend
   * is attributed to (SPEND-7). When it belongs to an org, that org's model and provider allowlists are enforced
   * here, at the one place every provider is constructed: the call is REFUSED, never quietly swapped for a default.
   * REQUIRED, so no caller can forget it: `null` is a deliberate statement that the call runs in no drive (the
   * global assistant without one, a person's own background services), which no org policy restricts.
   */
  driveId: string | null;
  /**
   * Other drives whose content this call sends to the model (POL-8): content from drive X reaching a model is governed
   * by X's org too. ask_agent names the consulted agent's drive here, so the agent's org decides as well as the
   * caller's, whoever calls.
   */
  contentDriveIds?: readonly string[];
  /** Retained provenance of derived input, including sources no longer represented by a current drive. */
  contentOrgIds?: readonly string[];
  /**
   * BYOK (ADR 0009): whose key this call runs on, when the caller already decided it (at its credit gate) —
   * so the gate, the provider and billing act on ONE decision. Omitted: decided here.
   */
  keySource?: ModelKeyDecision;
  /** The run this call belongs to, for the audit of a call on the person's own key. */
  modelCall?: { readonly sessionId?: string | null; readonly conversationId?: string | null };
  /**
   * Content that reaches the model beyond `contentDriveIds`/`contentOrgIds`, counted ONLY by the BYOK key decision
   * (ADR 0009 I6): an agent's context drives, memory distilled from orgs. POL-8 judges that content where it is read,
   * so it is not re-judged here.
   */
  keyOnlyContent?: { readonly driveIds?: readonly string[]; readonly orgIds?: readonly string[] };
}

/**
 * POL-8: the first refusal among the orgs of these drives for any of these (provider, model) uses, read now. Every
 * drive must allow every use (the intersection of their allowlists). Exported for model uses that do not go through
 * an AI SDK provider (the realtime voice handshake).
 */
export async function orgModelRefusal(
  driveIds: ReadonlyArray<string | null | undefined>,
  uses: ReadonlyArray<{ modelId: string; provider: string }>,
  contentOrgIds: readonly string[] = [],
): Promise<ProviderError | null> {
  for (const driveId of new Set(driveIds.filter((id): id is string => Boolean(id)))) {
    const policies = (await getDrivePolicies(driveId))?.policies ?? null;
    for (const use of uses) {
      const decision = modelDecision(policies, use);
      if (!decision.ok) return { error: decision.message, status: decision.status, code: decision.code, policy: decision.policy };
    }
  }
  for (const orgId of new Set(contentOrgIds)) {
    const policies = await getOrgPolicies(orgId);
    for (const use of uses) {
      const decision = modelDecision(policies, use);
      if (!decision.ok) return { error: decision.message, status: decision.status, code: decision.code, policy: decision.policy };
    }
  }
  return null;
}

export interface ProviderResult {
  model: LanguageModel;
  provider: string;
  modelName: string;
  /** Whose key the call runs on: `user_key` is never billed in credits (ADR 0009). Absent = `managed`. */
  keySource?: ModelKeySource;
}

export interface ProviderError {
  error: string;
  status: number;
  /** Set when an org policy refused the call (POL-8), with the policy's key; `byok_unavailable` when the person's own key cannot be used (ADR 0009). */
  code?: 'org_policy' | 'byok_unavailable';
  policy?: string;
}

function byokUnavailable(): ProviderError {
  return { error: BYOK_UNAVAILABLE_MESSAGE, status: 503, code: 'byok_unavailable' };
}

/**
 * OpenRouter on the person's own key (ADR 0009): no key here at all — the plane-backed fetch turns each request
 * into a one-use grant the credential plane verifies before it adds the key. Always OpenRouter's real origin:
 * `OPENROUTER_BASE_URL` (a test stub for PageSpace's key) never applies to a person's key.
 */
function userKeyOpenRouter(userId: string, options: Pick<ProviderFactoryOptions, 'modelCall'>) {
  return createOpenRouter({
    apiKey: 'held-by-the-credential-plane',
    fetch: createPlaneInferenceFetch({
      authority: getAccountAuthority(),
      context: {
        userId,
        sessionId: options.modelCall?.sessionId ?? null,
        conversationId: options.modelCall?.conversationId ?? `model-call-${randomUUID()}`,
        runId: randomUUID(),
      },
    }),
  });
}

function keyDecisionStale(): ProviderError {
  return { error: 'The model for this request changed while it was starting. Nothing was sent; try again.', status: 409 };
}

function notConfigured(provider: string): ProviderError {
  return {
    error: `${provider} provider is not configured on this deployment.`,
    status: 503,
  };
}

export async function createAIProvider(
  userId: string,
  request: ProviderRequest,
  options: ProviderFactoryOptions,
): Promise<ProviderResult | ProviderError> {
  const { selectedProvider, selectedModel } = request;

  const user = options.user ?? (await db.select().from(users).where(eq(users.id, userId)))[0];

  // Resolve (provider, model) as one atomic pair, with catalog enforcement —
  // shared with the routes (credit gate, admin-only checks) via resolveProviderModel
  // so every caller keys off the SAME provider that actually runs. An unknown
  // (provider, model) is SUBSTITUTED with the default rather than forwarded — so a
  // selection left on a removed value, or `glm` + an invalid model, degrades to the
  // working default instead of being sent verbatim to OpenRouter. (Explicit invalid
  // *selections* are still rejected with a 400 at the settings PATCH boundary.)
  const resolved = resolveProviderModel(
    selectedProvider,
    selectedModel,
    user?.currentAiProvider,
    user?.currentAiModel,
  );
  const currentProvider = resolved.provider;
  const currentModel = resolved.model;

  // POL-8: the org's model and provider allowlists, read now (no cache). BOTH the pair that will run and the pair
  // that was asked for must be allowed: an allowlist that let the resolver swap a refused selection for the
  // default would run a model the org never allowed, and call it a success.
  // Every drive whose content the call carries is judged: the governing drive and any named content drive.
  const asked = selectedModel || selectedProvider ? { modelId: selectedModel ?? currentModel, provider: selectedProvider ?? currentProvider } : null;
  const refusal = await orgModelRefusal(
    [options.driveId, ...(options.contentDriveIds ?? [])],
    [{ modelId: currentModel, provider: currentProvider }, ...(asked ? [asked] : [])],
    options.contentOrgIds,
  );
  if (refusal) return refusal;

  // Deployment policy: on-prem only permits the local/BAA-eligible providers.
  if (
    isOnPrem() &&
    !ONPREM_ALLOWED_PROVIDERS.has(currentProvider)
  ) {
    return {
      error: `Provider "${currentProvider}" is not available in on-premise mode.`,
      status: 403,
    };
  }

  // ADR 0009: one decision about whose key runs, shared with the gate when the caller made it there.
  const keyDecision =
    options.keySource ??
    (await resolveModelKeySource({
      userId,
      provider: currentProvider,
      driveId: options.driveId,
      contentDriveIds: [...(options.contentDriveIds ?? []), ...(options.keyOnlyContent?.driveIds ?? [])],
      contentOrgIds: [...(options.contentOrgIds ?? []), ...(options.keyOnlyContent?.orgIds ?? [])],
      conversationId: options.modelCall?.conversationId ?? null,
    }));
  if (keyDecision.source === 'refused') return byokUnavailable();
  // I10: a managed call marks its conversation BEFORE it runs, so no content it produces is ever saved unmarked.
  if (keyDecision.source === 'managed') await markManagedConversation(options.modelCall?.conversationId);
  // A gate that decided on the person's key decided it for OpenRouter. Should the pair that runs not be OpenRouter
  // (the saved selection changed between the two reads), that decision does not hold: a call on PageSpace's key
  // must never be recorded as the person's (it would be neither held nor charged), so it is refused, not run.
  if (keyDecision.source === 'user_key' && getBackendProvider(currentProvider) !== 'openrouter') return keyDecisionStale();
  const keySource: ModelKeySource = keyDecision.source;

  try {
    let model;

    if (currentProvider === 'ollama') {
      const managed = getManagedProviderKey('ollama');
      if (!managed?.baseUrl) return notConfigured('Ollama');

      try { new URL(managed.baseUrl); } catch {
        return { error: 'Ollama base URL is not a valid URL.', status: 500 };
      }

      const { isFetchBridgeInitialized, getFetchBridge } = await import('@/lib/fetch-bridge');
      const useBridge = isFetchBridgeInitialized() && getFetchBridge().isUserConnected(userId);

      if (!useBridge) {
        const { validateLocalProviderURL } = await import('@pagespace/lib/security/url-validator');
        const ok = await validateLocalProviderURL(managed.baseUrl);
        if (!ok.valid) {
          return { error: `Ollama base URL blocked: ${ok.error}`, status: 500 };
        }
      }

      const ollamaProvider = createOllama({
        baseURL: `${managed.baseUrl}/api`,
        ...(useBridge ? {
          fetch: (await import('@/lib/fetch-bridge/ws-proxy-fetch')).createWsProxyFetch(userId, getFetchBridge()),
        } : {}),
      });
      model = ollamaProvider(currentModel);
    } else if (currentProvider === 'lmstudio') {
      const managed = getManagedProviderKey('lmstudio');
      if (!managed?.baseUrl) return notConfigured('LM Studio');

      try { new URL(managed.baseUrl); } catch {
        return { error: 'LM Studio base URL is not a valid URL.', status: 500 };
      }

      const { isFetchBridgeInitialized: isLmInit, getFetchBridge: getLmBridge } = await import('@/lib/fetch-bridge');
      const useBridge = isLmInit() && getLmBridge().isUserConnected(userId);

      if (!useBridge) {
        const { validateLocalProviderURL } = await import('@pagespace/lib/security/url-validator');
        const ok = await validateLocalProviderURL(managed.baseUrl);
        if (!ok.valid) {
          return { error: `LM Studio base URL blocked: ${ok.error}`, status: 500 };
        }
      }

      const lmstudioProvider = createOpenAICompatible({
        name: 'lmstudio',
        baseURL: managed.baseUrl,
        ...(useBridge ? {
          fetch: (await import('@/lib/fetch-bridge/ws-proxy-fetch')).createWsProxyFetch(userId, getLmBridge()),
        } : {}),
      });
      model = lmstudioProvider(currentModel);
    } else if (currentProvider === 'azure_openai') {
      const managed = getManagedProviderKey('azure_openai');
      if (!managed?.apiKey || !managed?.baseUrl) return notConfigured('Azure OpenAI');

      const { validateLocalProviderURL } = await import('@pagespace/lib/security/url-validator');
      const ok = await validateLocalProviderURL(managed.baseUrl);
      if (!ok.valid) {
        return { error: `Azure OpenAI endpoint URL blocked: ${ok.error}`, status: 500 };
      }

      const deployment = azureDeploymentFromEndpoint(managed.baseUrl);
      if (deployment && currentModel !== deployment.model) {
        return { error: 'This chat model is unavailable.', status: 400 };
      }

      const azureProvider = createOpenAICompatible(deployment ? {
        name: 'azure_openai',
        baseURL: deployment.baseURL,
        headers: { 'api-key': managed.apiKey },
        queryParams: { 'api-version': deployment.apiVersion },
      } : {
        name: 'azure_openai',
        apiKey: managed.apiKey,
        baseURL: managed.baseUrl,
      });
      model = azureProvider(currentModel);
    } else if (currentProvider === 'glm') {
      const managed = getManagedProviderKey('glm');
      if (!managed?.apiKey) return notConfigured('GLM Coder Plan');
      const glmProvider = createOpenAICompatible({
        name: 'glm',
        apiKey: managed.apiKey,
        baseURL: 'https://api.z.ai/api/coding/paas/v4',
      });
      // Z.ai takes a tool result's images and files in the user message after the
      // tool messages, not in the tool message (its OpenAPI: tool content is a
      // string). The SDK alone would send them as base64 text; the relocation
      // carries them as media, and the fallback retries without them if the
      // endpoint ever refuses that request (tool-result-media-relocation.ts).
      model = withToolResultMediaFallback(
        wrapLanguageModel({ model: glmProvider(currentModel), middleware: toolResultMediaAsUserMessage }),
      );
    } else if (currentProvider === 'anthropic_direct') {
      // Native Anthropic API on the deployment's own credits. The catalog key is the
      // bare Anthropic model id (`claude-opus-5-5`), forwarded as-is.
      const managed = getManagedProviderKey('anthropic_direct');
      if (!managed?.apiKey) return notConfigured('Anthropic API');
      const anthropicProvider = createAnthropic({
        apiKey: managed.apiKey,
        ...(managed.baseUrl ? { baseURL: managed.baseUrl } : {}),
      });
      model = anthropicProvider(currentModel);
      // The agent loops keep signed thinking valid themselves (thinking-guard.ts). Should one miss a
      // change, the API leaves the block out instead of refusing the turn, and that is logged.
      // Adaptive thinking is what these models run anyway: the setting is not accepted without it.
      if (checksThinkingPrefix(currentModel)) {
        const anthropic = {
          thinking: { type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } },
        } satisfies AnthropicLanguageModelOptions;
        model = wrapLanguageModel({
          model,
          middleware: [defaultSettingsMiddleware({ settings: { providerOptions: { anthropic } } }), changedInputWarning],
        });
      }
    } else {
      // Every cloud vendor is served through OpenRouter. The model id already
      // carries its vendor prefix (openai/…, anthropic/…) and is forwarded as-is.
      const managed = getManagedProviderKey('openrouter');
      // A person's own key needs no deployment key at all.
      if (keySource === 'managed' && !managed?.apiKey) return notConfigured('OpenRouter');
      // X-OpenRouter-Cache enables OpenRouter's response cache (default 300s TTL):
      // byte-identical repeat requests are served from cache at $0 with zeroed
      // usage. See timestamp-utils.ts — the system-prompt timestamp is bucketed
      // to the cache window so genuine repeats (regenerate/retry) can HIT.
      const openrouter = keySource === 'user_key' ? userKeyOpenRouter(userId, options) : createOpenRouter({
        apiKey: managed?.apiKey,
        // OPENROUTER_BASE_URL lets a non-prod environment (e.g. e2e) redirect the
        // OpenRouter API at a deterministic stub that returns known usage.cost, so
        // billing can be asserted end-to-end. Unset in prod → real OpenRouter.
        ...(process.env.OPENROUTER_BASE_URL ? { baseURL: process.env.OPENROUTER_BASE_URL } : {}),
        headers: { 'X-OpenRouter-Cache': 'true' },
      });
      // usage: { include: true } turns on OpenRouter usage accounting so the
      // response carries the authoritative per-request cost under
      // providerMetadata.openrouter.usage.cost — the basis we bill on (see
      // extractOpenRouterCostDollars / trackAIUsage). Without it, cost is undefined.
      //
      // extraBody.provider is OpenRouter request-body provider routing (merged into
      // the request body by the SDK):
      //   require_parameters: true — only route to upstream providers that actually
      //     honor every param we send (notably `tools`). A provider that silently
      //     ignores tools can never call the `finish` tool, which is a root cause of
      //     "agent runs tools then never finishes". This forces tool-capable routing.
      //   allow_fallbacks: true — keep OpenRouter's automatic failover to the next
      //     healthy provider when one errors, reducing mid-stream disconnects.
      model = openrouter.chat(currentModel, {
        usage: { include: true },
        extraBody: {
          provider: {
            require_parameters: true,
            allow_fallbacks: true,
          },
        },
      });
    }

    return {
      model,
      provider: currentProvider,
      modelName: currentModel,
      keySource,
    };
  } catch (error) {
    console.error('Error creating AI provider:', error);
    return {
      error: 'Failed to initialize AI provider. Please check your settings and try again.',
      status: 500,
    };
  }
}

/**
 * Updates user's current provider and model settings if they've changed.
 * When `options.user` is provided the function skips its own DB select.
 */
export async function updateUserProviderSettings(
  userId: string,
  selectedProvider?: string,
  selectedModel?: string,
  options?: Pick<ProviderFactoryOptions, 'user'>,
): Promise<void> {
  if (!selectedProvider || !selectedModel) return;

  const user = options?.user ?? (await db.select().from(users).where(eq(users.id, userId)))[0];

  if (selectedProvider !== user?.currentAiProvider || selectedModel !== user?.currentAiModel) {
    await db
      .update(users)
      .set({
        currentAiProvider: selectedProvider,
        currentAiModel: selectedModel,
      })
      .where(eq(users.id, userId));
  }
}

export type OpenRouterImageClient = ReturnType<typeof createOpenRouter>;

/**
 * The provider (the catalog key) an OpenRouter model id belongs to: the catalog provider listing it, else its vendor
 * prefix (an image model is not in the chat catalog). What the provider allowlist names.
 */
function providerOfModelId(modelId: string): string {
  const listed = Object.entries(AI_PROVIDERS).find(([, cfg]) => modelId in cfg.models)?.[0];
  return listed ?? modelId.split('/')[0];
}

/**
 * The image-generation client (POL-8): built here, beside every other provider, so the drive's org model and provider
 * allowlists judge the image model exactly as they judge a chat model. Refused, never substituted.
 */
export async function createImageProvider(
  request: { model: string },
  options: Pick<ProviderFactoryOptions, 'driveId' | 'contentDriveIds' | 'contentOrgIds' | 'keySource' | 'modelCall'> & {
    /** Whose own key may pay for the image (the billed person); absent = PageSpace's key. */
    readonly userId?: string;
  },
): Promise<{ client: OpenRouterImageClient; provider: string; modelName: string; keySource: ModelKeySource } | ProviderError> {
  const provider = providerOfModelId(request.model);
  const refusal = await orgModelRefusal([options.driveId, ...(options.contentDriveIds ?? [])], [{ modelId: request.model, provider }], options.contentOrgIds);
  if (refusal) return refusal;
  const keyDecision =
    options.keySource ??
    (options.userId === undefined
      ? { source: 'managed' as const }
      : await resolveModelKeySource({
          userId: options.userId,
          provider: 'openrouter',
          driveId: options.driveId,
          contentDriveIds: options.contentDriveIds,
          contentOrgIds: options.contentOrgIds,
          conversationId: options.modelCall?.conversationId ?? null,
        }));
  if (keyDecision.source === 'refused') return byokUnavailable();
  if (keyDecision.source === 'user_key' && options.userId !== undefined) return { client: userKeyOpenRouter(options.userId, options), provider, modelName: request.model, keySource: 'user_key' };
  const managed = getManagedProviderKey('openrouter');
  if (!managed?.apiKey) return notConfigured('OpenRouter');
  const client = createOpenRouter({
    apiKey: managed.apiKey,
    ...(process.env.OPENROUTER_BASE_URL ? { baseURL: process.env.OPENROUTER_BASE_URL } : {}),
    headers: { 'X-OpenRouter-Cache': 'true' },
  });
  return { client, provider, modelName: request.model, keySource: 'managed' };
}

export function createProviderErrorResponse(error: ProviderError): NextResponse {
  return NextResponse.json({ error: error.error }, { status: error.status });
}

export function isProviderError<T extends object>(result: T | ProviderError): result is ProviderError {
  return 'error' in result;
}
