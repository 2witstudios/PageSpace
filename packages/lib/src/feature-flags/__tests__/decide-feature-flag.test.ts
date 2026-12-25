import { describe, it, expect } from 'vitest';
import { decideFeatureFlag } from '../decide-feature-flag';
import { isFeatureFlagKey } from '../flags';

const base = { flag: 'byok_model_key' as const, deploymentMode: 'cloud' as const, enabledByDefault: null, userOverride: null };

describe('decideFeatureFlag', () => {
  it('given no default row and no override, should be off', () => {
    expect(decideFeatureFlag(base)).toBe(false);
  });

  it('given a flag that is on until an admin sets it, should be on unset and off once either row says so', () => {
    const unset = { ...base, flag: 'assistant_page_chats' as const };
    expect([decideFeatureFlag(unset), decideFeatureFlag({ ...unset, enabledByDefault: false }), decideFeatureFlag({ ...unset, userOverride: false })]).toEqual([true, false, false]);
  });

  it('given a per-user override, should win over the default either way', () => {
    const actual = [
      decideFeatureFlag({ ...base, enabledByDefault: false, userOverride: true }),
      decideFeatureFlag({ ...base, enabledByDefault: true, userOverride: false }),
    ];
    expect(actual).toEqual([true, false]);
  });

  it('given only a default, should follow it', () => {
    expect([decideFeatureFlag({ ...base, enabledByDefault: true }), decideFeatureFlag({ ...base, enabledByDefault: false })]).toEqual([true, false]);
  });

  it('given on-prem, should keep a flag that reaches an external service off even when an admin enabled it', () => {
    expect(decideFeatureFlag({ ...base, deploymentMode: 'onprem', enabledByDefault: true, userOverride: true })).toBe(false);
  });

  it('given tenant mode, should follow the rows like cloud', () => {
    expect(decideFeatureFlag({ ...base, deploymentMode: 'tenant', userOverride: true })).toBe(true);
  });
});

describe('isFeatureFlagKey', () => {
  it('given a key code does not define, should refuse it', () => {
    expect([isFeatureFlagKey('byok_model_key'), isFeatureFlagKey('nope'), isFeatureFlagKey(1)]).toEqual([true, false, false]);
  });
});
