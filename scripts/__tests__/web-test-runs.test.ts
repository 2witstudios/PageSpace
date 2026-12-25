/**
 * apps/web has two vitest configs: classic's and Imago's (IMX-3.1). One script runs both, because
 * `vitest run A && vitest run B` hands trailing arguments (a path, CI's JSON reporter) to B alone
 * and drops B's results whenever A fails.
 */
import { describe, expect, it } from 'vitest';
import { planRuns } from '../../apps/web/scripts/run-tests.mjs';

const IMAGO = ['--config', 'vitest.imago.config.ts'];

describe('planRuns', () => {
  it('given no arguments, should run both suites, classic first (its coverage run empties ./coverage, which holds coverage/imago)', () => {
    expect(planRuns([])).toEqual([['run'], ['run', ...IMAGO]]);
  });

  it('given options only, should pass them to both', () => {
    expect(planRuns(['--coverage', '--reporter=dot'])).toEqual([
      ['run', '--coverage', '--reporter=dot'],
      ['run', ...IMAGO, '--coverage', '--reporter=dot'],
    ]);
  });

  it("given a JSON output file, should give Imago's results a file of their own beside it", () => {
    expect(planRuns(['--outputFile.json=test-results/vitest-results.json'])).toEqual([
      ['run', '--outputFile.json=test-results/vitest-results.json'],
      ['run', ...IMAGO, '--outputFile.json=test-results/vitest-imago-results.json'],
    ]);
  });

  it("given a shard's blob file, or the directory to merge, should keep Imago's blobs apart: a merge reads every file in the directory", () => {
    expect(planRuns(['--shard=2/4', '--outputFile.blob=vitest-blobs/classic/2.json'])).toEqual([
      ['run', '--shard=2/4', '--outputFile.blob=vitest-blobs/classic/2.json'],
      ['run', ...IMAGO, '--shard=2/4', '--outputFile.blob=vitest-blobs/imago/2.json'],
    ]);
    expect(planRuns(['--mergeReports=vitest-blobs/classic'])).toEqual([
      ['run', '--mergeReports=vitest-blobs/classic'],
      ['run', ...IMAGO, '--mergeReports=vitest-blobs/imago'],
    ]);
  });

  it('given a classic path, should run classic only', () => {
    expect(planRuns(['--', 'src/lib/auth/a.test.ts', '--reporter=dot'])).toEqual([
      ['run', 'src/lib/auth/a.test.ts', '--reporter=dot'],
    ]);
  });

  it('given an Imago path, should run Imago only', () => {
    for (const path of ['src/imago/api/client.test.ts', 'src/app/(imago)/layout.test.tsx']) {
      expect(planRuns([path])).toEqual([['run', ...IMAGO, path]]);
    }
  });

  it('given paths from both, should give each suite its own', () => {
    expect(planRuns(['src/a.test.ts', 'src/imago/b.test.ts'])).toEqual([
      ['run', 'src/a.test.ts'],
      ['run', ...IMAGO, 'src/imago/b.test.ts'],
    ]);
  });

  it('given a bare name, which either suite may hold, should ask both and accept a suite with no match', () => {
    expect(planRuns(['sign-in-url'])).toEqual([
      ['run', 'sign-in-url', '--passWithNoTests'],
      ['run', ...IMAGO, 'sign-in-url', '--passWithNoTests'],
    ]);
  });
});
