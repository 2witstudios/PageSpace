import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, test, expect } from 'vitest';
import { parse } from 'yaml';

type Step = { name?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, string | boolean> };
type Job = { name: string; if?: string; needs?: string[]; env?: Record<string, string>; strategy?: { 'fail-fast': boolean; matrix: { shard: number[] } }; steps: Step[] };
const { jobs } = parse(readFileSync(resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, Job> };

const step = (job: string, name: string): Step => jobs[job].steps.find((candidate) => candidate.name === name)!;

describe('CI e2e shards', () => {
  test('one check carries the required name, and runs whatever became of the shards', () => {
    expect(Object.values(jobs).filter((job) => job.name === 'E2E (agent-session user stories)')).toEqual([jobs.e2e]);
    expect(jobs.e2e).toMatchObject({ needs: ['e2e-shard'], if: '${{ !inputs.docs_only && always() }}' });
    expect(jobs['e2e-shard'].needs).toEqual(['e2e-build']);
  });

  test.each([
    ['success', 0],
    ['failure', 1],
    ['cancelled', 1],
    ['skipped', 1],
    ['', 1],
  ])('shards that end as "%s" make it exit %i', (result, exit) => {
    const gate = step('e2e', 'Every shard passed');
    expect(gate.env).toEqual({ SHARDS: '${{ needs.e2e-shard.result }}' });
    expect(spawnSync('bash', ['-e', '-c', gate.run!], { env: { ...process.env, SHARDS: result } }).status).toBe(exit);
  });

  test('the matrix covers every shard of the run, 1 to N', () => {
    const { shard } = jobs['e2e-shard'].strategy!.matrix;
    expect(shard).toEqual(shard.map((_, index) => index + 1));
    expect(jobs['e2e-shard'].strategy!['fail-fast']).toBe(false);
    const specs = step('e2e-shard', 'Run browser e2e specs');
    expect(specs.run).toContain('--shard="$E2E_SHARD/$SHARDS"');
    expect(specs.env).toEqual({ E2E_SHARD: '${{ matrix.shard }}', SHARDS: '${{ strategy.job-total }}' });
  });

  test('the shards start the build with the environment it was built with', () => {
    expect(jobs['e2e-shard'].env).toEqual(jobs['e2e-build'].env);
  });

  test("spec ID coverage reads every shard's results", () => {
    const upload = step('e2e-shard', 'Upload Playwright JSON results (for the spec-coverage job)');
    expect(upload.with).toMatchObject({
      name: 'playwright-json-results-${{ matrix.shard }}',
      path: 'apps/e2e/test-results/playwright-results-${{ matrix.shard }}.json',
    });
    expect(step('spec-coverage', 'Download Playwright JSON results').with).toEqual({
      pattern: 'playwright-json-results-*',
      path: 'apps/e2e/test-results',
      'merge-multiple': true,
    });
    expect(jobs['spec-coverage'].needs).toContain('e2e');
  });
});
