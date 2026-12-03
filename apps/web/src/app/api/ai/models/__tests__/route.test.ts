import { describe, it, expect, vi, afterEach } from 'vitest';

// Mock the server-only catalog builder's monitoring dep so no DB client loads.
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  MODEL_CONTEXT_WINDOWS: {
    'openai/gpt-5.6-luna': 1050000,
    'z-ai/glm-5.3-flash': 1310720,
  },
}));

import { GET } from '../route';

describe('GET /api/ai/models', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('returns providers, defaultProvider and defaultModel with no auth', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.providers)).toBe(true);
    expect(body.defaultProvider).toBe('anthropic');
    expect(body.defaultModel).toBe('anthropic/claude-haiku-5.5');
  });

  it('includes a known model and never includes pricing', async () => {
    const res = await GET();
    const body = await res.json();
    const openai = body.providers.find((p: { provider: string }) => p.provider === 'openai');
    const model = openai.models.find((m: { id: string }) => m.id === 'openai/gpt-5.6-luna');
    expect(model.free).toBe(true);
    expect(model.contextWindow).toBe(1050000);
    expect(model).not.toHaveProperty('pricing');
  });

  it('omits deployment inventory even when direct and local backends are configured', async () => {
    vi.stubEnv('GLM_CODER_DEFAULT_API_KEY', 'glm-key');
    vi.stubEnv('OLLAMA_BASE_URL', 'http://localhost:11434');
    const body = await (await GET()).json();
    expect(body.providers.every((family: { dynamic: boolean; models: unknown[] }) => !family.dynamic && family.models.length > 0)).toBe(true);
    expect(body.providers.map((family: { provider: string }) => family.provider)).not.toContain('glm');
    expect(body.providers.flatMap((family: { models: unknown[] }) => family.models)).toContainEqual(
      expect.objectContaining({ id: 'openai/gpt-5.6-luna', capabilities: { imageInput: expect.any(Boolean), pdfInput: expect.any(Boolean) } }),
    );
  });

  it('publishes no hosted default or deployment details on-prem', async () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'onprem');
    expect(await (await GET()).json()).toEqual({ providers: [], defaultProvider: null, defaultModel: null });
  });

  it('sets a public Cache-Control header', async () => {
    const res = await GET();
    expect(res.headers.get('Cache-Control')).toMatch(/public/);
  });
});
