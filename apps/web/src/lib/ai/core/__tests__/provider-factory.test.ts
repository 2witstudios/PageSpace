import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('next/server', () => {
  class MockNextResponse {
    status: number;
    _body: unknown;
    constructor(body: unknown, init?: { status?: number }) {
      this._body = body;
      this.status = init?.status || 200;
    }
    async json() { return this._body; }
    static json(body: unknown, init?: { status?: number }) {
      return new MockNextResponse(body, init);
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn(),
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((a, b) => ({ a, b })),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'id', currentAiProvider: 'currentAiProvider', currentAiModel: 'currentAiModel' },
}));
// Every cloud vendor is served through OpenRouter. The mock returns a chat()
// factory whose result carries the model id we asked for, so we can assert the
// model is forwarded verbatim.
const mockOpenRouterChat = vi.fn((model: string) => ({ modelId: model }));
vi.mock('@openrouter/ai-sdk-provider', () => ({
  createOpenRouter: vi.fn(() => ({ chat: mockOpenRouterChat })),
}));
vi.mock('@ai-sdk/openai-compatible', () => ({
  createOpenAICompatible: vi.fn(() => vi.fn((m: string) => ({ modelId: m }))),
}));
const mockAnthropicModel = vi.fn((model: string) => ({ modelId: model }));
vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: vi.fn(() => mockAnthropicModel),
}));
vi.mock('ollama-ai-provider-v2', () => ({
  createOllama: vi.fn(() => vi.fn((m: string) => ({ modelId: m }))),
}));

vi.mock('@pagespace/lib/security/url-validator', () => ({
  validateLocalProviderURL: vi.fn(),
}));

vi.mock('@pagespace/lib/deployment-mode', () => ({
  isOnPrem: vi.fn(() => false),
}));

vi.mock('@/lib/fetch-bridge', () => ({
  isFetchBridgeInitialized: vi.fn(() => false),
  getFetchBridge: vi.fn(() => ({ isUserConnected: vi.fn(() => false) })),
}));

// POL-8: the factory asks the drive's org policies when a drive is named; the default here is "no org".
const getDrivePolicies = vi.hoisted(() => vi.fn());
const getOrgPolicies = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/organizations/policy-reader', () => ({ getDrivePolicies, getOrgPolicies }));

// BYOK (ADR 0009): whose key runs is decided in model-key-source (tested there); here it is PageSpace's unless a test says.
const resolveModelKeySource = vi.hoisted(() => vi.fn(async (_scope: unknown) => ({ source: 'managed' as const })));
const markManagedConversation = vi.hoisted(() => vi.fn(async (_conversationId: unknown) => undefined));
vi.mock('../model-key-source', () => ({ resolveModelKeySource, markManagedConversation }));
vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: vi.fn(() => null) }));

import { DEFAULT_ORG_POLICIES } from '@pagespace/lib/organizations/policies-core';
import { DEFAULT_AI_MODEL, DEFAULT_AI_PROVIDER } from '@pagespace/lib/ai/model-defaults';
import {
  createAIProvider,
  isProviderError,
  updateUserProviderSettings,
} from '../provider-factory';
import { db } from '@pagespace/db/db';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createOllama } from 'ollama-ai-provider-v2';
import { createAnthropic } from '@ai-sdk/anthropic';
import { generateText, streamText, type ModelMessage } from 'ai';
import { IMAGES_WITHHELD_NOTE, MEDIA_REFUSED_NOTE, MEDIA_USER_MESSAGE_LABEL, mediaSourceLabel } from '../tool-result-media-relocation';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { validateLocalProviderURL } from '@pagespace/lib/security/url-validator';
import { isOnPrem } from '@pagespace/lib/deployment-mode';

const ENV_KEYS = [
  'OPENROUTER_DEFAULT_API_KEY',
  'OPENROUTER_BASE_URL',
  'OLLAMA_BASE_URL',
  'LMSTUDIO_BASE_URL',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT',
  'ANTHROPIC_DEFAULT_API_KEY',
  'ANTHROPIC_BASE_URL',
  'GLM_CODER_DEFAULT_API_KEY',
] as const;

type MockFn = ReturnType<typeof vi.fn>;
interface MockDb {
  select: MockFn;
  from: MockFn;
  where: MockFn;
  update: MockFn;
  set: MockFn;
}
const mockDb = vi.mocked(db) as unknown as MockDb;

describe('provider-factory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOpenRouterChat.mockImplementation((model: string) => ({ modelId: model }));
    vi.mocked(isOnPrem).mockReturnValue(false);
    getDrivePolicies.mockResolvedValue(null);
    getOrgPolicies.mockResolvedValue(DEFAULT_ORG_POLICIES);
    mockDb.where.mockResolvedValue([
      { id: 'user-123', currentAiProvider: null, currentAiModel: null },
    ]);
    vi.mocked(validateLocalProviderURL).mockResolvedValue({
      valid: true,
      url: new URL('http://localhost:11434'),
      resolvedIPs: ['127.0.0.1'],
    });
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  describe('createAIProvider', () => {
    describe('the org model and provider allowlists', () => {
      const orgPolicies = (over: Partial<typeof DEFAULT_ORG_POLICIES>) => ({ orgId: 'org-1', policies: { ...DEFAULT_ORG_POLICIES, ...over } });

      it('Given retained org provenance with a forbidden model, should refuse before constructing any provider', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'fake-test-key';
        getOrgPolicies.mockResolvedValue({ ...DEFAULT_ORG_POLICIES, providerAllowlist: [] });
        const result = await createAIProvider('user-123', {}, { driveId: null, contentOrgIds: ['retained-org'] });
        expect(result).toMatchObject({ status: 403, code: 'org_policy', policy: 'providerAllowlist' });
        expect(createOpenRouter).not.toHaveBeenCalled();
      });

      it('Given retained org provenance with an allowed model, should construct the admitted provider', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'fake-test-key';
        const result = await createAIProvider('user-123', {}, { driveId: null, contentOrgIds: ['retained-org'] });
        expect(isProviderError(result)).toBe(false);
        expect(getOrgPolicies).toHaveBeenCalledWith('retained-org');
        expect(createOpenRouter).toHaveBeenCalledTimes(1);
      });

      it('POL-8 (partial) a model the org does not allow is REFUSED 403 with the policy named, and no provider client is built', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        getDrivePolicies.mockResolvedValue(orgPolicies({ modelAllowlist: ['some/other-model'] }));

        const result = await createAIProvider('user-123', {}, { driveId: 'drive-1' });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) expect(result).toMatchObject({ status: 403, code: 'org_policy', policy: 'modelAllowlist' });
        expect(createOpenRouter).not.toHaveBeenCalled();
        expect(getDrivePolicies).toHaveBeenCalledWith('drive-1');
      });

      it('POL-8 (partial) an agent run in a session of another drive is judged by BOTH drives\' orgs: the agent\'s org refusing is enough, whatever the session drive allows (D-OW-64)', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        getDrivePolicies.mockImplementation(async (driveId: string) => (driveId === 'agent-drive' ? orgPolicies({ modelAllowlist: ['some/other-model'] }) : null));

        const result = await createAIProvider('user-123', {}, { driveId: 'session-drive', contentDriveIds: ['agent-drive'] });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) expect(result).toMatchObject({ status: 403, code: 'org_policy', policy: 'modelAllowlist' });
        expect(getDrivePolicies).toHaveBeenCalledWith('session-drive');
        expect(getDrivePolicies).toHaveBeenCalledWith('agent-drive');
        expect(createOpenRouter).not.toHaveBeenCalled();
      });

      it('POL-8 (partial) a provider the org does not allow is refused, independently of the model list', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        getDrivePolicies.mockResolvedValue(orgPolicies({ providerAllowlist: ['google'] }));
        const result = await createAIProvider('user-123', {}, { driveId: 'drive-1' });
        expect(isProviderError(result) && result.policy).toBe('providerAllowlist');
      });

      it('POL-8 (partial) an allowed model runs, and an empty allowlist allows none', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        getDrivePolicies.mockResolvedValue(orgPolicies({ modelAllowlist: [DEFAULT_AI_MODEL] }));
        expect(isProviderError(await createAIProvider('user-123', {}, { driveId: 'drive-1' }))).toBe(false);
        getDrivePolicies.mockResolvedValue(orgPolicies({ modelAllowlist: [] }));
        expect(isProviderError(await createAIProvider('user-123', {}, { driveId: 'drive-1' }))).toBe(true);
      });

      it('POL-8 (partial) a disallowed SELECTION is refused, never silently replaced by an allowed default (the resolver would have swapped it)', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        // The default is allowed; the asked-for model is not in the catalog, so the resolver substitutes the default.
        getDrivePolicies.mockResolvedValue(orgPolicies({ modelAllowlist: [DEFAULT_AI_MODEL] }));

        const result = await createAIProvider('user-123', { selectedProvider: DEFAULT_AI_PROVIDER, selectedModel: 'not/allowed-model' }, { driveId: 'drive-1' });

        expect(isProviderError(result) && result.code).toBe('org_policy');
        expect(createOpenRouter).not.toHaveBeenCalled();
      });

      it('POL-8 (partial) no drive, or a drive with no org, is never restricted and reads no policy when no drive is named', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        expect(isProviderError(await createAIProvider('user-123', {}, { driveId: null }))).toBe(false);
        expect(getDrivePolicies).not.toHaveBeenCalled();
        expect(isProviderError(await createAIProvider('user-123', {}, { driveId: 'personal-drive' }))).toBe(false);
      });

      it('POL-8 (partial) the allowlist is read on every call: a change applies to the next call without a restart', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        getDrivePolicies.mockResolvedValue(orgPolicies({ modelAllowlist: ['x/y'] }));
        expect(isProviderError(await createAIProvider('user-123', {}, { driveId: 'drive-1' }))).toBe(true);
        getDrivePolicies.mockResolvedValue(orgPolicies({ modelAllowlist: null }));
        expect(isProviderError(await createAIProvider('user-123', {}, { driveId: 'drive-1' }))).toBe(false);
      });
    });

    describe('default routing', () => {
      it('routes the unset default through OpenRouter with the default model', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

        const result = await createAIProvider('user-123', {}, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        if (!isProviderError(result)) {
          // DEFAULT_PROVIDER / DEFAULT_MODEL
          expect(result.provider).toBe('anthropic');
          expect(result.modelName).toBe('anthropic/claude-haiku-5.5');
          expect(createOpenRouter).toHaveBeenCalled();
        }
      });

      it('returns 503 when OPENROUTER_DEFAULT_API_KEY is unset', async () => {
        const result = await createAIProvider('user-123', {}, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) {
          expect(result.status).toBe(503);
          expect(result.error).toContain('OpenRouter');
        }
      });
    });

    describe('cloud providers (all OpenRouter-backed)', () => {
      it.each([
        ['openai', 'openai/gpt-5.4'],
        ['anthropic', 'anthropic/claude-opus-4.8'],
        ['google', 'google/gemini-2.5-flash'],
        ['xai', 'x-ai/grok-4.3'],
        ['minimax', 'minimax/minimax-m2.5'],
        ['deepseek', 'deepseek/deepseek-v4-pro'],
      ])('%s routes %s through OpenRouter and forwards the model verbatim', async (provider, model) => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

        const result = await createAIProvider('user-123', {
          selectedProvider: provider,
          selectedModel: model,
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        if (!isProviderError(result)) {
          expect(result.provider).toBe(provider);
          expect(result.modelName).toBe(model);
          expect(createOpenRouter).toHaveBeenCalled();
          // model id forwarded as-is to openrouter.chat with usage accounting +
          // tool-capable provider routing on
          expect(mockOpenRouterChat).toHaveBeenCalledWith(model, {
            usage: { include: true },
            extraBody: {
              provider: {
                require_parameters: true,
                allow_fallbacks: true,
              },
            },
          });
        }
      });

      it.each([
        ['openai', 'openai/gpt-5.4'],
        ['anthropic', 'anthropic/claude-opus-4.8'],
        ['google', 'google/gemini-2.5-flash'],
        ['xai', 'x-ai/grok-4.3'],
      ])('%s returns 503 (OpenRouter) when OPENROUTER_DEFAULT_API_KEY is unset', async (provider, model) => {
        const result = await createAIProvider('user-123', {
          selectedProvider: provider,
          selectedModel: model,
        }, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) {
          expect(result.status).toBe(503);
          expect(result.error).toContain('OpenRouter');
        }
      });

      it('creates the OpenRouter client with the env key and the response-cache header', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

        await createAIProvider('user-123', {
          selectedProvider: 'anthropic',
          selectedModel: 'anthropic/claude-opus-4.7',
        }, { driveId: null });

        expect(createOpenRouter).toHaveBeenCalledWith({
          apiKey: 'or-key',
          headers: { 'X-OpenRouter-Cache': 'true' },
        });
      });

      it('substitutes the default for an unknown provider (graceful, never forwards arbitrary)', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        mockOpenRouterChat.mockClear();

        const result = await createAIProvider('user-123', {
          selectedProvider: 'totally-unknown',
          selectedModel: 'totally-unknown/model',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        if (!isProviderError(result)) {
          expect(result.provider).toBe('anthropic');
          expect(result.modelName).toBe('anthropic/claude-haiku-5.5');
        }
        // the arbitrary model is never sent — only the default is
        expect(mockOpenRouterChat).toHaveBeenCalledWith('anthropic/claude-haiku-5.5', expect.anything());
        expect(mockOpenRouterChat).not.toHaveBeenCalledWith('totally-unknown/model', expect.anything());
      });

      it('substitutes the default for an off-catalog model on a known vendor', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        mockOpenRouterChat.mockClear();

        const result = await createAIProvider('user-123', {
          selectedProvider: 'openai',
          selectedModel: 'openai/not-a-real-model',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        if (!isProviderError(result)) {
          expect(result.modelName).toBe('anthropic/claude-haiku-5.5');
        }
        expect(mockOpenRouterChat).not.toHaveBeenCalledWith('openai/not-a-real-model', expect.anything());
      });

      it('enables usage accounting and tool-capable provider routing on the chat model', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        mockOpenRouterChat.mockClear();

        await createAIProvider('user-123', {
          selectedProvider: 'anthropic',
          selectedModel: 'anthropic/claude-opus-4.7',
        }, { driveId: null });

        expect(mockOpenRouterChat).toHaveBeenCalledWith('anthropic/claude-opus-4.7', {
          usage: { include: true },
          extraBody: {
            provider: {
              require_parameters: true,
              allow_fallbacks: true,
            },
          },
        });
      });

      it('passes OPENROUTER_BASE_URL through when set (e.g. e2e stub)', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        process.env.OPENROUTER_BASE_URL = 'http://localhost:9999/v1';

        await createAIProvider('user-123', {
          selectedProvider: 'openai',
          selectedModel: 'openai/gpt-5.4',
        }, { driveId: null });

        expect(createOpenRouter).toHaveBeenCalledWith({
          apiKey: 'or-key',
          baseURL: 'http://localhost:9999/v1',
          headers: { 'X-OpenRouter-Cache': 'true' },
        });
      });
    });

    describe('local providers', () => {
      it('ollama resolves from OLLAMA_BASE_URL', async () => {
        process.env.OLLAMA_BASE_URL = 'http://localhost:11434';

        const result = await createAIProvider('user-123', {
          selectedProvider: 'ollama',
          selectedModel: 'llama3.2',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        expect(createOllama).toHaveBeenCalledWith(expect.objectContaining({
          baseURL: 'http://localhost:11434/api',
        }));
      });

      it('ollama returns 503 when OLLAMA_BASE_URL is unset', async () => {
        const result = await createAIProvider('user-123', {
          selectedProvider: 'ollama',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) expect(result.status).toBe(503);
      });

      it('lmstudio resolves from LMSTUDIO_BASE_URL', async () => {
        process.env.LMSTUDIO_BASE_URL = 'http://localhost:1234/v1';

        const result = await createAIProvider('user-123', {
          selectedProvider: 'lmstudio',
          selectedModel: 'local-model',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        expect(createOpenAICompatible).toHaveBeenCalledWith(expect.objectContaining({
          name: 'lmstudio',
          baseURL: 'http://localhost:1234/v1',
        }));
      });

      it('azure_openai requires both API key and endpoint', async () => {
        process.env.AZURE_OPENAI_API_KEY = 'azure-key';
        process.env.AZURE_OPENAI_ENDPOINT = 'https://example.openai.azure.com';

        const result = await createAIProvider('user-123', {
          selectedProvider: 'azure_openai',
          selectedModel: 'gpt-4',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        expect(createOpenAICompatible).toHaveBeenCalledWith(expect.objectContaining({
          name: 'azure_openai',
          apiKey: 'azure-key',
          baseURL: 'https://example.openai.azure.com',
        }));
      });

      it('sends a fresh on-prem account’s first request to the deployment-scoped Azure chat API', async () => {
        vi.mocked(isOnPrem).mockReturnValue(true);
        process.env.AZURE_OPENAI_API_KEY = 'azure-test-key';
        process.env.AZURE_OPENAI_ENDPOINT = 'https://azure.example.test/openai/deployments/private-chat/';
        mockDb.where.mockResolvedValue([{ id: 'user-123', currentAiProvider: 'zai', currentAiModel: 'z-ai/glm-5.3-flash' }]);
        const compatible = await vi.importActual<typeof import('@ai-sdk/openai-compatible')>('@ai-sdk/openai-compatible');
        const transport = vi.fn<typeof fetch>(async () => Response.json({
          id: 'chat-1',
          created: 1,
          model: 'private-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
        }));
        vi.mocked(createOpenAICompatible).mockImplementationOnce((options) =>
          compatible.createOpenAICompatible({ ...options, fetch: transport }));

        const result = await createAIProvider('user-123', {}, { driveId: null });
        if (isProviderError(result)) throw new Error(result.error);
        const { generateText } = await import('ai');
        expect((await generateText({ model: result.model, prompt: 'Hi' })).text).toBe('Hello');
        expect(result).toMatchObject({ provider: 'azure_openai', modelName: 'private-chat' });
        const [url, request] = transport.mock.calls[0];
        expect(url).toBe('https://azure.example.test/openai/deployments/private-chat/chat/completions?api-version=2024-10-21');
        expect(new Headers(request?.headers).get('api-key')).toBe('azure-test-key');
        expect(createOpenRouter).not.toHaveBeenCalled();
      });

      it('checks org eligibility for the on-prem fallback and still refuses an explicit hosted model', async () => {
        vi.mocked(isOnPrem).mockReturnValue(true);
        process.env.AZURE_OPENAI_API_KEY = 'azure-test-key';
        process.env.AZURE_OPENAI_ENDPOINT = 'https://azure.example.test/openai/deployments/private-chat';
        getDrivePolicies.mockResolvedValueOnce({
          orgId: 'org-1', policies: { ...DEFAULT_ORG_POLICIES, modelAllowlist: ['some-other-model'] },
        });

        expect(await createAIProvider('user-123', {}, { driveId: 'drive-1' })).toMatchObject({
          status: 403, code: 'org_policy', policy: 'modelAllowlist',
        });
        expect(await createAIProvider('user-123', {
          selectedProvider: DEFAULT_AI_PROVIDER, selectedModel: DEFAULT_AI_MODEL,
        }, { driveId: null })).toMatchObject({ status: 403 });
        expect(createOpenAICompatible).not.toHaveBeenCalled();
      });

      it('does not implicitly choose Azure when another local runtime is configured', async () => {
        vi.mocked(isOnPrem).mockReturnValue(true);
        process.env.AZURE_OPENAI_API_KEY = 'azure-test-key';
        process.env.AZURE_OPENAI_ENDPOINT = 'https://azure.example.test/openai/deployments/private-chat';
        process.env.OLLAMA_BASE_URL = 'https://ollama.example.test';

        expect(await createAIProvider('user-123', {}, { driveId: null })).toMatchObject({ status: 403 });
        expect(createOpenAICompatible).not.toHaveBeenCalled();

        mockDb.where.mockResolvedValue([{ id: 'user-123', currentAiProvider: 'ollama', currentAiModel: 'installed' }]);
        expect(await createAIProvider('user-123', {}, { driveId: null })).toMatchObject({
          provider: 'ollama', modelName: 'installed',
        });
      });

      it('azure_openai returns 503 when endpoint is missing', async () => {
        process.env.AZURE_OPENAI_API_KEY = 'azure-key';

        const result = await createAIProvider('user-123', {
          selectedProvider: 'azure_openai',
          selectedModel: 'gpt-4',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) expect(result.status).toBe(503);
      });

      it('rejects ollama base URL that fails SSRF validation', async () => {
        process.env.OLLAMA_BASE_URL = 'http://169.254.169.254';
        vi.mocked(validateLocalProviderURL).mockResolvedValue({
          valid: false,
          error: 'metadata service IP blocked',
        });

        const result = await createAIProvider('user-123', {
          selectedProvider: 'ollama',
          selectedModel: 'llama3.2',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) expect(result.error).toContain('blocked');
      });
    });

    describe('glm (admin-only Z.ai route)', () => {
      const PNG = Buffer.alloc(50_000, 0xab).toString('base64');
      const PDF = Buffer.alloc(20_000, 0x25).toString('base64');
      type Sent = { body: Record<string, unknown> };
      const okResponse = () => new Response(JSON.stringify({
        id: 'c1', object: 'chat.completion', created: 0, model: 'glm-5.4',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      const refusal = () => new Response(JSON.stringify({ error: { message: 'invalid messages' } }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
      const okStream = () => new Response([
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ].map((chunk) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'glm-5.4', ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n', {
        status: 200, headers: { 'Content-Type': 'text/event-stream' },
      });

      /** Builds the glm model through the factory, over the real SDK, recording every request and answering it as `reply` says. */
      async function glmModel(reply: (sent: Sent[]) => Response) {
        process.env.GLM_CODER_DEFAULT_API_KEY = 'zai-test';
        const { createOpenAICompatible: realCreate } = await vi.importActual<typeof import('@ai-sdk/openai-compatible')>('@ai-sdk/openai-compatible');
        const sent: Sent[] = [];
        const real = realCreate({
          name: 'glm',
          apiKey: 'zai-test',
          baseURL: 'https://api.z.ai/api/coding/paas/v4',
          fetch: (async (_url: unknown, init?: RequestInit) => {
            sent.push({ body: JSON.parse(String(init?.body)) });
            return reply(sent);
          }) as typeof fetch,
        });
        vi.mocked(createOpenAICompatible).mockReturnValueOnce(real as never);
        const result = await createAIProvider('user-123', { selectedProvider: 'glm', selectedModel: 'glm-5.4' }, { driveId: null });
        if (isProviderError(result)) throw new Error(result.error);
        expect(result).toMatchObject({ provider: 'glm', modelName: 'glm-5.4' });
        return { model: result.model, sent };
      }

      /** Two parallel read_page calls, answered with a page image and a whole PDF — the shapes read_page delivers. */
      const toolResultMessages = (): ModelMessage[] => [
        { role: 'user', content: 'look' },
        { role: 'assistant', content: [
          { type: 'tool-call', toolCallId: 't1', toolName: 'read_page', input: { title: 'Diagram.png' } },
          { type: 'tool-call', toolCallId: 't2', toolName: 'read_page', input: { title: 'Paper.pdf' } },
        ] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', toolName: 'read_page', output: { type: 'content', value: [
          { type: 'text', text: 'Diagram.png' },
          { type: 'image-data', data: PNG, mediaType: 'image/png' },
        ] } }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't2', toolName: 'read_page', output: { type: 'content', value: [
          { type: 'text', text: 'Paper.pdf' },
          { type: 'file-data', data: PDF, mediaType: 'application/pdf', filename: 'Paper.pdf' },
        ] } }] },
      ];
      type Wire = { role: string; content: unknown };
      const wire = (sent: Sent) => sent.body.messages as Wire[];
      const toolMessages = (messages: Wire[]) => messages.filter((message) => message.role === 'tool');

      it('sends a tool result\'s PDF as media in the user message after the tool messages, never as base64 text', async () => {
        const { model, sent } = await glmModel(() => okResponse());
        await generateText({ model, messages: toolResultMessages(), maxRetries: 0 });

        expect(sent).toHaveLength(1);
        const messages = wire(sent[0]);
        expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
        // The tool messages carry text only: the shape Z.ai documents for them.
        for (const tool of toolMessages(messages)) {
          expect(typeof tool.content).toBe('string');
          expect(tool.content).not.toContain(PNG.slice(0, 64));
          expect(tool.content).not.toContain(PDF.slice(0, 64));
        }
        const media = messages[4].content as Array<Record<string, unknown>>;
        expect(media).toEqual([
          { type: 'text', text: MEDIA_USER_MESSAGE_LABEL },
          { type: 'text', text: mediaSourceLabel('read_page', 't2') },
          { type: 'file', file: { filename: 'Paper.pdf', file_data: `data:application/pdf;base64,${PDF}` } },
        ]);
        // Z.ai takes no request with both `file` and `image_url`: the earlier image is held back and the model told.
        expect(JSON.stringify(messages)).not.toContain('image_url');
        expect(toolMessages(messages)[0].content).toContain(IMAGES_WITHHELD_NOTE);
      });

      it('sends an image tool result as image_url', async () => {
        const { model, sent } = await glmModel(() => okResponse());
        const messages: ModelMessage[] = [
          { role: 'user', content: 'look' },
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'read_page', input: { title: 'Diagram.png' } }] },
          toolResultMessages()[2],
        ];
        await generateText({ model, messages, maxRetries: 0 });

        expect((wire(sent[0])[3].content as unknown[]).slice(2)).toEqual([
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
        ]);
      });

      it('does the same for a streamed turn', async () => {
        const { model, sent } = await glmModel(() => okStream());
        const stream = await streamText({ model, messages: toolResultMessages(), maxRetries: 0 });
        await stream.text;

        const messages = wire(sent[0]);
        expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
        expect(JSON.stringify(toolMessages(messages))).not.toContain(PNG.slice(0, 64));
        expect((messages[4].content as Array<Record<string, unknown>>)[2]).toMatchObject({ type: 'file' });
      });

      it('retries once without the media when the endpoint refuses the request, and logs it', async () => {
        const warn = vi.spyOn(loggers.ai, 'warn').mockImplementation(() => undefined);
        const { model, sent } = await glmModel((s) => (s.length === 1 ? refusal() : okResponse()));

        const text = await generateText({ model, messages: toolResultMessages(), maxRetries: 0 });

        expect(text.text).toBe('ok');
        expect(sent).toHaveLength(2);
        const retry = wire(sent[1]);
        // The media is gone and nothing replaced it; the tool messages still answer both calls.
        expect(retry.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
        expect(JSON.stringify(retry)).not.toContain(PNG.slice(0, 64));
        expect(JSON.stringify(retry)).not.toContain(PDF.slice(0, 64));
        expect(JSON.stringify(retry)).toContain(MEDIA_REFUSED_NOTE);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][1]).toEqual(expect.objectContaining({ model: 'glm-5.4', statusCode: 400 }));
        warn.mockRestore();
      });

      it('retries a streamed turn once without the media when the endpoint refuses it', async () => {
        const warn = vi.spyOn(loggers.ai, 'warn').mockImplementation(() => undefined);
        const { model, sent } = await glmModel((s) => (s.length === 1 ? refusal() : okStream()));

        const stream = streamText({ model, messages: toolResultMessages(), maxRetries: 0 });

        expect(await stream.text).toBe('ok');
        expect(sent).toHaveLength(2);
        expect(sent.map(({ body }) => body.stream)).toEqual([true, true]);
        // The refused request carried the media; the retry does not.
        expect(JSON.stringify(wire(sent[0]))).toContain(PDF.slice(0, 64));
        const retry = wire(sent[1]);
        expect(retry.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
        expect(JSON.stringify(retry)).not.toContain(PNG.slice(0, 64));
        expect(JSON.stringify(retry)).not.toContain(PDF.slice(0, 64));
        for (const tool of toolMessages(retry)) expect(tool.content).toContain(MEDIA_REFUSED_NOTE);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][1]).toEqual(expect.objectContaining({ model: 'glm-5.4', statusCode: 400 }));
        warn.mockRestore();
      });

      it('does not retry a refusal of a request that carried no media', async () => {
        const warn = vi.spyOn(loggers.ai, 'warn').mockImplementation(() => undefined);
        const { model, sent } = await glmModel(() => refusal());

        await expect(generateText({ model, prompt: 'hello', maxRetries: 0 })).rejects.toMatchObject({ statusCode: 400 });
        expect(sent).toHaveLength(1);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
      });
    });

    describe('anthropic_direct (admin-only native Anthropic API)', () => {
      it('returns 503 "Anthropic API" not configured when ANTHROPIC_DEFAULT_API_KEY is unset', async () => {
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        const result = await createAIProvider('user-123', {
          selectedProvider: 'anthropic_direct',
          selectedModel: 'claude-opus-5-5',
        }, { driveId: null });

        expect(isProviderError(result) ? [result.status, result.error] : 'built')
          .toEqual([503, expect.stringContaining('Anthropic API')]);
        expect(createAnthropic).not.toHaveBeenCalled();
        expect(createOpenRouter).not.toHaveBeenCalled();
      });

      it('builds the native Anthropic client with the env key and forwards the bare model id', async () => {
        process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-test';
        const result = await createAIProvider('user-123', {
          selectedProvider: 'anthropic_direct',
          selectedModel: 'claude-opus-5-5',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        expect(result).toMatchObject({ provider: 'anthropic_direct', modelName: 'claude-opus-5-5' });
        expect(createAnthropic).toHaveBeenCalledWith({ apiKey: 'sk-ant-test' });
        expect(mockAnthropicModel).toHaveBeenCalledWith('claude-opus-5-5');
        expect(createOpenRouter).not.toHaveBeenCalled();
      });

      it('asks the API to drop invalidated thinking, only on models that check it', async () => {
        process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-test';
        const { createAnthropic: realCreateAnthropic } = await vi.importActual<typeof import('@ai-sdk/anthropic')>('@ai-sdk/anthropic');
        const sent: { headers: Headers; body: Record<string, unknown> }[] = [];
        const real = realCreateAnthropic({
          apiKey: 'sk-ant-test',
          fetch: (async (_url: unknown, init?: RequestInit) => {
            sent.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
            return new Response('{}', { status: 400 });
          }) as typeof fetch,
        });

        for (const selectedModel of ['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8']) {
          mockAnthropicModel.mockImplementationOnce((id: string) => real(id) as never);
          const result = await createAIProvider('user-123', { selectedProvider: 'anthropic_direct', selectedModel }, { driveId: null });
          if (isProviderError(result)) throw new Error(result.error);
          await generateText({ model: result.model, prompt: 'hi', maxRetries: 0 }).catch(() => undefined);
        }

        expect(sent.map(({ headers, body }) => [body.model, body.thinking, headers.get('anthropic-beta')?.includes('thinking-binding-controls-2026-08-01') ?? false])).toEqual([
          ['claude-opus-5-5', { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }, true],
          ['claude-opus-5', undefined, false],
          ['claude-opus-4-8', undefined, false],
        ]);
      });

      describe('when the API reports input it changed', () => {
        const dropped = [
          { type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'prefix_binding_mismatch' },
          { type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'prefix_binding_mismatch' },
          { type: 'thinking_dropped', path: 'messages.5.content.0', reason: 'model_binding_mismatch' },
        ];

        /** Answers 'secret reply' once, streamed or whole, and returns the text the caller got. */
        async function reply(input_transformations: object[] | undefined, streamed: boolean): Promise<string> {
          process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-test';
          const { createAnthropic: realCreateAnthropic } = await vi.importActual<typeof import('@ai-sdk/anthropic')>('@ai-sdk/anthropic');
          const message = { id: 'msg', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, input_transformations };
          const events = [
            { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'secret reply' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
          ];
          const real = realCreateAnthropic({
            apiKey: 'sk-ant-test',
            fetch: (async () =>
              streamed
                ? new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
                : Response.json({ ...message, content: [{ type: 'text', text: 'secret reply' }], stop_reason: 'end_turn' })) as typeof fetch,
          });
          mockAnthropicModel.mockImplementationOnce((id: string) => real(id) as never);
          const result = await createAIProvider('user-123', { selectedProvider: 'anthropic_direct', selectedModel: 'claude-opus-5-5' }, { driveId: null });
          if (isProviderError(result)) throw new Error(result.error);
          const call = { model: result.model, prompt: 'secret prompt', maxRetries: 0 };
          return streamed ? await streamText(call).text : (await generateText(call)).text;
        }

        it.each([['streamed', true], ['whole', false]])('logs only the model and the counts (%s reply)', async (_name, streamed) => {
          const warn = vi.spyOn(loggers.ai, 'warn').mockImplementation(() => undefined);
          expect(await reply(dropped, streamed)).toBe('secret reply');
          expect(warn.mock.calls).toEqual([
            [expect.any(String), { model: 'claude-opus-5-5', count: 3, reasons: { prefix_binding_mismatch: 2, model_binding_mismatch: 1 } }],
          ]);
          warn.mockRestore();
        });

        it.each([['streamed', true], ['whole', false]])('logs nothing when it changed nothing (%s reply)', async (_name, streamed) => {
          const warn = vi.spyOn(loggers.ai, 'warn').mockImplementation(() => undefined);
          await reply([], streamed);
          await reply(undefined, streamed);
          expect(warn).not.toHaveBeenCalled();
          warn.mockRestore();
        });
      });

      it('passes ANTHROPIC_BASE_URL through as baseURL when set', async () => {
        process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-test';
        process.env.ANTHROPIC_BASE_URL = 'http://anthropic-stub.invalid/v1';
        await createAIProvider('user-123', {
          selectedProvider: 'anthropic_direct',
          selectedModel: 'claude-haiku-5-5',
        }, { driveId: null });

        expect(createAnthropic).toHaveBeenCalledWith({
          apiKey: 'sk-ant-test',
          baseURL: 'http://anthropic-stub.invalid/v1',
        });
      });

      it('leaves the OpenRouter-backed anthropic provider on OpenRouter even when the Anthropic key is set', async () => {
        process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-test';
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
        const result = await createAIProvider('user-123', {
          selectedProvider: 'anthropic',
          selectedModel: 'anthropic/claude-sonnet-4.6',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        expect(createAnthropic).not.toHaveBeenCalled();
        expect(mockOpenRouterChat).toHaveBeenCalledWith('anthropic/claude-sonnet-4.6', expect.anything());
      });

      it('refuses a person\'s-key (BYOK) decision rather than run the deployment Anthropic key as theirs', async () => {
        process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-test';
        const result = await createAIProvider('user-123', {
          selectedProvider: 'anthropic_direct',
          selectedModel: 'claude-opus-5-5',
        }, { driveId: null, keySource: { source: 'user_key' } });

        expect(isProviderError(result) ? result.status : 'built').toBe(409);
        expect(createAnthropic).not.toHaveBeenCalled();
      });
    });

    describe('onprem defense in depth', () => {
      it('rejects cloud providers in onprem mode even when env keys are present', async () => {
        vi.mocked(isOnPrem).mockReturnValue(true);
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

        const result = await createAIProvider('user-123', {
          selectedProvider: 'anthropic',
          selectedModel: 'anthropic/claude-sonnet-4.6',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) {
          expect(result.status).toBe(403);
          expect(result.error).toContain('on-premise');
        }
      });

      it('allows ollama in onprem mode', async () => {
        vi.mocked(isOnPrem).mockReturnValue(true);
        process.env.OLLAMA_BASE_URL = 'http://localhost:11434';

        const result = await createAIProvider('user-123', {
          selectedProvider: 'ollama',
          selectedModel: 'llama3.2',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(false);
      });

      it('blocks the default (cloud) provider in onprem mode', async () => {
        vi.mocked(isOnPrem).mockReturnValue(true);
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

        // No selectedProvider → falls back to DEFAULT_PROVIDER (openai), a cloud vendor.
        const result = await createAIProvider('user-123', {}, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) {
          expect(result.status).toBe(403);
          expect(result.error).toContain('on-premise');
        }
      });
    });

    describe('user defaults and unsupported providers', () => {
      it('falls back to user.currentAiProvider when not specified', async () => {
        mockDb.where.mockResolvedValue([
          { id: 'user-123', currentAiProvider: 'google', currentAiModel: 'google/gemini-2.5-pro' },
        ]);
        process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';

        const result = await createAIProvider('user-123', {}, { driveId: null });

        expect(isProviderError(result)).toBe(false);
        if (!isProviderError(result)) {
          expect(result.provider).toBe('google');
          expect(result.modelName).toBe('google/gemini-2.5-pro');
        }
      });

      it('rejects an unknown provider in onprem mode (not on the allowlist)', async () => {
        vi.mocked(isOnPrem).mockReturnValue(true);

        const result = await createAIProvider('user-123', {
          selectedProvider: 'totally-not-a-provider',
        }, { driveId: null });

        expect(isProviderError(result)).toBe(true);
        if (isProviderError(result)) {
          expect(result.status).toBe(403);
        }
      });
    });
  });

  describe('updateUserProviderSettings', () => {
    it('does nothing when provider and model are not specified', async () => {
      await updateUserProviderSettings('user-123');
      expect(mockDb.update).not.toHaveBeenCalled();
    });

    it('updates user when provider differs from stored value', async () => {
      mockDb.where.mockResolvedValue([
        { id: 'user-123', currentAiProvider: 'google', currentAiModel: 'google/gemini-2.5-pro' },
      ]);

      await updateUserProviderSettings('user-123', 'anthropic', 'anthropic/claude-sonnet-4.6');

      expect(mockDb.update).toHaveBeenCalled();
    });

    describe('when a pre-loaded user row is provided', () => {
      it('skips the DB select for the user', async () => {
        const preloaded = { currentAiProvider: 'openai', currentAiModel: 'openai/gpt-5.4-nano' };

        await updateUserProviderSettings('user-123', 'anthropic', 'anthropic/claude-sonnet-4.6', {
          user: preloaded,
        });

        // select() should NOT have been called for user look-up
        expect(mockDb.select).not.toHaveBeenCalled();
        // But update() IS called because provider changed
        expect(mockDb.update).toHaveBeenCalled();
      });

      it('does not update when pre-loaded provider/model already match', async () => {
        const preloaded = { currentAiProvider: 'anthropic', currentAiModel: 'anthropic/claude-sonnet-4.6' };

        await updateUserProviderSettings('user-123', 'anthropic', 'anthropic/claude-sonnet-4.6', {
          user: preloaded,
        });

        expect(mockDb.select).not.toHaveBeenCalled();
        expect(mockDb.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('createAIProvider — whose key runs (ADR 0009)', () => {
    it('given a gate that decided on the person\'s key but a pair that resolves off OpenRouter, should refuse rather than run PageSpace\'s key as theirs', async () => {
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
      const result = await createAIProvider('user-123', { selectedProvider: 'ollama', selectedModel: 'llama3.2' }, {
        driveId: null,
        keySource: { source: 'user_key' },
      });
      expect(isProviderError(result) ? result.status : 'built').toBe(409);
    });

    it('given a call on PageSpace\'s key in a conversation, should mark the conversation before the model is built (I10)', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      await createAIProvider('user-123', { selectedProvider: 'anthropic', selectedModel: 'anthropic/claude-sonnet-4.6' }, {
        user: { currentAiProvider: 'anthropic', currentAiModel: 'anthropic/claude-sonnet-4.6' },
        driveId: null,
        keySource: { source: 'managed' },
        modelCall: { conversationId: 'conv-1' },
      });
      // Marked first: the OpenRouter client (and so any model call) comes after the mark.
      const markedAt = markManagedConversation.mock.invocationCallOrder.at(-1) ?? Infinity;
      const builtAt = vi.mocked(createOpenRouter).mock.invocationCallOrder.at(-1) ?? -Infinity;
      expect([markManagedConversation.mock.calls.at(-1)?.[0], markedAt < builtAt]).toEqual(['conv-1', true]);
    });

    it('given content that only the key decision counts, should decide on it with the conversation, without POL-8 judging it', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      await createAIProvider('user-123', { selectedProvider: 'anthropic', selectedModel: 'anthropic/claude-sonnet-4.6' }, {
        user: { currentAiProvider: 'anthropic', currentAiModel: 'anthropic/claude-sonnet-4.6' },
        driveId: null,
        keyOnlyContent: { driveIds: ['context-drive'], orgIds: ['org-1'] },
        modelCall: { conversationId: 'conv-1' },
      });
      expect([resolveModelKeySource.mock.calls.at(-1)?.[0], getDrivePolicies.mock.calls.length]).toEqual([
        { userId: 'user-123', provider: 'anthropic', driveId: null, contentDriveIds: ['context-drive'], contentOrgIds: ['org-1'], conversationId: 'conv-1' },
        0,
      ]);
    });
  });

  describe('createAIProvider — user row threading', () => {
    it('skips the DB select when a pre-loaded user row is provided', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      const preloaded = { currentAiProvider: 'anthropic', currentAiModel: 'anthropic/claude-sonnet-4.6' };

      const result = await createAIProvider('user-123', {
        selectedProvider: 'anthropic',
        selectedModel: 'anthropic/claude-sonnet-4.6',
      }, { user: preloaded, driveId: null });

      expect(isProviderError(result)).toBe(false);
      // The DB should not have been queried for the user row
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it('still resolves provider correctly from pre-loaded user defaults', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      // Pre-loaded row has google as the user's current provider
      const preloaded = { currentAiProvider: 'google', currentAiModel: 'google/gemini-2.5-pro' };

      // No selectedProvider/model → falls back to user defaults
      const result = await createAIProvider('user-123', {}, { user: preloaded, driveId: null });

      expect(isProviderError(result)).toBe(false);
      if (!isProviderError(result)) {
        expect(result.provider).toBe('google');
        expect(result.modelName).toBe('google/gemini-2.5-pro');
      }
    });
  });
});
