import { describe, expect, it } from 'vitest';
import { BACKGROUND_HEAVY_MODEL, BACKGROUND_HEAVY_PROVIDER } from '@/lib/ai/core/ai-providers-config';
import { chooseDreamModel } from '../dream-model';

const none = { provider: null, model: null };

describe('chooseDreamModel', () => {
  it('uses the background model outside on-prem, whatever the agent runs on', () => {
    expect(chooseDreamModel({ onPrem: false, agent: { provider: 'ollama', model: 'llama3' }, owner: none }))
      .toEqual({ ok: true, provider: BACKGROUND_HEAVY_PROVIDER, model: BACKGROUND_HEAVY_MODEL });
  });

  it('on-prem, uses the agent\'s local model', () => {
    expect(chooseDreamModel({ onPrem: true, agent: { provider: 'ollama', model: 'llama3' }, owner: { provider: 'lmstudio', model: 'qwen' } }))
      .toEqual({ ok: true, provider: 'ollama', model: 'llama3' });
  });

  it('on-prem, falls back to the owner\'s local model when the agent\'s is not local', () => {
    expect(chooseDreamModel({ onPrem: true, agent: { provider: 'openrouter', model: 'x' }, owner: { provider: 'lmstudio', model: 'qwen' } }))
      .toEqual({ ok: true, provider: 'lmstudio', model: 'qwen' });
  });

  it('on-prem, is skipped when no local model is configured', () => {
    expect(chooseDreamModel({ onPrem: true, agent: { provider: 'anthropic', model: 'x' }, owner: none }))
      .toEqual({ ok: false, reason: 'no_local_model' });
  });
});
