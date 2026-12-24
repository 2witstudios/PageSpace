/**
 * WHERE each git/GitHub tool runs (#3320). A tool that only talks to the GitHub
 * API must work while the conversation's own sandbox is unavailable; a tool that
 * needs a working tree runs in the environment the call names.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { GitSandboxRunDeps } from '@pagespace/lib/services/sandbox/git-tool-runners';
import { ASSISTANT_DEFAULT_UNAVAILABLE } from '@pagespace/lib/drive-envs/env-contract';
import { createSandboxGitTools, type GitSandboxToolsDeps } from '../sandbox-git-tools';
import { SANDBOX_GIT_TOOL_ROWS } from '../sandbox-git/tools/registry';
import { GitHubApiError, type GitHubClient } from '../sandbox-git/api/github-client';

const ENV_ID = 'tz4a98xxat96iws9zmbrgj3a';
const OPTIONS = { experimental_context: { userId: 'u1', accessActor: credentialActor('u1', null) } } as never;

const github = { rest: vi.fn(), text: vi.fn(), graphql: vi.fn() };
const runCommand = vi.fn();
const acquireSandbox = vi.fn();
const audit = vi.fn();
const resolveGitHubToken = vi.fn();
const resolveEnvironment = vi.fn();
const gate = vi.fn();
const gateApi = vi.fn();
const createGitHub = vi.fn();

function makeTools() {
  const runDeps = {
    isEnabled: () => true,
    acquireSandbox,
    reconnect: vi.fn().mockResolvedValue({ sandboxId: 'sbx-1', spriteInstanceId: null, runCommand, writeFiles: vi.fn(), readFileToBuffer: vi.fn() }),
    quota: { acquireSlot: vi.fn().mockReturnValue(true), releaseSlot: vi.fn() },
    buildEnv: () => ({}),
    audit,
    screenOutput: async (text: string) => `[screened]${text}`,
    now: () => new Date('2026-12-24T12:00:00Z'),
    resolveGitHubToken,
  } as unknown as GitSandboxRunDeps;
  const deps: GitSandboxToolsDeps = {
    gitRunDeps: () => runDeps,
    resolveContext: async () => ({ userId: 'u1', tenantId: 't1', driveId: 'd1', conversationId: 'c1', actorEmail: 'u@test.com', tier: 'pro' }),
    resolveEnvironment,
    gate,
    gateApi,
    createGitHubClient: createGitHub,
  };
  return createSandboxGitTools(deps);
}

/** The state of the incident: the conversation's own machine is down, a named environment is healthy. */
function ownSandboxUnavailable() {
  resolveEnvironment.mockImplementation(async ({ environmentId }: { environmentId: string }) =>
    environmentId === ENV_ID
      ? {
          ok: true,
          target: { id: ENV_ID, kind: 'environment', label: 'video-pipeline', driveId: 'env-drive', substrate: 'sprite' },
          payer: { driveId: 'env-drive', ownerId: 'env-owner', tenantId: 'env-owner', tier: 'business', gateDriveId: 'env-drive' },
        }
      : { ok: false, error: 'Your default environment is unavailable.', reason: ASSISTANT_DEFAULT_UNAVAILABLE },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  gate.mockResolvedValue({ ok: true });
  gateApi.mockResolvedValue({ ok: true });
  resolveGitHubToken.mockResolvedValue('ghp_test');
  createGitHub.mockReturnValue(github satisfies Record<keyof GitHubClient, unknown>);
  acquireSandbox.mockResolvedValue({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' });
  runCommand.mockResolvedValue({ exitCode: 0, stdout: '## main', stderr: '' });
  ownSandboxUnavailable();
});

describe('API-only GitHub tools with the own sandbox unavailable', () => {
  it('gh_issue_create creates the issue and touches no sandbox', async () => {
    github.rest.mockResolvedValue({ number: 7, html_url: 'https://github.com/o/r/issues/7' });
    const result = await makeTools().gh_issue_create.execute!({ repo: 'o/r', title: 'Bug', body: 'It broke' }, OPTIONS);
    expect(result).toMatchObject({ success: true, exitCode: 0, stdout: expect.stringContaining('https://github.com/o/r/issues/7') });
    expect(github.rest).toHaveBeenCalledWith('POST', '/repos/o/r/issues', { body: { title: 'Bug', body: 'It broke' } });
    expect(createGitHub).toHaveBeenCalledWith('ghp_test');
    expect(resolveEnvironment).not.toHaveBeenCalled();
    expect(acquireSandbox).not.toHaveBeenCalled();
  });

  it('gh_search searches and touches no sandbox', async () => {
    github.rest.mockResolvedValue({ items: [{ full_name: 'o/r', description: null, html_url: 'https://github.com/o/r' }] });
    const result = await makeTools().gh_search.execute!({ type: 'repos', query: 'r' }, OPTIONS);
    expect(result).toMatchObject({ success: true });
    expect((result as { stdout: string }).stdout).toContain('"fullName":"o/r"');
    expect(resolveEnvironment).not.toHaveBeenCalled();
    expect(acquireSandbox).not.toHaveBeenCalled();
  });

  it('is still refused by the access gate, before the token is read', async () => {
    gateApi.mockResolvedValue({ ok: false, reason: 'insufficient_role', error: 'Needs edit access.' });
    const result = await makeTools().gh_search.execute!({ type: 'repos', query: 'r' }, OPTIONS);
    expect(result).toEqual({ success: false, error: 'Needs edit access.' });
    expect(resolveGitHubToken).not.toHaveBeenCalled();
    expect(createGitHub).not.toHaveBeenCalled();
  });

  it('still needs a connected GitHub account', async () => {
    resolveGitHubToken.mockResolvedValue(null);
    const result = await makeTools().gh_search.execute!({ type: 'repos', query: 'r' }, OPTIONS);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Connect your GitHub account') });
    expect(createGitHub).not.toHaveBeenCalled();
  });

  it('screens the output as untrusted and audits the call without the token', async () => {
    github.rest.mockResolvedValue({ items: [] });
    const result = await makeTools().gh_search.execute!({ type: 'code', query: 'needle' }, OPTIONS);
    expect((result as { stdout: string }).stdout).toMatch(/^\[screened\]/);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', conversationId: 'c1', exitCode: 0, code: expect.stringContaining('gh_search') }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain('ghp_test');
  });

  it('reports and audits what GitHub refused', async () => {
    github.rest.mockRejectedValue(new GitHubApiError('GitHub returned 404: Not Found', 404));
    const result = await makeTools().gh_issue_comment.execute!({ repo: 'o/r', number: 1, body: 'hi' }, OPTIONS);
    expect(result).toMatchObject({ success: false, reason: 'github_error', status: 404, error: expect.stringContaining('GitHub returned 404: Not Found') });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 1 }));
  });

  it('screens the refusal text too: it can carry text someone wrote on GitHub', async () => {
    github.rest.mockRejectedValue(new GitHubApiError('boom', 422));
    const result = await makeTools().gh_issue_comment.execute!({ repo: 'o/r', number: 1, body: 'hi' }, OPTIONS);
    expect(result).toMatchObject({ success: false, error: '[screened]boom' });
  });

  it('rejects a repo that is not owner/name before anything runs', async () => {
    for (const repo of ['r', 'o/..', '../x', 'o/r/pulls', '-o/r', 'o/r?x=1']) {
      const result = await makeTools().gh_issue_create.execute!({ repo, title: 'Bug', body: '' }, OPTIONS);
      expect(result, repo).toMatchObject({ success: false });
    }
    expect(github.rest).not.toHaveBeenCalled();
  });
});

describe('working-tree tools', () => {
  it('git_status runs in the named environment, on that environment\'s payer', async () => {
    const result = await makeTools().git_status.execute!({ environmentId: ENV_ID, cwd: 'app' }, OPTIONS);
    expect(result).toMatchObject({ success: true, stdout: expect.stringContaining('## main'), environment: { id: ENV_ID, label: 'video-pipeline' } });
    expect(gate).toHaveBeenCalledWith(expect.objectContaining({ driveId: 'env-drive', ownerId: 'env-owner', tier: 'business' }), expect.anything());
    expect(acquireSandbox).toHaveBeenCalledWith(expect.objectContaining({
      driveId: 'env-drive', tenantId: 'env-owner', environment: expect.objectContaining({ id: ENV_ID, kind: 'environment' }),
    }));
  });

  it('gh_pr_create and git_push take environmentId too', async () => {
    const tools = makeTools();
    await tools.git_push.execute!({ environmentId: ENV_ID }, OPTIONS);
    await tools.gh_pr_create.execute!({ environmentId: ENV_ID, title: 't', body: 'b' }, OPTIONS);
    expect(runCommand.mock.calls.map(([call]) => call.cmd)).toEqual(['git', 'gh']);
    expect(runCommand.mock.calls[1][0].args).not.toContain(ENV_ID);
  });

  it('without environmentId keeps the own-machine refusal and its recovery', async () => {
    const result = await makeTools().git_status.execute!({}, OPTIONS);
    expect(result).toEqual({
      success: false,
      error: 'Your default environment is unavailable.',
      reason: ASSISTANT_DEFAULT_UNAVAILABLE,
      recovery: { kind: 'conversation', conversationId: 'c1' },
    });
    expect(acquireSandbox).not.toHaveBeenCalled();
  });

  it('a gate refusal names the environment that refused', async () => {
    gate.mockResolvedValue({ ok: false, reason: 'no_drive_access', error: 'denied' });
    const result = await makeTools().git_status.execute!({ environmentId: ENV_ID }, OPTIONS);
    expect(result).toEqual({ success: false, error: 'denied', environment: { id: ENV_ID, label: 'video-pipeline' } });
  });

  it('a local computer is gated on ownership, not on a drive role', async () => {
    resolveEnvironment.mockResolvedValue({
      ok: true,
      target: { id: ENV_ID, kind: 'environment', label: 'Laptop', driveId: 'env-drive', substrate: 'local' },
      payer: { driveId: 'env-drive', ownerId: 'env-owner', tenantId: 'env-owner', tier: 'pro', gateDriveId: undefined },
    });
    await makeTools().git_status.execute!({ environmentId: ENV_ID }, OPTIONS);
    expect(gate).toHaveBeenCalledWith(expect.objectContaining({ driveId: undefined }), expect.anything());
    expect(acquireSandbox).toHaveBeenCalledWith(expect.objectContaining({ driveId: 'env-drive' }));
  });
});

describe('the classification', () => {
  const WORKING_TREE_GH = ['gh_pr_create', 'gh_pr_checkout'];
  const parse = (name: string, input: unknown) =>
    (makeTools()[name].inputSchema as { safeParse: (v: unknown) => { success: boolean; error?: { issues: { path: unknown[]; code: string; keys?: string[] }[] } } }).safeParse(input);
  const rejectsKey = (name: string, key: string) =>
    parse(name, { [key]: ENV_ID }).error?.issues.some((issue) => issue.code === 'unrecognized_keys' && issue.keys?.includes(key)) ?? false;

  it('every gh tool but PR create and checkout is API-only; every git tool needs a working tree', () => {
    const needsMachine = SANDBOX_GIT_TOOL_ROWS.filter((row) => row.exec !== 'api').map((row) => row.key);
    expect(needsMachine.filter((key) => key.startsWith('gh_'))).toEqual(WORKING_TREE_GH);
    expect(SANDBOX_GIT_TOOL_ROWS.filter((row) => row.exec === 'api').every((row) => row.key.startsWith('gh_'))).toBe(true);
    expect(SANDBOX_GIT_TOOL_ROWS.filter((row) => row.exec === 'api')).toHaveLength(33);
  });

  it.each(SANDBOX_GIT_TOOL_ROWS.map((row) => [row.key, row.exec] as const))('%s (%s) takes environmentId exactly when it runs on a machine', (key, exec) => {
    expect(rejectsKey(key, 'environmentId')).toBe(exec === 'api');
    if (exec === 'api') expect(rejectsKey(key, 'cwd')).toBe(true);
  });
});
