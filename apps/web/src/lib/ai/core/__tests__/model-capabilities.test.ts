import { describe, it, vi, afterEach } from 'vitest';
import { assert } from '@/test/riteway';
import { getModelCapabilities } from '../model-capabilities';

// OpenRouter's tool metadata is fetched over the network; an empty list keeps the
// lookup offline (tools fall back to false for an unknown OpenRouter model).
const stubOpenRouter = () => vi.spyOn(globalThis, 'fetch').mockResolvedValue(
  new Response(JSON.stringify({ data: [] }), { status: 200 }),
);

describe('getModelCapabilities', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports native PDF input for Gemini via OpenRouter', async () => {
    stubOpenRouter();
    const caps = await getModelCapabilities('google/gemini-4-neon', 'google');
    assert({
      given: 'Gemini 4 Neon on the google (OpenRouter-backed) provider',
      should: 'report both vision and native PDF input',
      actual: { hasVision: caps.hasVision, hasPdfInput: caps.hasPdfInput },
      expected: { hasVision: true, hasPdfInput: true },
    });
  });

  it('reports vision without PDF input for GLM 5.3 Flash', async () => {
    stubOpenRouter();
    const caps = await getModelCapabilities('z-ai/glm-5.3-flash', 'zai');
    assert({
      given: 'GLM 5.3 Flash (image input, no file input)',
      should: 'report vision but not native PDF input',
      actual: { hasVision: caps.hasVision, hasPdfInput: caps.hasPdfInput },
      expected: { hasVision: true, hasPdfInput: false },
    });
  });

  it('reports that a local provider cannot receive tool-result media', async () => {
    stubOpenRouter();
    const caps = await getModelCapabilities('llama3.2-vision', 'ollama');
    assert({
      given: 'a vision model served by Ollama',
      should: 'report no tool-result media, so read_page never sends it images',
      actual: { hasToolResultMedia: caps.hasToolResultMedia, hasPdfInput: caps.hasPdfInput },
      expected: { hasToolResultMedia: false, hasPdfInput: false },
    });
  });

  it('reports neither for a text-only model', async () => {
    stubOpenRouter();
    const caps = await getModelCapabilities('z-ai/glm-5.3', 'zai');
    assert({
      given: 'GLM 5.3 (text-only)',
      should: 'report neither vision nor PDF input',
      actual: { hasVision: caps.hasVision, hasPdfInput: caps.hasPdfInput },
      expected: { hasVision: false, hasPdfInput: false },
    });
  });
});

describe('supportsTemperature — a stalled OpenRouter catalog', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('bounds the catalog request and falls back to static detection when it times out', async () => {
    vi.resetModules();
    const { supportsTemperature, OPENROUTER_CATALOG_TIMEOUT_MS } = await import('../model-capabilities');
    const signals: AbortSignal[] = [];
    // Never answers on its own: only the request's own signal can end it.
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), Math.min(ms, 5));
      return controller.signal;
    });

    const [reasoning, ordinary] = await Promise.all([
      supportsTemperature('openai/o3', 'openai'),
      supportsTemperature('z-ai/glm-5.3-flash', 'zai'),
    ]);

    assert({
      given: 'an OpenRouter catalog request that never answers',
      should: 'pass a timeout signal, abort, and answer from static detection',
      actual: {
        bounded: vi.mocked(AbortSignal.timeout).mock.calls.every(([ms]) => ms === OPENROUTER_CATALOG_TIMEOUT_MS),
        aborted: signals.length > 0 && signals.every((s) => s.aborted),
        reasoning,
        ordinary,
      },
      expected: { bounded: true, aborted: true, reasoning: false, ordinary: true },
    });
  });
  it('does not cache a fallback answer made during an outage, retries after the backoff, and then trusts the catalog', async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
    const { supportsTemperature, OPENROUTER_CATALOG_RETRY_MS } = await import('../model-capabilities');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('timed out', 'TimeoutError'));

    const duringOutage = await supportsTemperature('anthropic/claude-sonnet-5', 'anthropic');
    const withinBackoff = await supportsTemperature('anthropic/claude-sonnet-5', 'anthropic');
    const callsDuringBackoff = fetchSpy.mock.calls.length;

    fetchSpy.mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'anthropic/claude-sonnet-5', supported_parameters: ['tools', 'tool_choice', 'response_format'] }],
    }), { status: 200 }));
    vi.setSystemTime(new Date(Date.now() + OPENROUTER_CATALOG_RETRY_MS + 1));
    const afterRecovery = await supportsTemperature('anthropic/claude-sonnet-5', 'anthropic');
    vi.useRealTimers();

    assert({
      given: 'an unreachable catalog that later recovers and lists the model without temperature',
      should: 'guess statically without re-fetching during the backoff, then answer from the catalog',
      actual: { duringOutage, withinBackoff, callsDuringBackoff, afterRecovery },
      expected: { duringOutage: true, withinBackoff: true, callsDuringBackoff: 1, afterRecovery: false },
    });
  });
});
