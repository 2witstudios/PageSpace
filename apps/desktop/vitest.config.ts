import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@pagespace/lib/env-bridge/desktop-pairing': resolve(__dirname, '../../packages/lib/src/env-bridge/desktop-pairing.ts'),
      '@pagespace/lib/env-bridge/desktop-pairing-client': resolve(__dirname, '../../packages/lib/src/env-bridge/desktop-pairing-client.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{js,ts}'],
  },
});
