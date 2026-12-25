import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test, expect } from 'vitest';
import { parse } from 'yaml';
import { DOC_TESTS, chooseSuite, matchesPaths } from '../../scripts/ci-scope';

const root = resolve(__dirname, '../..');
type Workflow = {
  on: Record<string, { branches?: string[]; paths?: string[] } | null>;
  jobs: Record<string, { name?: string; needs?: string[]; if?: string; uses?: string; with?: Record<string, string> }>;
};
const load = (name: string): Workflow => parse(readFileSync(resolve(root, '.github/workflows', name), 'utf8'));
const [suite, scoped, deploy, ci] = ['test.yml', 'test-scope.yml', 'docker-images.yml', 'ci.yml'].map(load);
const suitePaths = suite.on.pull_request!.paths!;
const deployPaths = deploy.on.push!.paths!;
const choose = (event: string, files: string[] | null) => chooseSuite({ event, files, suitePaths, deployPaths });

const fragment = 'changelog.d/pu-x.md';

describe('which suite a commit gets', () => {
  test.each([
    ['a changelog fragment', [fragment], 'docs'],
    ['docs of every kind', ['AGENTS.md', 'CHANGELOG.md', 'docs/adr/0013-one-app.md', 'docs/security/a.md', 'tasks/a.md'], 'docs'],
    ['a fragment beside code', [fragment, 'apps/web/src/a.ts'], 'none'],
    ['the spec the ID-coverage gate reads', ['docs/specs/organizations-wallets.md'], 'none'],
    ['the evidence manifest', ['docs/2.0-architecture/agent-sessions-evidence.json'], 'none'],
    ['a README inside a package', ['packages/cli/README.md'], 'none'],
  ])('a PR with %s', (_name, files, expected) => {
    expect(choose('pull_request', files)).toBe(expected);
  });

  test.each([
    ['only what docker-images.yml deploys', ['apps/web/src/a.ts'], 'none'],
    ['both deployed and undeployed files: one run, not two', ['infrastructure/a.ts', 'package.json', 'packages/lib/a.ts'], 'none'],
    ['nothing docker-images.yml covers', ['infrastructure/a.ts'], 'full'],
    ['a workflow docker-images.yml does not watch', ['.github/workflows/ci.yml', fragment], 'full'],
    ['docs only', [fragment, 'README.md'], 'docs'],
    ['the evidence manifest', ['docs/2.0-architecture/agent-sessions-evidence.json'], 'full'],
    ['more files than GitHub filters on', Array.from({ length: 301 }, (_, i) => `apps/web/${i}.ts`), 'full'],
  ])('a master push with %s', (_name, files, expected) => {
    expect(choose('push', files)).toBe(expected);
  });

  test('a change that cannot be read gets everything', () => {
    expect([choose('push', null), choose('push', []), choose('pull_request', null)]).toEqual(['full', 'full', 'full']);
  });

  test('a path pattern the script cannot read is an error, not a miss', () => {
    expect(() => matchesPaths('a.md', ['*.md'])).toThrow('unsupported path pattern');
  });
});

describe('test.yml and test-scope.yml share the PRs between them', () => {
  test('test-scope.yml starts for exactly the docs test.yml leaves out, on the same branches', () => {
    const excluded = suitePaths.filter((path) => path.startsWith('!')).map((path) => path.slice(1));
    expect(scoped.on.pull_request!.paths).toEqual(excluded);
    expect(scoped.on.pull_request!.branches).toEqual(suite.on.pull_request!.branches);
  });

  test('master is covered by one workflow with no path filter, so no commit falls between two', () => {
    expect(scoped.on.push).toEqual({ branches: ['master'] });
    expect(suite.on).not.toHaveProperty('push');
  });

  test('both call ci.yml from a job named the same, so the check names match', () => {
    for (const workflow of [suite, scoped]) expect(workflow.jobs.ci.uses).toBe('./.github/workflows/ci.yml');
    expect(scoped.jobs.ci.with).toEqual({ docs_only: "${{ needs.scope.outputs.suite == 'docs' }}" });
  });
});

describe('a docs-only run', () => {
  const names = [
    'Unit Tests (lib)',
    'Unit Tests (web)',
    'Unit Tests (other)',
    'Combined coverage and test results',
    'E2E build',
    'E2E (agent-session user stories)',
    'Lint & TypeScript Check',
    'Destructive Migration Check',
    'Spec ID coverage',
  ];

  test('every check keeps its name; a name with an expression in it would report unexpanded when skipped', () => {
    const jobs = Object.values(ci.jobs).map((job) => job.name!);
    expect(jobs.filter((name) => !name.includes('${{'))).toEqual(expect.arrayContaining(names));
  });

  test('skips every job but the one that runs the tests that read docs', () => {
    const running = Object.values(ci.jobs).filter((job) => !job.if?.includes('!inputs.docs_only'));
    expect(running.map((job) => job.name)).toEqual(['Unit Tests (lib)']);
  });

  test('runs every test that reads a file such a PR can change', () => {
    const files = execFileSync('git', ['ls-files', '-z', '*.test.ts', '*.test.tsx', ':!prototypes'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    const quoted = /['"`]((?:docs|tasks|changelog\.d)(?:\/[^'"`\s]*)?|[A-Za-z]+\.md)['"`]/g;
    const readers = files.filter((file) => {
      const source = readFileSync(resolve(root, file), 'utf8');
      if (!source.includes('readFileSync')) return false;
      const code = source.split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
      return [...code.matchAll(quoted)].some(([, path]) => {
        const name = path.includes('.') && !path.startsWith('changelog.d') ? path : `${path.replace(/\/$/, '')}/x.md`;
        return !matchesPaths(name, suitePaths);
      });
    });
    const listed = Object.entries(DOC_TESTS).flatMap(([workspace, tests]) => tests.map((name) => `${workspace}/${name}`));
    // Name these paths without reading the repo's copy: they write their own, or only match on it.
    const notReaders = ['infrastructure/__tests__/ci-scope.test.ts'];
    expect(readers.filter((file) => !notReaders.includes(file)).sort()).toEqual([...listed].sort());
  });
});
