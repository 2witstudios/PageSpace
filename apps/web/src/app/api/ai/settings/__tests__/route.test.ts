import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SessionAuthResult } from '@/lib/auth';

vi.mock('@/lib/repositories/ai-settings-repository', () => ({
  aiSettingsRepository: {
    getUserSettings: vi.fn(),
    updateProviderSettings: vi.fn(),
  },
}));

// No org sign-in policy holds the caller back here: a refusal stays the route's own (D-OW-45 is proven elsewhere).
vi.mock('@pagespace/lib/permissions/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/permissions/permissions')>()),
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
  getPrincipalDriveAccess: vi.fn(async () => true),
}));

vi.mock('@/lib/ai/core/ollama-models', () => ({
  discoverOllamaModels: vi.fn(async () => Response.json({
    success: true,
    models: { 'llama3.2:latest': 'Llama 3.2' },
    baseUrl: 'http://localhost:11434',
  })),
}));

vi.mock('@/lib/ai/core/org-model-policy', () => ({
  offeredModels: vi.fn(async () => null),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => {
  const child = vi.fn(() => ({
    info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(),
    child: vi.fn(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })),
  }));
  return {
    loggers: {
      ai: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), child },
    },
    logger: { child },
  };
});

vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/deployment-mode', () => ({
  isOnPrem: vi.fn(() => false),
}));

vi.mock('@/lib/subscription/rate-limit-middleware', () => ({
  requiresProSubscription: vi.fn(() => false),

}));

import { GET, POST, PATCH, DELETE } from '../route';
import { aiSettingsRepository } from '@/lib/repositories/ai-settings-repository';
import { authenticateRequestWithOptions, getPrincipalDriveAccess, isAuthError } from '@/lib/auth';
import { offeredModels } from '@/lib/ai/core/org-model-policy';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { requiresProSubscription } from '@/lib/subscription/rate-limit-middleware';

const ENV_KEYS = [
  'OPENROUTER_DEFAULT_API_KEY',
  'OPENAI_DEFAULT_API_KEY',
  'OLLAMA_BASE_URL',
  'LMSTUDIO_BASE_URL',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT',
  'GLM_CODER_DEFAULT_API_KEY',
] as const;

const mockUserId = 'user_123';

const mockSession = (userId: string, role: 'user' | 'admin' = 'user'): SessionAuthResult => ({
  userId,
  tokenVersion: 0,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role,
  adminRoleVersion: 0,
});

function makeRequest(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown): Request {
  return new Request('http://localhost:3000/api/ai/settings?view=models', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('AI settings route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSession(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(isOnPrem).mockReturnValue(false);
    vi.mocked(requiresProSubscription).mockReturnValue(false);
    vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
      id: mockUserId,
      currentAiProvider: 'openai',
      currentAiModel: 'openai/gpt-5.4-nano',
      subscriptionTier: 'pro',
      imageGenerationModel: null,
    });
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  describe('GET', () => {
    it('lets the previous Imago picker index the current response and apply model policy', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      process.env.OLLAMA_BASE_URL = 'https://local.example.test';
      vi.mocked(offeredModels).mockResolvedValueOnce({ openai: ['openai/gpt-5.4-nano'] });

      const response = await GET(new Request('http://localhost:3000/api/ai/settings?driveId=drive-org'));
      const providerSettings = await response.json();
      // The previous compact picker directly indexes the map on every catalog family.
      const previousClientCanChoose = (providerId: string) =>
        (providerSettings.providers[providerId]?.isAvailable ?? false)
        && (!providerSettings.allowedModels || providerId in providerSettings.allowedModels);

      expect(['openai', 'anthropic', 'ollama', 'glm'].filter(previousClientCanChoose)).toEqual(['openai']);
      expect(providerSettings.userSubscriptionTier).toBe('pro');
      expect(providerSettings.allowedModels.openai).toEqual(['openai/gpt-5.4-nano']);
      expect(JSON.stringify(providerSettings)).not.toContain('local.example.test');
    });

    it('returns an indexable empty map to the previous Imago picker when no models are configured', async () => {
      const providerSettings = await (await GET(new Request('http://localhost:3000/api/ai/settings'))).json();
      expect(providerSettings.providers.openai?.isAvailable ?? false).toBe(false);
    });

    it('POL-8 (partial) with a driveId the caller can reach, returns the models that drive\'s org allows, as the server computed them', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      vi.mocked(offeredModels).mockResolvedValueOnce({ openai: ['openai/gpt-5.4-nano'] });
      const response = await GET(new Request('http://localhost:3000/api/ai/settings?view=models&driveId=drive-org'));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(getPrincipalDriveAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: mockUserId }), 'drive-org');
      expect(offeredModels).toHaveBeenCalledWith('drive-org');
      expect(body.chatModels).toEqual([expect.objectContaining({ id: 'openai/gpt-5.4-nano' })]);
      expect(body).not.toHaveProperty('allowedModels');
    });

    it('POL-8 (partial) a drive the caller cannot reach is not found, and its policy is never read', async () => {
      vi.mocked(getPrincipalDriveAccess).mockResolvedValueOnce(false);
      const response = await GET(new Request('http://localhost:3000/api/ai/settings?view=models&driveId=drive-other'));

      expect(response.status).toBe(404);
      expect(offeredModels).not.toHaveBeenCalled();
    });

    it('offers an empty list when no chat models are configured', async () => {
      const body = await (await GET(makeRequest('GET'))).json();
      expect(body.chatModels).toEqual([]);
      expect(body.isAnyProviderConfigured).toBe(false);
    });

    it('offers only curated OpenRouter models to regular users in a hosted deployment', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';

      const body = await (await GET(makeRequest('GET'))).json();

      expect(body).not.toHaveProperty('providers');
      expect(body).not.toHaveProperty('pageSpaceBackend');
      expect(body.isAnyProviderConfigured).toBe(true);
      expect(body.chatModels).toContainEqual(expect.objectContaining({ id: 'z-ai/glm-5.3-flash', displayName: 'GLM 5.3 Flash' }));
      expect(body.chatModels.every((model: { id: string }) => model.id.includes('/'))).toBe(true);
    });

    it('returns isAdmin: false for regular users', async () => {
      const response = await GET(makeRequest('GET'));
      expect((await response.json()).isAdmin).toBe(false);
    });

    it('returns isAdmin: true for admin users', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSession(mockUserId, 'admin'));

      const response = await GET(makeRequest('GET'));
      expect((await response.json()).isAdmin).toBe(true);
    });

    it('offers the direct plans to admins alongside the hosted catalog', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSession(mockUserId, 'admin'));
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-key';
      const body = await (await GET(makeRequest('GET'))).json();
      expect(body.chatModels).toContainEqual(expect.objectContaining({ id: 'z-ai/glm-5.3-flash' }));
      expect(body.chatModels).toContainEqual(expect.objectContaining({ id: 'glm-5.4' }));
      expect(body.chatModels).toContainEqual(expect.objectContaining({ id: 'claude-haiku-5-5' }));
    });

    it('hides the direct plans from non-admins in the hosted catalog', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSession(mockUserId, 'user'));
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-key';
      const body = await (await GET(makeRequest('GET'))).json();
      expect(body.chatModels.every((model: { id: string }) => model.id !== 'glm-5.4' && model.id !== 'claude-haiku-5-5')).toBe(true);
      expect(body.chatModels).toContainEqual(expect.objectContaining({ id: 'anthropic/claude-haiku-5.5' }));
    });

    it.each([true, false])('shows discovered model choices when hosted chat is unavailable (on-prem: %s)', async (onPrem) => {
      vi.mocked(isOnPrem).mockReturnValue(onPrem);
      if (onPrem) process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';

      const body = await (await GET(makeRequest('GET'))).json();

      expect(body.chatModels).toEqual([
        { id: 'llama3.2:latest', displayName: 'Llama 3.2', provider: 'local', requiresPaidPlan: false },
      ]);
      expect(body.imageGenerationAvailable).toBe(!onPrem);
      expect(JSON.stringify(body)).not.toContain('http://localhost:11434');
      expect(body).not.toHaveProperty('providers');
    });

    it('offers a configured Azure deployment to a fresh on-prem account and accepts that choice', async () => {
      vi.mocked(isOnPrem).mockReturnValue(true);
      process.env.AZURE_OPENAI_API_KEY = 'azure-test-key';
      process.env.AZURE_OPENAI_ENDPOINT = 'https://azure.example.test/openai/deployments/private-chat/';
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'zai',
        currentAiModel: 'z-ai/glm-5.3-flash',
        subscriptionTier: 'free',
        imageGenerationModel: null,
      });
      const settings = await (await GET(makeRequest('GET'))).json();
      expect(settings.chatModels).toEqual([
        { provider: 'configured', id: 'private-chat', displayName: 'Configured model', requiresPaidPlan: false },
      ]);
      expect(settings).toMatchObject({ currentModel: 'private-chat', isAnyProviderConfigured: true });
      expect(JSON.stringify(settings)).not.toContain('azure.example.test');
      expect(aiSettingsRepository.updateProviderSettings).not.toHaveBeenCalled();

      const [{ provider, id }] = settings.chatModels;
      expect((await PATCH(makeRequest('PATCH', { provider, model: 'another-deployment' }))).status).toBe(400);
      expect(aiSettingsRepository.updateProviderSettings).not.toHaveBeenCalled();
      expect((await PATCH(makeRequest('PATCH', { provider, model: id }))).status).toBe(200);
      expect(aiSettingsRepository.updateProviderSettings).toHaveBeenCalledWith(mockUserId, {
        provider: 'azure_openai', model: 'private-chat',
      });
    });

    it('returns the selection and refuses a retired personal Business tier', async () => {
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'anthropic',
        currentAiModel: 'anthropic/claude-sonnet-4.6',
        subscriptionTier: 'business',
        imageGenerationModel: null,
      });

      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      vi.mocked(requiresProSubscription).mockImplementation((_, __, tier) => tier === 'free');
      const response = await GET(makeRequest('GET'));
      const body = await response.json();

      expect(body.currentProvider).toBe('anthropic');
      expect(body.currentModel).toBe('anthropic/claude-sonnet-4.6');
      expect(body.chatModels).toContainEqual(expect.objectContaining({ id: body.currentModel, requiresPaidPlan: true }));
    });

    it('falls back to the default provider/model when the user has no selection', async () => {
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: null,
        currentAiModel: null,
        subscriptionTier: null,
        imageGenerationModel: null,
      });

      const response = await GET(makeRequest('GET'));
      const body = await response.json();

      expect(body.currentProvider).toBe('anthropic');
      expect(body.currentModel).toBe('anthropic/claude-haiku-5.5');
    });

    // Model retirements land with every catalog refresh, and the stored selection is
    // never rewritten. Reporting a delisted id would put the selector in a state it
    // can't represent, while the request path silently ran the substituted default.
    it('resolves a stored model that has been delisted to the current default', async () => {
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'anthropic',
        currentAiModel: 'anthropic/claude-3.5-haiku', // removed from the catalog
        subscriptionTier: 'pro',
        imageGenerationModel: null,
      });

      const response = await GET(makeRequest('GET'));
      const body = await response.json();

      expect(body.currentProvider).toBe('anthropic');
      expect(body.currentModel).toBe('anthropic/claude-haiku-5.5');
    });

    it('leaves a runtime-discovered local model untouched', async () => {
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'ollama',
        currentAiModel: 'some-locally-pulled-model',
        subscriptionTier: 'free',
        imageGenerationModel: null,
      });

      const response = await GET(makeRequest('GET'));
      const body = await response.json();

      expect(body.currentProvider).toBe('ollama');
      expect(body.currentModel).toBe('some-locally-pulled-model');
    });

    it('returns auth error when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      const errorResponse = { error: new Response('Unauthorized', { status: 401 }) };
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(errorResponse as never);

      const response = await GET(makeRequest('GET'));
      expect(response.status).toBe(401);
    });
  });

  describe('POST', () => {
    it('returns 410 Gone with retirement message', async () => {
      const response = await POST();
      const body = await response.json();

      expect(response.status).toBe(410);
      expect(body.error).toContain('retired');
    });
  });

  describe('DELETE', () => {
    it('returns 410 Gone with retirement message', async () => {
      const response = await DELETE();
      const body = await response.json();

      expect(response.status).toBe(410);
      expect(body.error).toContain('retired');
    });
  });

  describe('PATCH', () => {
    it('updates the user selection for a configured cloud vendor', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

      const response = await PATCH(makeRequest('PATCH', {
        provider: 'openai',
        model: 'openai/gpt-5.4-nano',
      }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(aiSettingsRepository.updateProviderSettings).toHaveBeenCalledWith(mockUserId, {
        provider: 'openai',
        model: 'openai/gpt-5.4-nano',
      });
    });

    it('allows selecting another configured vendor (anthropic) on a paid tier', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

      const response = await PATCH(makeRequest('PATCH', {
        provider: 'anthropic',
        model: 'anthropic/claude-opus-4.8',
      }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(aiSettingsRepository.updateProviderSettings).toHaveBeenCalledWith(mockUserId, {
        provider: 'anthropic',
        model: 'anthropic/claude-opus-4.8',
      });
    });

    it('passes isAdmin=true to the subscription gate for admin callers', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSession(mockUserId, 'admin'));
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'openai',
        currentAiModel: 'openai/gpt-5.4-nano',
        subscriptionTier: 'free',
        imageGenerationModel: null,
      });

      const response = await PATCH(makeRequest('PATCH', {
        provider: 'anthropic',
        model: 'anthropic/claude-opus-4.8',
      }));

      expect(response.status).toBe(200);
      // Admins bypass the subscription gate — it must be told the caller is an admin.
      expect(requiresProSubscription).toHaveBeenCalledWith('anthropic', 'anthropic/claude-opus-4.8', 'free', true);
    });

    it('returns 503 for a cloud vendor when OPENROUTER_DEFAULT_API_KEY is not configured', async () => {
      const response = await PATCH(makeRequest('PATCH', {
        provider: 'anthropic',
        model: 'anthropic/claude-sonnet-4.6',
      }));
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.error).toContain('unavailable');
      expect(aiSettingsRepository.updateProviderSettings).not.toHaveBeenCalled();
    });

    it('allows local providers in onprem mode when configured', async () => {
      vi.mocked(isOnPrem).mockReturnValue(true);
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';

      const response = await PATCH(makeRequest('PATCH', { provider: 'local', model: 'llama3.2:latest' }));

      expect(response.status).toBe(200);
    });

    it('returns 400 for an unknown provider', async () => {
      const response = await PATCH(makeRequest('PATCH', {
        provider: 'totally-not-real',
        model: 'x',
      }));

      expect(response.status).toBe(400);
    });

    it('returns 400 when model is missing for a cloud vendor', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

      const response = await PATCH(makeRequest('PATCH', { provider: 'openai' }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toContain('valid chat model');
    });

    it.each(['anthropic/claude-3.5-haiku', 'constructor', 'openai/gpt-5.4-nano'])(
      'refuses a stale, inherited, or mismatched model id %s without writing the setting',
      async (model) => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        expect((await PATCH(makeRequest('PATCH', { provider: 'anthropic', model }))).status).toBe(400);
        expect(aiSettingsRepository.updateProviderSettings).not.toHaveBeenCalled();
      },
    );

    it('returns 403 when a free user selects a non-allowlist model', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'openai',
        currentAiModel: 'openai/gpt-5.4-nano',
        subscriptionTier: 'free',
        imageGenerationModel: null,
      });
      vi.mocked(requiresProSubscription).mockReturnValue(true);

      const response = await PATCH(makeRequest('PATCH', {
        provider: 'anthropic',
        model: 'anthropic/claude-opus-4.8',
      }));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.upgradeUrl).toBe('/settings/plan');
    });

    it('lets a free user select an allowlist model (default model)', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'openai',
        currentAiModel: 'openai/gpt-5.4-nano',
        subscriptionTier: 'free',
        imageGenerationModel: null,
      });
      vi.mocked(requiresProSubscription).mockReturnValue(false);

      const response = await PATCH(makeRequest('PATCH', {
        provider: 'openai',
        model: 'openai/gpt-5.4-nano',
      }));

      expect(response.status).toBe(200);
    });

    it('lets an admin select a direct plan (glm) on its own credentials', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSession(mockUserId, 'admin'));
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      vi.mocked(aiSettingsRepository.getUserSettings).mockResolvedValue({
        id: mockUserId,
        currentAiProvider: 'openai',
        currentAiModel: 'openai/gpt-5.4-nano',
        subscriptionTier: 'free',
        imageGenerationModel: null,
      });
      vi.mocked(requiresProSubscription).mockReturnValue(false);

      const response = await PATCH(makeRequest('PATCH', { provider: 'glm', model: 'glm-5.4' }));

      expect(response.status).toBe(200);
      expect(aiSettingsRepository.updateProviderSettings).toHaveBeenCalled();
    });

    it('refuses a direct plan for a non-admin even when its key is configured', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSession(mockUserId, 'user'));
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      const response = await PATCH(makeRequest('PATCH', { provider: 'glm', model: 'glm-5.4' }));
      expect(response.status).toBe(403);
      expect(aiSettingsRepository.updateProviderSettings).not.toHaveBeenCalled();
    });

    it('rejects a local model when discovery proves it is not installed', async () => {
      vi.mocked(isOnPrem).mockReturnValue(true);
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
      const response = await PATCH(makeRequest('PATCH', { provider: 'local', model: 'retired-model' }));
      expect(response.status).toBe(400);
      expect(aiSettingsRepository.updateProviderSettings).not.toHaveBeenCalled();
    });
  });
});
