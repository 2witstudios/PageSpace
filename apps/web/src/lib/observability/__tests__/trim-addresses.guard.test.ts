import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { trimAddress } from '@pagespace/lib/observability/trim-addresses';

/** A folder named like this holds a value that opens something, not just an id. */
const PRIVATE_PART = /\[(?:token|code|secret|signature)\]/;
const SAMPLE = 'a1b2c3d4e5';

const APPS = join(__dirname, '../../../../..');
const routes = ['web', 'admin'].flatMap((app) => {
  const root = join(APPS, app, 'src/app');
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((path) => /(?:^|\/)(?:page|route)\.tsx?$/.test(path) && PRIVATE_PART.test(path))
    .map((path) => `/${path.replace(/(?:^|\/)\([^/]+\)(?=\/)/g, '').replace(/\/?(?:page|route)\.tsx?$/, '').replace(/^\//, '')}`);
});

describe('addresses in reports', () => {
  it('should find the routes', () => {
    expect(routes.length).toBeGreaterThan(5);
  });

  it.each([...new Set(routes)])('given %s, should leave the private part out', (route) => {
    const address = route.replace(new RegExp(PRIVATE_PART, 'g'), SAMPLE);
    expect(address).toContain(SAMPLE);
    expect(trimAddress(address)).not.toContain(SAMPLE);
  });
});
