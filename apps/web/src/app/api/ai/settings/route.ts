import { resolvePersonalCapabilityTier } from '@pagespace/lib/billing/deployment-capability';
import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, getPrincipalDriveAccess, isAuthError } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { resolveProviderModel, ADMIN_ONLY_PROVIDERS } from '@/lib/ai/core/ai-providers-config';
import { canChooseModelProvider, getChatModelChoices, hasChatModels, isDiscoverableModel, isModelProviderAvailable, isValidModelChoice, modelProviderFromFamily } from '@/lib/ai/core/model-choices';
import { aiSettingsRepository } from '@/lib/repositories/ai-settings-repository';
import { requiresProSubscription } from '@/lib/subscription/rate-limit-middleware';
import { isOnPrem } from '@pagespace/lib/deployment-mode';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

const GONE_RESPONSE = {
  error: 'Per-user API key configuration has been retired. AI providers are now managed at the deployment level.',
};

/** Account defaults and model choices, scoped to the drive's current model policy when requested. */
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'ai_settings', resourceId: 'get', details: { reason: 'auth_failed', method: 'GET', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;

    const { searchParams } = new URL(request.url);
    const driveId = searchParams.get('driveId');
    if (driveId && !(await getPrincipalDriveAccess(auth, driveId))) {
      // A member the org's sign-in policy holds back is told to sign in again, not just refused (D-OW-45).
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }

    const user = await aiSettingsRepository.getUserSettings(userId);
    const isAdmin = auth.role === 'admin';
    const tier = resolvePersonalCapabilityTier(user?.subscriptionTier);

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'ai_settings', resourceId: userId, details: {
      action: 'get_settings',
    } });

    // Resolve the stored pair through the same function the provider factory uses, so
    // the selection we report is the one that would actually run. A user whose stored
    // model has since been delisted from the catalog (model retirements happen every
    // catalog refresh) would otherwise be shown a model the selector can't offer, while
    // their requests silently ran the substituted default. Local/dynamic providers serve
    // runtime-discovered models, so resolveProviderModel gates only their name.
    const { provider: currentProvider, model: currentModel } = resolveProviderModel(
      null,
      null,
      user?.currentAiProvider,
      user?.currentAiModel,
    );

    const chatModels = await getChatModelChoices({ userId, isAdmin, tier, driveId, currentProvider, currentModel });
    const settings = {
      currentProvider,
      currentModel,
      imageGenerationModel: user?.imageGenerationModel ?? null,
      isAdmin,
      userSubscriptionTier: tier,
      imageGenerationAvailable: !isOnPrem(),
      isAnyProviderConfigured: hasChatModels(),
      chatModels,
    };
    if (searchParams.get('view') === 'models') return NextResponse.json(settings);

    // Previously deployed clients index providers directly and apply the allowlist locally.
    const allowedModels: Record<string, string[]> = {};
    for (const choice of chatModels) {
      const provider = modelProviderFromFamily(choice.provider);
      (allowedModels[provider] ??= []).push(choice.id);
    }
    const providers = Object.fromEntries(
      Object.keys(allowedModels).map((provider) => [provider, { isAvailable: true }]),
    );
    return NextResponse.json({ ...settings, providers, allowedModels });
  } catch (error) {
    loggers.ai.error('Failed to get AI settings', error as Error);
    return NextResponse.json(
      { error: 'Failed to retrieve settings' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/ai/settings — RETIRED
 * Per-user API keys are no longer accepted; deployment env vars are the single source.
 */
export async function POST() {
  return NextResponse.json(GONE_RESPONSE, { status: 410 });
}

/**
 * DELETE /api/ai/settings — RETIRED
 * Per-user API keys are no longer accepted.
 */
export async function DELETE() {
  return NextResponse.json(GONE_RESPONSE, { status: 410 });
}

/**
 * PATCH /api/ai/settings
 * Updates user's current provider/model selection. Rejects providers that are unavailable on this deployment.
 */
export async function PATCH(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'ai_settings', resourceId: 'update_selection', details: { reason: 'auth_failed', method: 'PATCH', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;

    const body = await request.json().catch(() => null);
    const { provider: family, model } = body ?? {};
    const provider = typeof family === 'string' ? modelProviderFromFamily(family) : null;
    const isAdmin = auth.role === 'admin';

    if (typeof provider !== 'string' || !isValidModelChoice(provider, model)) {
      return NextResponse.json({ error: 'Choose a valid chat model.' }, { status: 400 });
    }
    if (!canChooseModelProvider(provider) || !isModelProviderAvailable(provider)) {
      return NextResponse.json({ error: 'This chat model is unavailable.' }, { status: 503 });
    }
    if (ADMIN_ONLY_PROVIDERS.has(provider) && !isAdmin) {
      return NextResponse.json({ error: 'This chat model is unavailable.' }, { status: 403 });
    }

    if (!(await isDiscoverableModel(provider, model, userId))) {
      return NextResponse.json({ error: 'Choose a valid chat model.' }, { status: 400 });
    }

    const user = await aiSettingsRepository.getUserSettings(userId);
    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    if (requiresProSubscription(provider, model, resolvePersonalCapabilityTier(user.subscriptionTier), isAdmin)) {
      return NextResponse.json(
        {
          error: 'Subscription required',
          message: 'This model is available on paid plans.',
          upgradeUrl: '/settings/plan',
        },
        { status: 403 }
      );
    }

    try {
      await aiSettingsRepository.updateProviderSettings(userId, { provider, model });

      auditRequest(request, { eventType: 'data.write', userId, resourceType: 'ai_settings', resourceId: provider, details: {
        action: 'update_model_selection',
        provider,
        model,
      } });

      return NextResponse.json(
        {
          success: true,
          provider,
          model,
          message: 'Model selection updated successfully',
        },
        { status: 200 }
      );
    } catch (updateError) {
      loggers.ai.error('Failed to update model selection', updateError as Error, { provider, model });
      return NextResponse.json(
        { error: 'Failed to update model selection' },
        { status: 500 }
      );
    }
  } catch (error) {
    loggers.ai.error('Failed to update settings', error as Error);
    return NextResponse.json(
      { error: 'Failed to update settings' },
      { status: 500 }
    );
  }
}
