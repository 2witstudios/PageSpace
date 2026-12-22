import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

describe('globals.css dark variant', () => {
  const css = readFileSync(join(__dirname, '..', 'globals.css'), 'utf8');

  it('given the v3 auth frame (always a light sheet), should never apply dark: utilities inside it', () => {
    expect(css).toContain('@custom-variant dark (&:is(.dark *):not(:where([data-auth-frame] *)));');
  });
});
