import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

describe('globals.css dark variant', () => {
  const css = readFileSync(join(__dirname, '..', 'globals.css'), 'utf8');

  it('given the v3 auth frame, should apply dark: utilities inside it, in step with the dark tokens', () => {
    expect(css).toContain('@custom-variant dark (&:is(.dark *));');
    expect(css).not.toContain('data-auth-frame');
  });
});
