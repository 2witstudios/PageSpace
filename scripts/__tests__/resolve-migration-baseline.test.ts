import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Runs the REAL script inside a throwaway git repo, with a fake `gh` on PATH standing in
// for the Actions API, so each case proves the baseline the gate would actually diff from.

const SCRIPT = resolve(__dirname, '../deploy/resolve-migration-baseline.sh');
const ZERO_SHA = '0'.repeat(40);
const MISSING_SHA = 'deadbeef'.repeat(5);

let repoDir: string;
let binDir: string;
let firstSha: string;
let secondSha: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf-8' }).trim();

function fakeGh(printedSha: string) {
  const path = join(binDir, 'gh');
  writeFileSync(path, `#!/bin/sh\necho "gh $*" >> "${binDir}/gh-calls.txt"\nprintf '%s' '${printedSha}'\n`);
  chmodSync(path, 0o755);
}

function run(eventSha?: string) {
  return spawnSync(SCRIPT, eventSha === undefined ? [] : [eventSha], {
    cwd: repoDir,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'owner/repo' },
    encoding: 'utf-8',
  });
}

beforeEach(() => {
  repoDir = mkdtempSync(join(tmpdir(), 'resolve-baseline-repo-'));
  binDir = mkdtempSync(join(tmpdir(), 'resolve-baseline-bin-'));
  git('init', '-q');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'one');
  firstSha = git('rev-parse', 'HEAD');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'two');
  secondSha = git('rev-parse', 'HEAD');
  fakeGh(firstSha);
});

afterEach(() => {
  rmSync(repoDir, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

describe('resolve-migration-baseline.sh', () => {
  it('given an event baseline present in the checkout, should use it without asking the API', () => {
    const result = run(secondSha);

    expect({ status: result.status, baseline: result.stdout.trim() }).toEqual({ status: 0, baseline: secondSha });
  });

  it.each([
    ['no event baseline (workflow_dispatch)', undefined],
    ['an empty event baseline', ''],
    ['the all-zero sha (branch-creating push)', ZERO_SHA],
    ['an event baseline missing from the checkout (force-push)', MISSING_SHA],
  ])('given %s, should fall back to the last successfully deployed commit, never HEAD~1', (_label, eventSha) => {
    const result = run(eventSha);

    expect({ status: result.status, baseline: result.stdout.trim() }).toEqual({ status: 0, baseline: firstSha });
  });

  it('given the deployed-commit lookup, should ask for the last successful master push run of docker-images.yml', () => {
    run();

    const calls = execFileSync('cat', [join(binDir, 'gh-calls.txt')], { encoding: 'utf-8' });
    expect(['--workflow docker-images.yml', '--branch master', '--event push', '--status success'].filter((flag) => !calls.includes(flag))).toEqual([]);
  });

  it.each([
    ['the API returns no run', ''],
    ['the API returns a commit missing from the checkout', MISSING_SHA],
  ])('given no event baseline and %s, should fail closed', (_label, ghSha) => {
    fakeGh(ghSha);

    const result = run();

    expect({ status: result.status, stdout: result.stdout.trim(), explains: result.stderr.includes('no verifiable baseline') }).toEqual({
      status: 1,
      stdout: '',
      explains: true,
    });
  });
});
