import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';

// Vitest's globs read a bare `(imago)` as a pattern group that matches `imago`, so
// `src/app/(imago)/**` finds nothing: tests stop running and coverage floors stop
// applying, with every run still green.
describe('route-group folders in vitest globs', () => {
  test.each([
    'vitest.config.ts',
    'vitest.imago.config.ts',
    'vitest.imago.integration.config.ts',
    '../../vitest.workspace.ts',
  ])('%s', (config) => {
    const source = readFileSync(resolve(__dirname, '../..', config), 'utf8');
    assert({
      given: 'a glob naming an App Router group such as (imago) or (standalone)',
      should: 'escape its parentheses',
      actual: source.match(/'[^'\n]*\/\([a-z]+\)[^'\n]*'/g),
      expected: null,
    });
  });
});
