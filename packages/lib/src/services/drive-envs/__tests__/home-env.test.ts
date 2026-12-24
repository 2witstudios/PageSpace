import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveHomeEnvId } from '../home-env';

describe('resolveHomeEnvId', () => {
  beforeEach(() => vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  const run = { envId: 'env-home', driveId: 'home-drive' };

  it('given a free payer, answers the env only when its row says it is Home', async () => {
    expect(await resolveHomeEnvId({ ...run, tier: 'free' }, async () => true)).toBe('env-home');
    expect(await resolveHomeEnvId({ ...run, tier: 'free' }, async () => false)).toBeUndefined();
  });

  it('reads nothing for a plan that covers every machine, or a run in no env', async () => {
    const isHomeEnv = vi.fn(async () => true);
    expect(await resolveHomeEnvId({ ...run, tier: 'pro' }, isHomeEnv)).toBeUndefined();
    expect(await resolveHomeEnvId({ ...run, envId: null, tier: 'free' }, isHomeEnv)).toBeUndefined();
    expect(await resolveHomeEnvId({ ...run, driveId: null, tier: 'free' }, isHomeEnv)).toBeUndefined();
    expect(isHomeEnv).not.toHaveBeenCalled();
  });

  it('given the operator switch unset, reads nothing and names no env', async () => {
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', undefined);
    const isHomeEnv = vi.fn(async () => true);
    expect(await resolveHomeEnvId({ ...run, tier: 'free' }, isHomeEnv)).toBeUndefined();
    expect(isHomeEnv).not.toHaveBeenCalled();
  });
});
