import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSandboxGitTools, SANDBOX_GIT_TOOL_NAMES } from '../sandbox-git-tools';
import type { GitSandboxToolsDeps } from '../sandbox-git-tools';
import type { GitSandboxRunDeps } from '@pagespace/lib/services/sandbox/git-tool-runners';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockRun = vi.fn();

/** Every call carries a tool context: its user and that user's actor (D-OW-45). */
const TOOL_OPTIONS = { experimental_context: { userId: 'u1', accessActor: credentialActor('u1', null) } } as never;

/** The deps, with the run-deps factory also exposing its fakes for assertions. */
type TestDeps = Omit<GitSandboxToolsDeps, 'gitRunDeps'> & { gitRunDeps: GitSandboxToolsDeps['gitRunDeps'] & GitSandboxRunDeps };

function makeDeps(token: string | null = 'ghp_test'): TestDeps {
  const runCommandCalls: Array<{ cmd: string; args: string[]; env: Record<string, string> }> = [];
  const runDeps = {
      isEnabled: () => true,
      acquireSandbox: vi.fn().mockResolvedValue({ ok: true, sandboxId: 'sbx-1', resumed: false, sessionId: 'ws-1' }),
      reconnect: vi.fn().mockResolvedValue({
        sandboxId: 'sbx-1',
        spriteInstanceId: null,
        runCommand: vi.fn().mockImplementation(async (opts) => {
          runCommandCalls.push(opts);
          mockRun(opts);
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
        writeFiles: vi.fn(),
        readFileToBuffer: vi.fn(),
      }),
      quota: {
        acquireSlot: vi.fn().mockReturnValue(true),
        releaseSlot: vi.fn(),
      },
      buildEnv: vi.fn().mockReturnValue({ NODE_ENV: 'test' }),
      audit: vi.fn().mockResolvedValue(undefined),
      now: () => new Date('2026-06-01T12:00:00Z'),
      resolveGitHubToken: vi.fn().mockResolvedValue(token),
  };
  return {
    // A factory (the run deps are bound to the gated actor) carrying the fakes as properties for the assertions.
    gitRunDeps: Object.assign(() => runDeps, runDeps),
    resolveContext: vi.fn().mockResolvedValue({
      userId: 'u1', tenantId: 't1', driveId: 'd1', conversationId: 'c1',
      actorEmail: 'u@test.com', tier: 'pro',
    }),
    // The conversation's own machine: its payer is the conversation's.
    resolveEnvironment: vi.fn().mockImplementation(async ({ ctx, environmentId }) => ({
      ok: true,
      target: { id: environmentId, kind: 'conversation', label: 'This conversation', driveId: ctx.driveId },
      payer: { driveId: ctx.driveId, ownerId: ctx.userId, tenantId: ctx.tenantId, tier: ctx.tier, gateDriveId: ctx.driveId },
    })),
    gate: vi.fn().mockResolvedValue({ ok: true }),
    gateApi: vi.fn().mockResolvedValue({ ok: true }),
    _runCommandCalls: runCommandCalls,
  } as unknown as TestDeps & { _runCommandCalls: typeof runCommandCalls };
}

function getRunCalls(deps: TestDeps) {
  return (deps as unknown as { _runCommandCalls: Array<{ cmd: string; args: string[]; env: Record<string, string> }> })._runCommandCalls;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRun.mockReset();
});

// ── git_clone ──────────────────────────────────────────────────────────────

describe('git_clone', () => {
  it('rejects SSH git@ URLs', async () => {
    const deps = makeDeps();
    const { git_clone } = createSandboxGitTools(deps);
    const result = await git_clone.execute!(
      { repo_url: 'git@github.com:owner/repo.git' },
      TOOL_OPTIONS,
    );
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('rejects ssh:// URLs', async () => {
    const deps = makeDeps();
    const { git_clone } = createSandboxGitTools(deps);
    const result = await git_clone.execute!(
      { repo_url: 'ssh://git@github.com/owner/repo.git' },
      TOOL_OPTIONS,
    );
    expect(result).toMatchObject({ success: false });
  });

  it('builds correct args for clone with depth', async () => {
    const deps = makeDeps();
    const { git_clone } = createSandboxGitTools(deps);
    await git_clone.execute!(
      { repo_url: 'https://github.com/owner/repo.git', depth: 1 },
      TOOL_OPTIONS,
    );
    const calls = getRunCalls(deps);
    expect(calls[0].cmd).toBe('git');
    expect(calls[0].args).toEqual([
      'clone', '--no-single-branch', '--depth', '1', 'https://github.com/owner/repo.git', '/workspace',
    ]);
  });

  it('clones into the sandbox root when no path is given', async () => {
    const deps = makeDeps();
    const { git_clone } = createSandboxGitTools(deps);
    await git_clone.execute!({ repo_url: 'https://github.com/owner/repo.git' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['clone', 'https://github.com/owner/repo.git', '/workspace']);
  });

  it('resolves the explicit clone path under the sandbox root', async () => {
    const deps = makeDeps();
    const { git_clone } = createSandboxGitTools(deps);
    await git_clone.execute!(
      { repo_url: 'https://github.com/owner/repo.git', path: 'repo' },
      TOOL_OPTIONS,
    );
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['clone', 'https://github.com/owner/repo.git', '/workspace/repo']);
  });

  it('rejects a clone destination that escapes the sandbox root', async () => {
    const deps = makeDeps();
    const { git_clone } = createSandboxGitTools(deps);
    const result = await git_clone.execute!(
      { repo_url: 'https://github.com/owner/repo.git', path: '../../escaped-outside-workspace' },
      TOOL_OPTIONS,
    );
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── git_init ───────────────────────────────────────────────────────────────

describe('git_init', () => {
  it('defaults to the sandbox root when no path given', async () => {
    const deps = makeDeps();
    const { git_init } = createSandboxGitTools(deps);
    await git_init.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['init', '/workspace']);
  });

  it('rejects an init path that escapes the sandbox root', async () => {
    const deps = makeDeps();
    const { git_init } = createSandboxGitTools(deps);
    const result = await git_init.execute!({ path: '/etc/foo' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── git_config ─────────────────────────────────────────────────────────────

describe('git_config', () => {
  it('includes --global when global: true', async () => {
    const deps = makeDeps();
    const { git_config } = createSandboxGitTools(deps);
    await git_config.execute!({ key: 'user.name', value: 'Bot', global: true }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--global');
  });
});

// ── git_add ────────────────────────────────────────────────────────────────

describe('git_add', () => {
  it('rejects empty paths with all: false', async () => {
    const deps = makeDeps();
    const { git_add } = createSandboxGitTools(deps);
    const result = await git_add.execute!({ paths: [] }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
  });

  it('builds -A when all: true', async () => {
    const deps = makeDeps();
    const { git_add } = createSandboxGitTools(deps);
    await git_add.execute!({ all: true }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['add', '-A']);
  });
});

// ── git_diff ───────────────────────────────────────────────────────────────

describe('git_diff', () => {
  it('includes --cached when staged: true', async () => {
    const deps = makeDeps();
    const { git_diff } = createSandboxGitTools(deps);
    await git_diff.execute!({ staged: true }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--cached');
  });

  it('uses three-dot merge-base diff when base is given', async () => {
    const deps = makeDeps();
    const { git_diff } = createSandboxGitTools(deps);
    await git_diff.execute!({ base: 'origin/master' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('origin/master...HEAD');
  });

  it('uses explicit head ref when both base and head are given', async () => {
    const deps = makeDeps();
    const { git_diff } = createSandboxGitTools(deps);
    await git_diff.execute!({ base: 'origin/master', head: 'feature-x' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('origin/master...feature-x');
  });

  it('includes --path filter when path is given with base', async () => {
    const deps = makeDeps();
    const { git_diff } = createSandboxGitTools(deps);
    await git_diff.execute!({ base: 'origin/master', path: 'src/foo.ts' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--');
    expect(calls[0].args).toContain('src/foo.ts');
  });

  it('falls back to working-tree diff when base is not given', async () => {
    const deps = makeDeps();
    const { git_diff } = createSandboxGitTools(deps);
    await git_diff.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['diff']);
    expect(calls[0].args).not.toContain('...');
  });

  it('rejects head without base', () => {
    const { git_diff } = createSandboxGitTools(makeDeps());
    const ok = (v: unknown) => (git_diff.inputSchema as unknown as { safeParse: (v: unknown) => { success: boolean } }).safeParse(v).success;
    expect(ok({ head: 'feature-x' })).toBe(false);
    expect(ok({ base: 'origin/master', head: 'feature-x' })).toBe(true);
  });

  it('rejects staged combined with base', () => {
    const { git_diff } = createSandboxGitTools(makeDeps());
    const ok = (v: unknown) => (git_diff.inputSchema as unknown as { safeParse: (v: unknown) => { success: boolean } }).safeParse(v).success;
    expect(ok({ staged: true, base: 'origin/master' })).toBe(false);
    expect(ok({ staged: true })).toBe(true);
    expect(ok({ base: 'origin/master' })).toBe(true);
  });
});

// ── git_reset ──────────────────────────────────────────────────────────────

describe('git_reset', () => {
  it('builds --hard for mode hard', async () => {
    const deps = makeDeps();
    const { git_reset } = createSandboxGitTools(deps);
    await git_reset.execute!({ mode: 'hard' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--hard');
  });
});

// ── git_stash ──────────────────────────────────────────────────────────────

describe('git_stash', () => {
  it('push with message includes -m', async () => {
    const deps = makeDeps();
    const { git_stash } = createSandboxGitTools(deps);
    await git_stash.execute!({ action: 'push', message: 'wip' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('-m');
    expect(calls[0].args).toContain('wip');
  });

  it('list builds ["stash", "list"]', async () => {
    const deps = makeDeps();
    const { git_stash } = createSandboxGitTools(deps);
    await git_stash.execute!({ action: 'list' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['stash', 'list']);
  });
});

// ── git_commit ─────────────────────────────────────────────────────────────

describe('git_commit', () => {
  it('rejects empty message', async () => {
    const deps = makeDeps();
    const { git_commit } = createSandboxGitTools(deps);
    const result = await git_commit.execute!({ message: '' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
  });
});

// ── git_log ────────────────────────────────────────────────────────────────

describe('git_log', () => {
  it('defaults to --oneline and -20', async () => {
    const deps = makeDeps();
    const { git_log } = createSandboxGitTools(deps);
    await git_log.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--oneline');
    expect(calls[0].args).toContain('-20');
  });

  it('uses -5 when n: 5', async () => {
    const deps = makeDeps();
    const { git_log } = createSandboxGitTools(deps);
    await git_log.execute!({ n: 5 }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('-5');
  });
});

// ── git_merge ──────────────────────────────────────────────────────────────

describe('git_merge', () => {
  it('adds --squash for squash strategy', async () => {
    const deps = makeDeps();
    const { git_merge } = createSandboxGitTools(deps);
    await git_merge.execute!({ branch: 'feature', strategy: 'squash' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--squash');
  });
});

// ── git_branch ─────────────────────────────────────────────────────────────

describe('git_branch', () => {
  it('rejects delete without name', async () => {
    const deps = makeDeps();
    const { git_branch } = createSandboxGitTools(deps);
    const result = await git_branch.execute!({ action: 'delete' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
  });
});

// ── git_push ───────────────────────────────────────────────────────────────

describe('git_push', () => {
  it('uses --force-with-lease, not --force', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ force: true, branch: 'feature' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--force-with-lease');
    expect(calls[0].args).not.toContain('--force');
  });

  // branch/remote are bare positionals: a flag-shaped value would be parsed as a
  // push OPTION (`--force` force-pushes the CURRENT branch, bypassing the guard).
  it('rejects a flag-shaped branch (--force) before any git call is made', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ branch: '--force' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('branch') });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
    expect(getRunCalls(deps)).toHaveLength(0);
  });

  it('rejects a flag-shaped remote (--mirror) before any git call is made', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ remote: '--mirror', branch: 'feature' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('remote') });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
    expect(getRunCalls(deps)).toHaveLength(0);
  });

  it('emits "--" before the remote/refspec positionals', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ branch: 'feature' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['push', '-u', '--', 'origin', 'feature']);
  });

  it('rejects force-push to main without opening a sandbox', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ force: true, branch: 'main' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('rejects force-push to master (case-insensitive)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ force: true, branch: 'MASTER' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('rejects force-push without an explicit branch (cannot verify the target)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ force: true }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('allows force-push to a feature branch', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ force: true, branch: 'pu/fix-x' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('--force-with-lease');
    expect(calls[0].args).toContain('pu/fix-x');
  });

  it('rejects a force-push refspec whose destination is the default branch (HEAD:main)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ force: true, branch: 'HEAD:main' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('rejects a force-push refspec to a fully-qualified default ref (feature:refs/heads/master)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!(
      { force: true, branch: 'feature:refs/heads/master' },
      TOOL_OPTIONS,
    );
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('rejects a +-prefixed force refspec to the default branch even without the force flag', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ branch: '+main' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('allows a force-push whose refspec destination is a feature branch (main:feature)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ force: true, branch: 'main:feature' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('main:feature');
  });

  it('rejects deleting the default branch via an empty-source refspec (:main)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({ branch: ':main' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('allows deleting a feature branch (:feature)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ branch: ':feature' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain(':feature');
  });

  it('allows a non-force push with no branch (current branch)', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args[0]).toBe('push');
  });

  it('includes -u when set_upstream: true', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ set_upstream: true }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('-u');
  });

  it('includes -u by default when set_upstream is omitted', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ branch: 'feature' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toContain('-u');
  });

  it('omits -u when set_upstream: false is explicit', async () => {
    const deps = makeDeps();
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({ branch: 'feature', set_upstream: false }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).not.toContain('-u');
  });

  it('returns no-connection error without opening sandbox when token is null', async () => {
    const deps = makeDeps(null);
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── git_fetch ──────────────────────────────────────────────────────────────

describe('git_fetch', () => {
  it('defaults to ["fetch", "--", "origin"]', async () => {
    const deps = makeDeps();
    const { git_fetch } = createSandboxGitTools(deps);
    await git_fetch.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['fetch', '--', 'origin']);
  });

  it('rejects a flag-shaped branch without opening a sandbox', async () => {
    const deps = makeDeps();
    const { git_fetch } = createSandboxGitTools(deps);
    const result = await git_fetch.execute!({ branch: '--upload-pack=x' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
    expect(getRunCalls(deps)).toHaveLength(0);
  });

  it('returns no-connection error without opening sandbox when token is null', async () => {
    const deps = makeDeps(null);
    const { git_fetch } = createSandboxGitTools(deps);
    const result = await git_fetch.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── gh_pr_create ───────────────────────────────────────────────────────────

describe('gh_pr_create', () => {
  it('rejects empty title', async () => {
    const deps = makeDeps();
    const { gh_pr_create } = createSandboxGitTools(deps);
    const result = await gh_pr_create.execute!({ title: '', body: 'desc' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
  });

  it('includes --draft when draft: true', async () => {
    const deps = makeDeps();
    const { gh_pr_create } = createSandboxGitTools(deps);
    await gh_pr_create.execute!({ title: 'My PR', body: 'desc', draft: true }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].cmd).toBe('gh');
    expect(calls[0].args).toContain('--draft');
  });

  it('passes --head <branch> when head is given', async () => {
    const deps = makeDeps();
    const { gh_pr_create } = createSandboxGitTools(deps);
    await gh_pr_create.execute!({ title: 'PR', body: 'b', head: 'feat/x' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    const headIdx = calls[0].args.indexOf('--head');
    expect(headIdx).toBeGreaterThan(-1);
    expect(calls[0].args[headIdx + 1]).toBe('feat/x');
  });

  it('omits --head when head is not given', async () => {
    const deps = makeDeps();
    const { gh_pr_create } = createSandboxGitTools(deps);
    await gh_pr_create.execute!({ title: 'PR', body: 'b' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).not.toContain('--head');
  });

  it('joins labels with comma in --label arg', async () => {
    const deps = makeDeps();
    const { gh_pr_create } = createSandboxGitTools(deps);
    await gh_pr_create.execute!({ title: 'PR', body: 'b', labels: ['bug', 'ui'] }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    const labelIdx = calls[0].args.indexOf('--label');
    expect(calls[0].args[labelIdx + 1]).toBe('bug,ui');
  });

  it('returns no-connection error when token is null', async () => {
    const deps = makeDeps(null);
    const { gh_pr_create } = createSandboxGitTools(deps);
    const result = await gh_pr_create.execute!({ title: 'PR', body: 'b' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── git_show ───────────────────────────────────────────────────────────────

describe('git_show', () => {
  it('defaults to HEAD', async () => {
    const deps = makeDeps();
    const { git_show } = createSandboxGitTools(deps);
    await git_show.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].cmd).toBe('git');
    expect(calls[0].args).toEqual(['show', 'HEAD']);
  });

  it('builds --stat with a ref and path filter', async () => {
    const deps = makeDeps();
    const { git_show } = createSandboxGitTools(deps);
    await git_show.execute!({ ref: 'abc123', stat: true, path: 'src/foo.ts' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['show', '--stat', 'abc123', '--', 'src/foo.ts']);
  });

  it('rejects a ref that looks like a flag', async () => {
    const deps = makeDeps();
    const { git_show } = createSandboxGitTools(deps);
    const result = await git_show.execute!({ ref: '--exec=whoami' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── git_blame ──────────────────────────────────────────────────────────────

describe('git_blame', () => {
  it('builds a line-range blame', async () => {
    const deps = makeDeps();
    const { git_blame } = createSandboxGitTools(deps);
    await git_blame.execute!({ path: 'src/foo.ts', start_line: 5, end_line: 20 }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['blame', '-L', '5,20', '--', 'src/foo.ts']);
  });

  it('rejects start_line without end_line', async () => {
    const deps = makeDeps();
    const { git_blame } = createSandboxGitTools(deps);
    const result = await git_blame.execute!({ path: 'src/foo.ts', start_line: 5 }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── git_merge / git_rebase conflict recovery ────────────────────────────────

describe('git_merge action', () => {
  it('runs a plain merge by default', async () => {
    const deps = makeDeps();
    const { git_merge } = createSandboxGitTools(deps);
    await git_merge.execute!({ branch: 'feature-x' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['merge', 'feature-x']);
  });

  it('builds --abort without requiring a branch', async () => {
    const deps = makeDeps();
    const { git_merge } = createSandboxGitTools(deps);
    await git_merge.execute!({ action: 'abort' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['merge', '--abort']);
  });

  it('rejects a run without a branch', async () => {
    const deps = makeDeps();
    const { git_merge } = createSandboxGitTools(deps);
    const result = await git_merge.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
  });

  it('rejects a branch that looks like a flag', async () => {
    const deps = makeDeps();
    const { git_merge } = createSandboxGitTools(deps);
    const result = await git_merge.execute!({ branch: '--strategy=octopus' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

describe('git_rebase action', () => {
  it('runs a plain rebase by default', async () => {
    const deps = makeDeps();
    const { git_rebase } = createSandboxGitTools(deps);
    await git_rebase.execute!({ branch_or_ref: 'origin/main' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['rebase', 'origin/main']);
  });

  it('builds --continue without requiring a ref', async () => {
    const deps = makeDeps();
    const { git_rebase } = createSandboxGitTools(deps);
    await git_rebase.execute!({ action: 'continue' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['rebase', '--continue']);
  });

  it('rejects a run without a ref', async () => {
    const deps = makeDeps();
    const { git_rebase } = createSandboxGitTools(deps);
    const result = await git_rebase.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
  });

  it('rejects a branch_or_ref that looks like a flag', async () => {
    const deps = makeDeps();
    const { git_rebase } = createSandboxGitTools(deps);
    const result = await git_rebase.execute!({ branch_or_ref: '--exec=whoami' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });
});

// ── git_revert ─────────────────────────────────────────────────────────────

describe('git_revert', () => {
  it('builds --no-edit with a single sha', async () => {
    const deps = makeDeps();
    const { git_revert } = createSandboxGitTools(deps);
    await git_revert.execute!({ sha: 'abc1234' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['revert', '--no-edit', 'abc1234']);
  });

  it('rejects a range', async () => {
    const deps = makeDeps();
    const { git_revert } = createSandboxGitTools(deps);
    const result = await git_revert.execute!({ sha: 'HEAD~3..HEAD' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('rejects a ref name', async () => {
    const deps = makeDeps();
    const { git_revert } = createSandboxGitTools(deps);
    const result = await git_revert.execute!({ sha: 'main' }, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
  });

  it('builds --abort without requiring a sha', async () => {
    const deps = makeDeps();
    const { git_revert } = createSandboxGitTools(deps);
    await git_revert.execute!({ action: 'abort' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['revert', '--abort']);
  });

  it('builds --continue without requiring a sha', async () => {
    const deps = makeDeps();
    const { git_revert } = createSandboxGitTools(deps);
    await git_revert.execute!({ action: 'continue' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['revert', '--continue']);
  });

  it('rejects a run without a sha', async () => {
    const deps = makeDeps();
    const { git_revert } = createSandboxGitTools(deps);
    const result = await git_revert.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('supports mainline for reverting a merge commit', async () => {
    const deps = makeDeps();
    const { git_revert } = createSandboxGitTools(deps);
    await git_revert.execute!({ sha: 'abc1234', mainline: 1 }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect(calls[0].args).toEqual(['revert', '--no-edit', '-m', '1', 'abc1234']);
  });
});

// ── cwd threading ────────────────────────────────────────────────────────────

describe('cwd threading', () => {
  it('git_status forwards cwd into the runner, resolved under /workspace', async () => {
    const deps = makeDeps();
    const { git_status } = createSandboxGitTools(deps);
    await git_status.execute!({ cwd: 'repo' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect((calls[0] as unknown as { cwd: string }).cwd).toBe('/workspace/repo');
  });

  it('git_commit forwards cwd into the runner', async () => {
    const deps = makeDeps();
    const { git_commit } = createSandboxGitTools(deps);
    await git_commit.execute!({ message: 'msg', cwd: 'repo' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect((calls[0] as unknown as { cwd: string }).cwd).toBe('/workspace/repo');
  });

  it('gh_pr_create forwards cwd into the runner', async () => {
    const deps = makeDeps();
    const { gh_pr_create } = createSandboxGitTools(deps);
    await gh_pr_create.execute!({ title: 'PR', body: 'b', cwd: 'repo' }, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect((calls[0] as unknown as { cwd: string }).cwd).toBe('/workspace/repo');
  });

  it('defaults to the sandbox root when no cwd is given', async () => {
    const deps = makeDeps();
    const { git_status } = createSandboxGitTools(deps);
    await git_status.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    expect((calls[0] as unknown as { cwd: string }).cwd).toBe('/workspace');
  });
});

// ── context resolution & gate (session-anchored open) ──────────────────────

describe('context resolution and gate', () => {
  it('returns the context-resolution error without invoking the runner', async () => {
    const deps = makeDeps();
    vi.mocked(deps.resolveContext).mockResolvedValue({ error: 'No sandbox context available.' });
    const { git_status } = createSandboxGitTools(deps);
    const result = await git_status.execute!({}, TOOL_OPTIONS);
    expect(result).toEqual({ success: false, error: 'No sandbox context available.' });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('gate denial short-circuits a local tool without invoking the runner', async () => {
    const deps = makeDeps();
    vi.mocked(deps.gate).mockResolvedValue({
      ok: false,
      reason: 'no_drive_access',
      error: 'Code execution is not permitted here.',
    });
    const { git_status } = createSandboxGitTools(deps);
    const result = await git_status.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false, error: 'Code execution is not permitted here.', environment: { id: 'c1' } });
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('gate denial short-circuits a remote tool before the token lookup', async () => {
    const deps = makeDeps();
    vi.mocked(deps.gate).mockResolvedValue({ ok: false, reason: 'no_drive_access', error: 'denied' });
    const { git_push } = createSandboxGitTools(deps);
    const result = await git_push.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: false, error: 'denied', environment: { id: 'c1' } });
    expect(deps.gitRunDeps.resolveGitHubToken).not.toHaveBeenCalled();
    expect(deps.gitRunDeps.acquireSandbox).not.toHaveBeenCalled();
  });

  it('threads the resolved actor context into acquireSandbox unchanged', async () => {
    const deps = makeDeps();
    const { git_status } = createSandboxGitTools(deps);
    await git_status.execute!({}, TOOL_OPTIONS);
    expect(deps.gitRunDeps.acquireSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ driveId: 'd1', tenantId: 't1', conversationId: 'c1' }),
    );
  });
});

// ── seam selection & token pre-resolution ───────────────────────────────────

describe('seam selection and token pre-resolution', () => {
  it('a local tool still runs when no GitHub token exists (local seam, no pre-check)', async () => {
    const deps = makeDeps(null);
    const { git_status } = createSandboxGitTools(deps);
    const result = await git_status.execute!({}, TOOL_OPTIONS);
    expect(result).toMatchObject({ success: true });
    expect(getRunCalls(deps)[0].cmd).toBe('git');
  });

  it('a remote tool resolves the token exactly once and passes it pre-resolved to the runner', async () => {
    const deps = makeDeps('ghp_test');
    const { git_push } = createSandboxGitTools(deps);
    await git_push.execute!({}, TOOL_OPTIONS);
    expect(deps.gitRunDeps.resolveGitHubToken).toHaveBeenCalledTimes(1);
    const calls = getRunCalls(deps);
    expect(calls[0].env.GH_TOKEN).toBe('ghp_test');
    expect(calls[0].env.GITHUB_TOKEN).toBe('ghp_test');
  });
});

// ── schema strictness ────────────────────────────────────────────────────

describe('schema strictness', () => {
  function safeParse(schema: unknown, value: unknown) {
    return (schema as { safeParse: (v: unknown) => { success: boolean } }).safeParse(value);
  }

  it('git_status: given an unrecognized field, should reject instead of silently dropping it', () => {
    const { git_status } = createSandboxGitTools(makeDeps());
    expect(safeParse(git_status.inputSchema, { cwd: 'repo', bogus: true }).success).toBe(false);
    expect(safeParse(git_status.inputSchema, { cwd: 'repo' }).success).toBe(true);
  });

  it('git_add (refine-wrapped schema): given an unrecognized field, should reject instead of silently dropping it', () => {
    const { git_add } = createSandboxGitTools(makeDeps());
    expect(safeParse(git_add.inputSchema, { all: true, bogus: true }).success).toBe(false);
    expect(safeParse(git_add.inputSchema, { all: true }).success).toBe(true);
  });

  it('git_clone (field-level refine on repo_url): given an unrecognized field, should reject; a valid HTTPS url still passes', () => {
    const { git_clone } = createSandboxGitTools(makeDeps());
    expect(
      safeParse(git_clone.inputSchema, { repo_url: 'https://github.com/o/r.git', bogus: true }).success,
    ).toBe(false);
    expect(safeParse(git_clone.inputSchema, { repo_url: 'https://github.com/o/r.git' }).success).toBe(true);
  });

  it('gh_pr_create: given an unrecognized field, should reject instead of silently dropping it', () => {
    const { gh_pr_create } = createSandboxGitTools(makeDeps());
    expect(safeParse(gh_pr_create.inputSchema, { title: 't', body: 'b', bogus: true }).success).toBe(false);
    expect(safeParse(gh_pr_create.inputSchema, { title: 't', body: 'b' }).success).toBe(true);
  });
});

// ── tool count ─────────────────────────────────────────────────────────────

describe('createSandboxGitTools', () => {
  it('exports exactly 56 tools', () => {
    const deps = makeDeps();
    const tools = createSandboxGitTools(deps);
    expect(Object.keys(tools)).toHaveLength(56);
  });

  it('SANDBOX_GIT_TOOL_NAMES stays in sync with the factory output', () => {
    const deps = makeDeps();
    const tools = createSandboxGitTools(deps);
    expect([...SANDBOX_GIT_TOOL_NAMES].sort()).toEqual(Object.keys(tools).sort());
  });

  it('no tool passes sh or -c as the cmd or first arg', async () => {
    const deps = makeDeps();
    const tools = createSandboxGitTools(deps);
    // Run a quick execute on tools that accept empty inputs to collect cmd values
    await tools.git_status.execute!({}, TOOL_OPTIONS);
    await tools.git_diff.execute!({}, TOOL_OPTIONS);
    const calls = getRunCalls(deps);
    for (const call of calls) {
      expect(call.cmd).not.toBe('sh');
      expect(call.args[0]).not.toBe('-c');
    }
  });
});
