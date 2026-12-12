import { defineConfig } from 'vitest/config';
import { pagespaceLibAlias } from './src/shared/pagespace-lib-alias';

export default defineConfig({
  resolve: {
    alias: pagespaceLibAlias(__dirname),
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{js,ts}'],
  },
});
