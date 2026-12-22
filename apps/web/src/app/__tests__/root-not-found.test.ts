import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const app = resolve(__dirname, '..');

describe('addresses no route claims, with two root layouts and none above them', () => {
  it("given / as well as any deeper address, should render classic's not-found page", () => {
    // No page serves `/` (production's edge gives it to the marketing site). A required
    // catch-all does not match it, and Next then answers with its own bare 404.
    expect(existsSync(resolve(app, 'layout.tsx'))).toBe(false);
    expect(existsSync(resolve(app, '(classic)/page.tsx'))).toBe(false);
    expect(existsSync(resolve(app, '(classic)/[[...missing]]/page.tsx'))).toBe(true);
    expect(existsSync(resolve(app, '(classic)/[...missing]/page.tsx'))).toBe(false);
  });
});
