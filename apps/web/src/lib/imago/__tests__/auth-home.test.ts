import { describe, it, expect, afterEach, vi } from 'vitest';
import { authHomePath } from '../auth-home';

describe('authHomePath', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([['true'], [undefined]])(
    'given the v3 look is %s, should land on /dashboard for the middleware to forward',
    (v3) => {
      vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', v3);
      expect(authHomePath()).toBe('/dashboard');
    },
  );
});
