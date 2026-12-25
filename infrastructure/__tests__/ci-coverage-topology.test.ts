import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, test, expect } from 'vitest';
import { parse } from 'yaml';

const root = resolve(__dirname, '../..');
type Step = { name?: string; if?: string; run?: string; env?: Record<string, string>; uses?: string; with?: Record<string, string | boolean> };
const workflow = parse(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, { name: string; needs?: string[]; if?: string; strategy?: { 'fail-fast': boolean; matrix: { shard: number[] } }; steps: Step[] }>;
};
const { jobs } = workflow;
const stepOf = (job: string, name: string) => jobs[job].steps.find(step => step.name === name)!;
const packages = jobs['package-tests'];
const integration = jobs['integration-tests'];

// Exercise the workflow's actual shell selection and Turbo graph, without running
// builds or tests. This catches transitive application builds and omitted packages.
const graphs = ['unit-tests-lib', 'web-shard', 'package-tests'].map(job => {
  const command = stepOf(job, 'Run tests with coverage (Node 24)').run!.replace(' -- ', ' --dry=json -- ');
  const result = JSON.parse(execFileSync('bash', ['-c', command], {
    cwd: root, env: { ...process.env, SHARD: '1', SHARDS: '4' }, encoding: 'utf8',
    // The dry run lists every input file, and apps/web alone has thousands.
    maxBuffer: 64 * 1024 * 1024,
  })) as { tasks: { taskId: string; task: string; command: string }[] };
  return { job, tasks: result.tasks };
});

describe('CI coverage topology', () => {
  test('assigns every Node 24 coverage script to exactly one runner, with no application builds', () => {
    const expected = ['apps', 'packages'].flatMap(folder => readdirSync(resolve(root, folder)).flatMap(entry => {
      const path = resolve(root, folder, entry, 'package.json');
      if (!existsSync(path)) return [];
      const pkg = JSON.parse(readFileSync(path, 'utf8')) as { name: string; scripts?: Record<string, string> };
      return pkg.scripts?.['test:coverage'] && pkg.name !== '@pagespace/processor' ? [`${pkg.name}#test:coverage`] : [];
    })).sort();
    const actual = graphs.flatMap(graph => graph.tasks.filter(task => task.task === 'test:coverage' && task.command !== '<NONEXISTENT>').map(task => task.taskId)).sort();
    expect(actual).toEqual(expected);
    for (const graph of graphs) {
      expect(graph.tasks.filter(task => task.task === 'build').every(task => task.command.startsWith('tsc '))).toBe(true);
    }
    expect(graphs.find(graph => graph.job === 'package-tests')?.tasks.map(task => task.taskId)).toContain('@pagespace/lib#build');
    expect(Object.values(jobs).some(job => job.steps.some(step => step.run === 'bun run build'))).toBe(false);
  });

  test('builds every workspace package the scripts tests import, whatever the coverage graph builds', () => {
    // scripts/ is no workspace package, so Turbo cannot infer what it needs. It once got
    // @pagespace/editor's dist only because an app in the same job depended on it.
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      if (entry.name === 'node_modules') return [];
      const path = resolve(dir, entry.name);
      return entry.isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
    });
    const imported = new Set(files(resolve(root, 'scripts')).flatMap(file =>
      [...readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(@pagespace\/[a-z-]+)/g)].map(match => match[1])));
    expect(imported.size).toBeGreaterThan(0);

    const run = stepOf('package-tests', 'Run backfill script tests').run!;
    const build = run.slice(0, run.indexOf('vitest run'));
    const built = new Set([...build.matchAll(/--filter='(@pagespace\/[a-z-]+)'/g)].map(match => match[1]));
    expect([...imported].filter(name => !built.has(name))).toEqual([]);
  });

  test('retains processor and all integration checks once, even when coverage fails', () => {
    const expected: [typeof packages, string[]][] = [
      [packages, ['Run processor tests with coverage (Node 22)', 'Run backfill script tests', 'Run infrastructure tests', 'Check evidence manifest']],
      [integration, ['Run packages/db integration suites', 'Run packages/lib integration suites', 'Run apps/realtime integration suites', 'Run Imago integration suites', 'Run Infisical store adapter integration suite']],
    ];
    for (const [job, names] of expected) {
      for (const name of names) {
        expect(Object.values(jobs).flatMap(({ steps }) => steps).filter(step => step.name === name)).toHaveLength(1);
        const step = job.steps.find(step => step.name === name)!;
        expect(step.if).toContain('!cancelled()');
        expect(step.if).toContain(".outcome == 'success'");
      }
    }
  });

  test('the web shards cover every shard of the run, 1 to N, and hand their coverage to the join', () => {
    const { matrix, 'fail-fast': failFast } = jobs['web-shard'].strategy!;
    expect(matrix.shard).toEqual(matrix.shard.map((_, index) => index + 1));
    expect(failFast).toBe(false);
    const run = stepOf('web-shard', 'Run tests with coverage (Node 24)');
    expect(run.run).toContain('--shard="$SHARD/$SHARDS"');
    expect(run.env).toMatchObject({ SHARD: '${{ matrix.shard }}', SHARDS: '${{ strategy.job-total }}' });
    expect(run.run).toContain('--outputFile.blob="vitest-blobs/classic/$SHARD.json"');
    expect(stepOf('unit-tests-web', 'Join the results and check the coverage floors').run).toContain('--mergeReports=vitest-blobs/classic');
  });

  test.each([
    ['unit-tests-web', 'Every shard passed', ['web-shard'], ['SHARDS']],
    ['unit-tests-other', 'Both jobs passed', ['package-tests', 'integration-tests'], ['PACKAGES', 'INTEGRATION']],
  ])('%s passes only when every job behind it did', (id, name, needs, variables) => {
    expect(jobs[id]).toMatchObject({ needs, if: '${{ !inputs.docs_only && always() }}' });
    const gate = stepOf(id, name);
    expect(gate.env).toEqual(Object.fromEntries(variables.map((variable, index) => [variable, `\${{ needs.${needs[index]}.result }}`])));
    const exit = (results: Record<string, string>) => spawnSync('bash', ['-e', '-c', gate.run!], { env: { ...process.env, ...results } }).status;
    const passed = Object.fromEntries(variables.map(variable => [variable, 'success']));
    expect(exit(passed)).toBe(0);
    for (const variable of variables) {
      for (const result of ['failure', 'cancelled', 'skipped', '']) expect(exit({ ...passed, [variable]: result })).toBe(1);
    }
  });

  test('merges disjoint suite artifacts before the existing spec-ID consumer runs', () => {
    const report = workflow.jobs['coverage-report'];
    const suiteJobs = ['unit-tests-lib', 'unit-tests-web', 'package-tests', 'integration-tests'];
    expect(report.needs).toEqual(suiteJobs);
    expect(report.if).toBe('${{ !inputs.docs_only && always() }}');
    expect(report.steps.filter(step => step.uses?.startsWith('actions/download-artifact')).map(step => step.with)).toEqual([
      { pattern: 'suite-coverage-*', 'merge-multiple': true },
      { pattern: 'suite-vitest-json-*', 'merge-multiple': true },
    ]);
    const merged = report.steps.filter(step => step.uses?.startsWith('actions/upload-artifact')).map(step => step.with?.name);
    expect(merged).toEqual(['coverage-reports', 'vitest-json-results']);
    // Artifacts outlive their attempt: a pattern that also matched a merged output pulled the
    // PREVIOUS attempt's copy on a re-run and extracted it in parallel with the fresh suite
    // artifact into the same paths, interleaving the JSON. Each pattern must match the suite
    // uploads and none of this job's own outputs.
    const suiteUploads = Object.values(jobs).filter(job => job !== report).flatMap(job => job.steps).filter(step => step.uses?.startsWith('actions/upload-artifact')).map(step => String(step.with?.name));
    for (const pattern of ['suite-coverage-*', 'suite-vitest-json-*']) {
      const prefix = pattern.slice(0, -1);
      expect(merged.filter(name => String(name).startsWith(prefix))).toEqual([]);
      const suites = pattern === 'suite-coverage-*' ? ['lib', 'web', 'packages'] : ['lib', 'web', 'packages', 'integration'];
      expect(suiteUploads.filter(name => name.startsWith(prefix))).toEqual(suites.map(suite => prefix + suite));
    }
    expect(workflow.jobs['spec-coverage'].needs).toContain('coverage-report');
    expect(workflow.jobs['spec-coverage'].steps.find(step => step.name === 'Download Vitest JSON results')?.with?.name).toBe('vitest-json-results');
  });
});
