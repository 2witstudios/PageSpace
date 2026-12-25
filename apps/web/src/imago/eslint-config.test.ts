import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';

const cwd = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const eslint = new ESLint({ cwd, overrideConfigFile: 'eslint.config.mjs' });

const tailwindRules = async (code: string, filePath: string) => {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages
    .map(({ ruleId }) => ruleId)
    .filter((ruleId) => ruleId?.startsWith('better-tailwindcss/'));
};

const lintMarkup = (classes: string) =>
  tailwindRules(
    `export const Probe = () => <div className="${classes}" />;\n`,
    'src/imago/ui/probe.tsx',
  );

// The first lintText through better-tailwindcss loads the Tailwind design
// system from globals.css: ~2.6s locally, ~16s on a CI runner, past vitest's
// 5s test timeout. Pay that once here, through both the markup and the
// class-module config, so each test times only its own lint.
const WARM_UP_TIMEOUT_MS = 60_000;

// Token-locked Tailwind lint rules (ADR 0028 in myimago, ported for IMG-2.1).
// Every test is a negative control for one rule except the first.
describe('Imago ESLint: token-locked Tailwind', () => {
  beforeAll(async () => {
    await lintMarkup('flex');
    await tailwindRules(
      "const base = 'flex';\n",
      'src/imago/ui/components/warm/warm-class.ts',
    );
  }, WARM_UP_TIMEOUT_MS);

  test('registered token classes', async () => {
    assert({
      given: 'classes that all come from the imago theme',
      should: 'report nothing',
      actual: await lintMarkup('bg-surface p-4 text-ink-muted max-rail:p-2'),
      expected: [],
    });
  });

  test('arbitrary values and properties', async () => {
    assert({
      given: 'an arbitrary value and an arbitrary property',
      should: 'report the restricted-class rule for both',
      actual: await lintMarkup('w-[10px] [mask-type:luminance]'),
      expected: [
        'better-tailwindcss/no-restricted-classes',
        'better-tailwindcss/no-restricted-classes',
      ],
    });
  });

  test('Tailwind pointer variants, which a desktop-class iPad defeats', async () => {
    assert({
      given: 'pointer-coarse: and pointer-fine:, which an iPad in desktop mode reports as fine',
      should: 'report the restricted-class rule for both (touch: and mouse: read the iPad too)',
      actual: await lintMarkup('pointer-coarse:opacity-100 pointer-fine:group-hover:visible'),
      expected: [
        'better-tailwindcss/no-restricted-classes',
        'better-tailwindcss/no-restricted-classes',
      ],
    });

    assert({
      given: 'the touch: and mouse: variants',
      should: 'report nothing',
      actual: await lintMarkup('touch:opacity-100 mouse:group-hover:visible'),
      expected: [],
    });
  });

  test('default-theme classes the reset removed', async () => {
    assert({
      given: 'bg-red-500 and p-7, which Tailwind ships but imago does not',
      should: 'report both as unknown',
      actual: await lintMarkup('bg-red-500 p-7'),
      expected: [
        'better-tailwindcss/no-unknown-classes',
        'better-tailwindcss/no-unknown-classes',
      ],
    });
  });

  test('conflicting classes', async () => {
    assert({
      given: 'two padding utilities on one element',
      should: 'report the conflict on each',
      actual: await lintMarkup('p-2 p-4'),
      expected: [
        'better-tailwindcss/no-conflicting-classes',
        'better-tailwindcss/no-conflicting-classes',
      ],
    });
  });

  test('duplicate classes', async () => {
    assert({
      given: 'the same class twice',
      should: 'report a duplicate',
      actual: await lintMarkup('p-4 flex p-4'),
      expected: ['better-tailwindcss/no-duplicate-classes'],
    });
  });

  test('per-element dark and color-scheme variants', async () => {
    assert({
      given:
        'a dark: variant, a negated not-dark: variant and a color-scheme utility',
      should: 'report the restricted-class rule for each',
      actual: await lintMarkup(
        'dark:bg-surface not-dark:bg-surface-raised scheme-dark',
      ),
      expected: [
        'better-tailwindcss/no-restricted-classes',
        'better-tailwindcss/no-restricted-classes',
        'better-tailwindcss/no-restricted-classes',
      ],
    });
  });

  test('variant class modules', async () => {
    assert({
      given:
        'an arbitrary value, a misspelled token and a dark: variant held in a *-class.ts module',
      should: 'report each one, whatever the variable is named',
      actual: await tailwindRules(
        [
          "const base = 'w-[10px] flex';",
          "const tones = { quiet: 'bg-surfce', loud: 'dark:bg-surface' } as const;",
          'export const probeClass = (tone: keyof typeof tones): string =>',
          '  `${base} ${tones[tone]}`;',
          '',
        ].join('\n'),
        'src/imago/ui/components/probe/probe-class.ts',
      ),
      expected: [
        'better-tailwindcss/no-restricted-classes',
        'better-tailwindcss/no-unknown-classes',
        'better-tailwindcss/no-restricted-classes',
      ],
    });
  });

  test('scope', async () => {
    const violations = 'export const Probe = () => <div className="w-[10px] bg-red-500 dark:p-4" />;\n';
    assert({
      given: "classic code using classes Imago's token lock rejects",
      should: 'report nothing: the lock covers Imago only',
      actual: await tailwindRules(violations, 'src/components/probe.tsx'),
      expected: [],
    });

    assert({
      given: "the same classes in one of Imago's route files",
      should: 'report them',
      actual: (await tailwindRules(violations, 'src/app/(imago)/probe.tsx')).length > 0,
      expected: true,
    });
  });
});

describe('Imago ESLint: Imago’s own paths', () => {
  const restrictedImports = async (code: string, filePath: string) => {
    const [result] = await eslint.lintText(code, { filePath });
    return result.messages.filter(({ ruleId }) => ruleId === 'no-restricted-imports').length;
  };
  const code = [
    "import Link from 'next/link';",
    "import { notFound, usePathname } from 'next/navigation';",
    'export const probe = [Link, notFound, usePathname];',
    '',
  ].join('\n');

  test("Next's own link and path hooks", async () => {
    assert({
      given: 'an Imago module importing next/link and usePathname',
      should: 'report both, since neither knows where Imago’s paths are in the browser (notFound is fine)',
      actual: await restrictedImports(code, 'src/imago/ui/probe.ts'),
      expected: 2,
    });

    assert({
      given: 'a shared module importing them, in each folder Imago’s features live in',
      should: 'report both in every one',
      actual: await Promise.all(
        ['components', 'contexts', 'hooks', 'lib', 'services', 'stores', 'test', 'types'].map((folder) => restrictedImports(code, `src/${folder}/probe.ts`)),
      ),
      expected: Array(8).fill(2),
    });

    assert({
      given: 'a signed-out page importing them',
      should: 'report nothing',
      actual: await restrictedImports(code, 'src/app/(standalone)/probe.ts'),
      expected: 0,
    });
  });
});

// Middleware runs on the Edge runtime and imports one of Imago's files and its redirect map. The Imago blocks set
// `no-restricted-imports` too, and in flat config the last matching block wins.
describe('Imago ESLint: files middleware imports', () => {
  test('server-only imports', async () => {
    const reported = async (filePath: string) => {
      const [result] = await eslint.lintText(
        "import '@pagespace/db/db';\nimport '@/lib/auth';\n",
        { filePath },
      );
      return result.messages.filter(({ ruleId }) => ruleId === 'no-restricted-imports').length;
    };

    assert({
      given: 'the database and the auth barrel imported by each of them',
      should: 'report both imports in both files',
      actual: await Promise.all(
        ['src/lib/imago/page-redirect.ts', 'src/imago/lib/auth/sign-in-url.ts'].map(reported),
      ),
      expected: [2, 2],
    });
  });
});
