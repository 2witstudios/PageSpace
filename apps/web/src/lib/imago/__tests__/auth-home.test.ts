import { describe, expect, it } from 'vitest';
import { authHomePath } from '../auth-home';

describe('authHomePath', () => {
  it('should land on /d', () => {
    expect(authHomePath()).toBe('/d');
  });
});
