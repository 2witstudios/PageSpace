import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { nextConfig } from '../../../next.config';

const app = resolve(__dirname, '..');

describe('addresses no route claims, with two root layouts and none above them', () => {
  it("given / as well as any deeper address, should render the app's not-found page", () => {
    // No page serves `/` (production's edge gives it to the marketing site). A required
    // catch-all does not match it, and Next then answers with its own bare 404.
    expect(existsSync(resolve(app, 'layout.tsx'))).toBe(false);
    expect(existsSync(resolve(app, '(standalone)/page.tsx'))).toBe(false);
    expect(existsSync(resolve(app, '(imago)/page.tsx'))).toBe(false);
    expect(existsSync(resolve(app, '(imago)/[[...missing]]/page.tsx'))).toBe(true);
    expect(existsSync(resolve(app, '(imago)/[...missing]/page.tsx'))).toBe(false);
  });

  it('given a build file that is gone (a tab left open across a deploy), should answer an empty 404 instead of rendering that page', async () => {
    const { afterFiles } = (await nextConfig.rewrites!()) as { afterFiles: unknown[] };
    expect(afterFiles).toContainEqual({ source: '/_next/static/:path*', destination: '/api/prefetch-document' });
  });
});
