import { resolve } from 'node:path';

/**
 * Desktop bundles `@pagespace/lib` from source, never from `packages/lib/dist`.
 *
 * The package's `exports` map points every subpath at `dist/`, which only
 * exists once `@pagespace/lib` has been built. The PR test suite builds it
 * first, so a missing alias there goes unnoticed; the release workflow runs
 * `bun run --filter 'desktop' build` on a clean checkout, where it fails. One
 * pattern covers every subpath, so a new import cannot slip past the way
 * `env-bridge/access-level` did.
 *
 * Shared by `electron.vite.config.ts` and `vitest.config.ts`;
 * `build-config-drift.test.ts` checks every import in `src/` resolves through
 * both.
 */
export function pagespaceLibSource(desktopRoot: string): string {
  return resolve(desktopRoot, '../../packages/lib/src');
}

export function pagespaceLibAlias(desktopRoot: string): { find: RegExp; replacement: string }[] {
  return [{ find: /^@pagespace\/lib(\/.*)?$/, replacement: `${pagespaceLibSource(desktopRoot)}$1` }];
}
