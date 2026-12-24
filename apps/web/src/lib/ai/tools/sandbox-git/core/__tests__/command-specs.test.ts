import { describe, test } from 'vitest';
import { assert } from '@/test/riteway';
import {
  buildCloneArgs,
  buildInitArgs,
  buildConfigArgs,
  buildRemoteAddArgs,
} from '../command-specs/repo';
import {
  buildStatusArgs,
  buildDiffArgs,
  buildAddArgs,
  buildResetArgs,
  buildStashArgs,
} from '../command-specs/worktree';
import {
  buildCommitArgs,
  buildLogArgs,
  buildShowArgs,
  buildBlameArgs,
  buildMergeArgs,
  buildRebaseArgs,
  buildRevertArgs,
  buildCheckoutArgs,
  buildBranchArgs,
} from '../command-specs/history';
import { buildFetchArgs, buildPullArgs, buildPushArgs } from '../command-specs/remote';
import { buildPrCreateArgs, buildPrCheckoutArgs } from '../command-specs/pr';

// ── repo ──────────────────────────────────────────────────────────────────
describe('buildCloneArgs', () => {
  test('with depth', () => assert({ given: 'a depth', should: 'emit --no-single-branch --depth N in order', actual: buildCloneArgs({ repoUrl: 'https://x/r.git', path: '/workspace', depth: 1 }), expected: ['clone', '--no-single-branch', '--depth', '1', 'https://x/r.git', '/workspace'] }));
  test('without depth', () => assert({ given: 'no depth', should: 'omit the depth flags', actual: buildCloneArgs({ repoUrl: 'https://x/r.git', path: '/workspace/r' }), expected: ['clone', 'https://x/r.git', '/workspace/r'] }));
});
describe('buildInitArgs', () => {
  test('path', () => assert({ given: 'a resolved path', should: 'emit init <path>', actual: buildInitArgs('/workspace'), expected: ['init', '/workspace'] }));
});
describe('buildConfigArgs', () => {
  test('global', () => assert({ given: 'global: true', should: 'include --global', actual: buildConfigArgs({ key: 'user.name', value: 'Bot', global: true }), expected: ['config', '--global', '--', 'user.name', 'Bot'] }));
  test('local', () => assert({ given: 'no global', should: 'omit --global', actual: buildConfigArgs({ key: 'user.name', value: 'Bot' }), expected: ['config', '--', 'user.name', 'Bot'] }));
});
describe('buildRemoteAddArgs', () => {
  test('adds a remote', () => assert({ given: 'name + url', should: 'emit remote add', actual: buildRemoteAddArgs({ name: 'origin', url: 'https://x/r.git' }), expected: ['remote', 'add', 'origin', 'https://x/r.git'] }));
});

// ── worktree ─────────────────────────────────────────────────────────────
describe('buildStatusArgs', () => {
  test('with path', () => assert({ given: 'a path', should: 'add -- <path>', actual: buildStatusArgs('src'), expected: ['status', '--porcelain', '--', 'src'] }));
  test('no path', () => assert({ given: 'no path', should: 'omit the filter', actual: buildStatusArgs(), expected: ['status', '--porcelain'] }));
});
describe('buildDiffArgs', () => {
  test('base only → three-dot to HEAD', () => assert({ given: 'a base', should: 'three-dot to HEAD', actual: buildDiffArgs({ base: 'origin/master' }), expected: ['diff', 'origin/master...HEAD'] }));
  test('base + head', () => assert({ given: 'base + head', should: 'three-dot to head', actual: buildDiffArgs({ base: 'origin/master', head: 'feat' }), expected: ['diff', 'origin/master...feat'] }));
  test('base + path', () => assert({ given: 'base + path', should: 'add -- path', actual: buildDiffArgs({ base: 'origin/master', path: 'a.ts' }), expected: ['diff', 'origin/master...HEAD', '--', 'a.ts'] }));
  test('staged', () => assert({ given: 'staged', should: 'use --cached', actual: buildDiffArgs({ staged: true }), expected: ['diff', '--cached'] }));
  test('staged + path', () => assert({ given: 'staged + path', should: '--cached and -- path', actual: buildDiffArgs({ staged: true, path: 'a.ts' }), expected: ['diff', '--cached', '--', 'a.ts'] }));
  test('working-tree', () => assert({ given: 'nothing', should: 'plain diff', actual: buildDiffArgs({}), expected: ['diff'] }));
});
describe('buildAddArgs', () => {
  test('all', () => assert({ given: 'all: true', should: 'emit -A', actual: buildAddArgs({ all: true }), expected: ['add', '-A'] }));
  test('paths', () => assert({ given: 'paths', should: 'separate them with -- so a dash-prefixed path is never read as a flag', actual: buildAddArgs({ paths: ['a', 'b'] }), expected: ['add', '--', 'a', 'b'] }));
  test('flag-shaped path', () => assert({ given: 'a path that looks like a flag', should: 'still pass it as a PATH, not interactive mode', actual: buildAddArgs({ paths: ['-p'] }), expected: ['add', '--', '-p'] }));
  test('neither (defensive)', () => assert({ given: 'no all and no paths', should: 'emit just add', actual: buildAddArgs({}), expected: ['add'] }));
});
describe('buildResetArgs', () => {
  test('mode + ref', () => assert({ given: 'hard + ref', should: '--hard ref', actual: buildResetArgs({ mode: 'hard', ref: 'HEAD~1' }), expected: ['reset', '--hard', 'HEAD~1'] }));
  test('mode only', () => assert({ given: 'soft, no ref', should: 'omit ref', actual: buildResetArgs({ mode: 'soft' }), expected: ['reset', '--soft'] }));
});
describe('buildStashArgs', () => {
  test('push + message', () => assert({ given: 'push + message', should: '-m message', actual: buildStashArgs({ action: 'push', message: 'wip' }), expected: ['stash', 'push', '-m', 'wip'] }));
  test('push no message', () => assert({ given: 'push, no message', should: 'omit -m', actual: buildStashArgs({ action: 'push' }), expected: ['stash', 'push'] }));
  test('list', () => assert({ given: 'list', should: 'stash list', actual: buildStashArgs({ action: 'list' }), expected: ['stash', 'list'] }));
});

// ── history ──────────────────────────────────────────────────────────────
describe('buildCommitArgs', () => {
  test('amend', () => assert({ given: 'amend', should: 'add --amend --no-edit', actual: buildCommitArgs({ message: 'm', amend: true }), expected: ['commit', '-m', 'm', '--amend', '--no-edit'] }));
  test('plain', () => assert({ given: 'no amend', should: 'plain commit', actual: buildCommitArgs({ message: 'm' }), expected: ['commit', '-m', 'm'] }));
});
describe('buildLogArgs', () => {
  test('defaults', () => assert({ given: 'nothing', should: '--oneline -20', actual: buildLogArgs({}), expected: ['log', '--oneline', '-20'] }));
  test('n + path + oneline false', () => assert({ given: 'n, path, oneline:false', should: 'omit --oneline, use -5, -- path', actual: buildLogArgs({ n: 5, path: 'a.ts', oneline: false }), expected: ['log', '-5', '--', 'a.ts'] }));
});
describe('buildShowArgs', () => {
  test('stat + ref + path', () => assert({ given: 'stat, ref, path', should: '--stat ref -- path', actual: buildShowArgs({ ref: 'abc', stat: true, path: 'a.ts' }), expected: ['show', '--stat', 'abc', '--', 'a.ts'] }));
  test('defaults to HEAD', () => assert({ given: 'nothing', should: 'show HEAD', actual: buildShowArgs({}), expected: ['show', 'HEAD'] }));
});
describe('buildBlameArgs', () => {
  test('line range', () => assert({ given: 'start+end', should: '-L range -- path', actual: buildBlameArgs({ path: 'a.ts', start_line: 5, end_line: 20 }), expected: ['blame', '-L', '5,20', '--', 'a.ts'] }));
  test('no range', () => assert({ given: 'no lines', should: 'blame -- path', actual: buildBlameArgs({ path: 'a.ts' }), expected: ['blame', '--', 'a.ts'] }));
});
describe('buildMergeArgs', () => {
  test('abort ignores branch', () => assert({ given: 'action abort with a branch', should: 'ignore the branch — only --abort', actual: buildMergeArgs({ action: 'abort', branch: 'x' }), expected: ['merge', '--abort'] }));
  test('continue', () => assert({ given: 'action continue', should: '--continue', actual: buildMergeArgs({ action: 'continue' }), expected: ['merge', '--continue'] }));
  test('squash', () => assert({ given: 'squash', should: '--squash branch', actual: buildMergeArgs({ branch: 'f', strategy: 'squash' }), expected: ['merge', '--squash', 'f'] }));
  test('ff-only', () => assert({ given: 'ff-only', should: '--ff-only branch', actual: buildMergeArgs({ branch: 'f', strategy: 'ff-only' }), expected: ['merge', '--ff-only', 'f'] }));
  test('plain merge', () => assert({ given: 'no strategy', should: 'merge branch', actual: buildMergeArgs({ branch: 'f' }), expected: ['merge', 'f'] }));
  test('run without a branch (defensive)', () => assert({ given: 'run mode with no branch', should: 'emit just merge — the shell rejects this first', actual: buildMergeArgs({}), expected: ['merge'] }));
});
describe('buildRebaseArgs', () => {
  test('abort ignores ref', () => assert({ given: 'action abort with a ref', should: 'ignore the ref', actual: buildRebaseArgs({ action: 'abort', branch_or_ref: 'x' }), expected: ['rebase', '--abort'] }));
  test('run', () => assert({ given: 'a ref', should: 'rebase ref', actual: buildRebaseArgs({ branch_or_ref: 'origin/main' }), expected: ['rebase', 'origin/main'] }));
  test('run without a ref (defensive)', () => assert({ given: 'run mode with no ref', should: 'emit just rebase', actual: buildRebaseArgs({}), expected: ['rebase'] }));
});
describe('buildRevertArgs', () => {
  test('continue ignores sha', () => assert({ given: 'action continue with a sha', should: 'ignore the sha', actual: buildRevertArgs({ action: 'continue', sha: 'abc1234' }), expected: ['revert', '--continue'] }));
  test('run with sha', () => assert({ given: 'a sha', should: 'revert --no-edit sha', actual: buildRevertArgs({ sha: 'abc1234' }), expected: ['revert', '--no-edit', 'abc1234'] }));
  test('run with mainline', () => assert({ given: 'sha + mainline', should: 'add -m N', actual: buildRevertArgs({ sha: 'abc1234', mainline: 1 }), expected: ['revert', '--no-edit', '-m', '1', 'abc1234'] }));
  test('run without a sha (defensive)', () => assert({ given: 'run mode with no sha', should: 'emit revert --no-edit only', actual: buildRevertArgs({}), expected: ['revert', '--no-edit'] }));
});
describe('buildCheckoutArgs', () => {
  test('create', () => assert({ given: 'create', should: '-b ref', actual: buildCheckoutArgs({ ref: 'feat', create: true }), expected: ['checkout', '-b', 'feat'] }));
  test('switch', () => assert({ given: 'no create', should: 'checkout ref', actual: buildCheckoutArgs({ ref: 'feat' }), expected: ['checkout', 'feat'] }));
});
describe('buildBranchArgs', () => {
  test('list', () => assert({ given: 'list', should: 'branch -a', actual: buildBranchArgs({ action: 'list' }), expected: ['branch', '-a'] }));
  test('delete', () => assert({ given: 'delete', should: 'branch -d name', actual: buildBranchArgs({ action: 'delete', name: 'f' }), expected: ['branch', '-d', 'f'] }));
  test('create', () => assert({ given: 'create', should: 'branch name', actual: buildBranchArgs({ action: 'create', name: 'f' }), expected: ['branch', 'f'] }));
  test('delete without a name (defensive nullish)', () => assert({ given: 'delete with no name', should: 'fall back to empty — the shell rejects this first', actual: buildBranchArgs({ action: 'delete' }), expected: ['branch', '-d', ''] }));
  test('create without a name (defensive nullish)', () => assert({ given: 'create with no name', should: 'fall back to empty', actual: buildBranchArgs({ action: 'create' }), expected: ['branch', ''] }));
});

// ── remote ───────────────────────────────────────────────────────────────
describe('buildFetchArgs', () => {
  test('defaults', () => assert({ given: 'nothing', should: 'fetch origin', actual: buildFetchArgs({}), expected: ['fetch', '--', 'origin'] }));
  test('remote + branch', () => assert({ given: 'remote+branch', should: 'fetch remote branch', actual: buildFetchArgs({ remote: 'up', branch: 'main' }), expected: ['fetch', '--', 'up', 'main'] }));
});
describe('buildPullArgs', () => {
  test('rebase', () => assert({ given: 'rebase', should: '--rebase origin', actual: buildPullArgs({ rebase: true }), expected: ['pull', '--rebase', '--', 'origin'] }));
  test('plain', () => assert({ given: 'nothing', should: 'pull origin', actual: buildPullArgs({}), expected: ['pull', '--', 'origin'] }));
  test('remote + branch', () => assert({ given: 'remote + branch', should: 'pull remote branch', actual: buildPullArgs({ remote: 'up', branch: 'main' }), expected: ['pull', '--', 'up', 'main'] }));
});
describe('buildPushArgs', () => {
  test('force + upstream default', () => assert({ given: 'force + branch', should: '--force-with-lease -u -- origin branch', actual: buildPushArgs({ force: true, branch: 'feat' }), expected: ['push', '--force-with-lease', '-u', '--', 'origin', 'feat'] }));
  test('set_upstream false omits -u', () => assert({ given: 'set_upstream false', should: 'omit -u', actual: buildPushArgs({ branch: 'feat', set_upstream: false }), expected: ['push', '--', 'origin', 'feat'] }));
  test('no branch', () => assert({ given: 'nothing', should: '-u -- origin only', actual: buildPushArgs({}), expected: ['push', '-u', '--', 'origin'] }));
  test('end-of-options precedes the free-string positionals', () => assert({ given: 'a flag-shaped branch that slipped past validation', should: 'sit after "--" so git treats it as a refspec, not an option', actual: buildPushArgs({ branch: '--force', set_upstream: false }), expected: ['push', '--', 'origin', '--force'] }));
});

// ── pr ───────────────────────────────────────────────────────────────────
describe('buildPrCreateArgs', () => {
  test('full', () => assert({ given: 'base/head/draft/labels', should: 'build all flags', actual: buildPrCreateArgs({ title: 'T', body: 'B', base: 'main', head: 'feat', draft: true, labels: ['bug', 'ui'] }), expected: ['pr', 'create', '--title', 'T', '--body', 'B', '--base', 'main', '--head', 'feat', '--draft', '--label', 'bug,ui'] }));
  test('minimal', () => assert({ given: 'title+body only', should: 'omit optionals', actual: buildPrCreateArgs({ title: 'T', body: 'B' }), expected: ['pr', 'create', '--title', 'T', '--body', 'B'] }));
});
describe('buildPrCheckoutArgs', () => {
  test('number', () => assert({ given: 'a number', should: 'pr checkout N', actual: buildPrCheckoutArgs(42), expected: ['pr', 'checkout', '42'] }));
});
