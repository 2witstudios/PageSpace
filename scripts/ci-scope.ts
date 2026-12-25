/**
 * What test-scope.yml runs for a commit: the full suite, the tests that read docs, or nothing
 * because another workflow already runs ci.yml for it.
 *
 *   bun scripts/ci-scope.ts <pull_request|push> <base ref>   prints `suite=full|docs|none`
 *   bun scripts/ci-scope.ts --run-doc-tests                  runs DOC_TESTS
 *
 * The answer comes from the `paths` of the workflows themselves, so there is no second list of
 * them to keep in step.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Suite = 'full' | 'docs' | 'none';

/**
 * The tests that read a file test.yml calls docs, by workspace. A docs-only change runs these and
 * nothing else; infrastructure/__tests__/ci-scope.test.ts fails when one is missing.
 */
export const DOC_TESTS: Readonly<Record<string, readonly string[]>> = {
  'packages/lib': ['src/billing/__tests__/money-model-guard.test.ts'],
  'apps/web': [
    'src/lib/ai/chat-pipeline/__tests__/turn-duplication-ratchet.test.ts',
    'src/lib/ai/core/__tests__/tool-registry-docs.test.ts',
    'src/lib/ai/tools/__tests__/assistant-exception-docs.test.ts',
    'src/lib/ai/tools/__tests__/global-assistant-docs.test.ts',
  ],
};

/** GitHub reads only this many changed files when it applies `paths`. */
const GITHUB_PATHS_FILE_LIMIT = 300;

/** Whether one path passes a workflow's `paths`, where the last matching pattern wins. */
export const matchesPaths = (file: string, patterns: readonly string[]): boolean =>
  patterns.reduce((matched, pattern) => {
    const negated = pattern.startsWith('!');
    const glob = negated ? pattern.slice(1) : pattern;
    const folder = glob.endsWith('**') ? glob.slice(0, -2) : null;
    if ((folder ?? glob).includes('*')) throw new Error(`unsupported path pattern: ${pattern}`);
    return (folder === null ? file === glob : file.startsWith(folder)) ? !negated : matched;
  }, false);

export const chooseSuite = (input: {
  event: string;
  /** null when the change could not be read: test everything. */
  files: readonly string[] | null;
  /** test.yml's `pull_request.paths`: everything but docs. */
  suitePaths: readonly string[];
  /** docker-images.yml's `push.paths`. */
  deployPaths: readonly string[];
}): Suite => {
  const { event, files, suitePaths, deployPaths } = input;
  if (files === null || files.length === 0) return 'full';
  const touches = (patterns: readonly string[]) => files.some((file) => matchesPaths(file, patterns));
  if (event === 'pull_request') return touches(suitePaths) ? 'none' : 'docs';
  // Past the limit GitHub may not have started the deploy workflow, so do not count on it.
  if (files.length <= GITHUB_PATHS_FILE_LIMIT && touches(deployPaths)) return 'none';
  return touches(suitePaths) ? 'full' : 'docs';
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const changedFiles = (base: string): string[] | null => {
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.split('\0').filter(Boolean);
  } catch {
    // A new branch or a force-push: there is no commit to compare with.
    return null;
  }
};

const main = async (args: readonly string[]): Promise<number> => {
  if (args[0] === '--run-doc-tests') {
    const statuses = Object.entries(DOC_TESTS).map(
      ([workspace, tests]) =>
        spawnSync('bun', ['run', 'test', ...tests], { cwd: path.join(root, workspace), stdio: 'inherit' }).status ?? 1,
    );
    return statuses.find((status) => status !== 0) ?? 0;
  }
  const [event = '', base = ''] = args;
  const { YAML } = await import('bun');
  const workflow = (name: string) =>
    YAML.parse(readFileSync(path.join(root, '.github/workflows', name), 'utf8')) as {
      on: Record<string, { paths: string[] }>;
    };
  const files = changedFiles(base);
  const suite = chooseSuite({
    event,
    files,
    suitePaths: workflow('test.yml').on.pull_request.paths,
    deployPaths: workflow('docker-images.yml').on.push.paths,
  });
  console.error(`${files?.length ?? 'unknown'} changed files since ${base} → ${suite}`);
  console.log(`suite=${suite}`);
  return 0;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));
