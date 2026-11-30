import { describe, it, expect } from 'vitest';
import { decideModelKeySource, isBilledKeySource } from '../model-key-source';

const base = { onPrem: false, backend: 'openrouter', flagEnabled: true, hasModelKey: true, orgGoverned: false, planeConfigured: true };

describe('decideModelKeySource', () => {
  it('given an enabled person with a key, on OpenRouter, outside any org, should use their key', () => {
    expect(decideModelKeySource(base)).toEqual({ source: 'user_key' });
  });

  it('given the flag off, no key, a non-OpenRouter provider or on-prem, should use PageSpace\'s key exactly as before', () => {
    const actual = [{ flagEnabled: false }, { hasModelKey: false }, { backend: 'glm' }, { backend: 'ollama' }, { onPrem: true }].map((change) => decideModelKeySource({ ...base, ...change }).source);
    expect(actual).toEqual(['managed', 'managed', 'managed', 'managed', 'managed']);
  });

  it('given a call an org governs (its drive or its content), should use PageSpace\'s key, never the person\'s', () => {
    expect(decideModelKeySource({ ...base, orgGoverned: true })).toEqual({ source: 'managed' });
  });

  it('given a call that would use the person\'s key but no credential plane, should refuse rather than run on PageSpace\'s key', () => {
    expect(decideModelKeySource({ ...base, planeConfigured: false })).toEqual({ source: 'refused', reason: 'byok_unavailable' });
  });
});

describe('isBilledKeySource', () => {
  it('given the person\'s own key, should not bill; anything else, should', () => {
    expect([isBilledKeySource('user_key'), isBilledKeySource('managed'), isBilledKeySource(undefined)]).toEqual([false, true, true]);
  });
});
