import { defineConfig } from 'vitest/config';
import path from 'path';

const repoRoot = path.resolve(__dirname, '../..');

// CI deals this suite out to several runners (--shard) and joins their results (--mergeReports).
// A shard has part of the coverage, so the floors apply to the join and to an ordinary run only.
const isShard = process.argv.some((arg) => arg.startsWith('--shard'));

// Imago's unit tests, beside the config for the rest of this app (vitest.config.ts,
// which leaves these files out). They run apart because they are written for a
// different environment (node, no globals, no setup file) and hold their own
// coverage floors.
export default defineConfig({
  // tsconfig keeps JSX for Next (jsx: preserve); tests compile it like Next does.
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'node',
    // Real CSS for KaTeX only: RichText.math.test.tsx checks what its stylesheet hides.
    css: { include: [/katex/] },
    include: ['src/imago/**/*.test.{ts,tsx}', 'src/app/\\(imago\\)/**/*.test.{ts,tsx}'],
    // Need a live Postgres: run by vitest.imago.integration.config.ts (test:imago:integration).
    exclude: ['src/**/*.integration.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'json-summary'],
      // Its own directory: web's run writes ./coverage.
      reportsDirectory: './coverage/imago',
      reportOnFailure: true,
      include: ['src/imago/**/*.{ts,tsx}', 'src/app/\\(imago\\)/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        '**/*.d.ts',
      ],
      // These floors govern Imago's native code and every boundary adapter. The components and hooks that
      // came from the classic UI are tested and measured by vitest.config.ts.
      // Floors at what the suite measures; raise them as coverage rises,
      // never lower them to make a change fit. The layout is server-only and
      // proven against a running server instead.
      thresholds: isShard ? {} : {
        lines: 82,
        statements: 82,
        branches: 93,
        functions: 85,
      },
    },
  },
  resolve: {
    // Workspace packages from source, as the tsconfig paths resolve them.
    alias: [
      // Imago's hrefs are its own paths (/<drive>/files), and component tests assert them that way:
      // they render next/link directly. The wrapper that writes the browser address is tested on its
      // own (src/imago/routing/link.test.tsx), and lint keeps every other module on it.
      { find: '@/imago/routing/link', replacement: 'next/link' },
      { find: /^@pagespace\/browser-worker\/(.+)$/, replacement: path.resolve(repoRoot, 'packages/browser-worker/src/$1') },
      { find: '@', replacement: path.resolve(__dirname, './src') },
      { find: /^@pagespace\/db\/(.+)$/, replacement: path.resolve(repoRoot, 'packages/db/src/$1') },
      { find: /^@pagespace\/lib\/(.+)$/, replacement: path.resolve(repoRoot, 'packages/lib/src/$1') },
      { find: /^@pagespace\/editor\/(.+)$/, replacement: path.resolve(repoRoot, 'packages/editor/src/$1') },
    ],
  },
});
