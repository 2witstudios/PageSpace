/**
 * The v3 signed-out pages follow the app theme. A hardcoded light colour next to a theme token
 * that turns dark is how production got black Google and Apple buttons with black labels
 * (IMX-1.11), so these surfaces may only use tokens, or literals that carry a dark: twin.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '../../..');
const SURFACES = [
  'components/auth',
  'components/agent-auth',
  'components/consent',
  'components/account',
  'app/(standalone)/auth',
  'app/(standalone)/activate',
  'app/(standalone)/claim',
  'app/(standalone)/invite',
  'app/(standalone)/oauth',
  'app/(standalone)/offline',
  'app/(standalone)/provisioning',
  'app/(standalone)/s',
  'app/(standalone)/unsubscribe',
  'app/(standalone)/unsubscribe-success',
  // Imago's copies of the above. It has no signed-out page of its own.
  'imago/retained/components/auth',
  'imago/retained/components/agent-auth',
  'imago/retained/components/account',
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

const ARBITRARY_COLOR = /-\[(?:oklch|oklab|rgba?|hsla?)\(|-\[#/;

describe('signed-out surfaces follow the theme', () => {
  it('given any signed-out page source, should not use an arbitrary colour value without a dark: twin', () => {
    const offenders = SURFACES.flatMap((dir) => sources(join(SRC, dir))).flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => ARBITRARY_COLOR.test(line) && !line.includes('dark:'))
        .map((line) => `${relative(SRC, path)}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });
});
