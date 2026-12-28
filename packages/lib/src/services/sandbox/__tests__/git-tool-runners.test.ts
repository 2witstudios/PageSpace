import { describe, it, expect, vi } from 'vitest';
import {
  runGitInSandbox,
  buildGitToolEnv,
  GH_CONFIG_DIR,
  type GitSandboxRunDeps,
} from '../git-tool-runners';
import type { SandboxActorContext, SandboxRunDeps } from '../tool-runners';
import { ASK_PENDING_PREFIX } from '../tool-runners';
import { LocalEnvGrantDeniedError } from '../sandbox-client/local-env-sandbox-host';
import { TOO_MANY_RUNS_MESSAGE, type ComputeCharge } from '../../../billing/compute-charge';
import { SandboxCommandTimeoutError, SandboxOutputLimitError } from '../sandbox-client/operation-errors';
import type { ExecutableSandbox, SandboxRunResult } from '../sandbox-client/types';
import { SANDBOX_ROOT } from '../sandbox-paths';
import { assert } from './riteway';

const NOW = new Date('2026-06-01T12:00:00.000Z');

function makeCtx(over: Partial<SandboxActorContext> = {}): SandboxActorContext {
  return {
    userId: 'u1',
    tenantId: 't1',
    driveId: 'd1',
    conversationId: 'c1',
    actorEmail: 'u1@example.com',
    tier: 'pro',
    ...over,
  };
}

function makeSandbox(over: Partial<ExecutableSandbox> = {}): {
  sandbox: ExecutableSandbox;
  runCommandCalls: Array<Parameters<ExecutableSandbox['runCommand']>[0]>;
} {
  const runCommandCalls: Array<Parameters<ExecutableSandbox['runCommand']>[0]> = [];
  const sandbox: ExecutableSandbox = {
    sandboxId: 'sbx-1',
    spriteInstanceId: null,
    runCommand: async (opts): Promise<SandboxRunResult> => {
      runCommandCalls.push(opts);
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    writeFiles: async () => {},
    readFileToBuffer: async () => Buffer.from(''),
    createCheckpoint: async () => {},
    ...over,
  };
  return { sandbox, runCommandCalls };
}

function makeDeps(over: Partial<GitSandboxRunDeps> = {}, token: string | null = 'ghp_test_token') {
  const slots = { acquired: 0, released: 0 };
  const { sandbox, runCommandCalls } = makeSandbox(over.reconnect ? undefined : undefined);
  const deps: GitSandboxRunDeps = {
    isEnabled: () => true,
    acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
    reconnect: async () => sandbox,
    quota: {
      acquireSlot: () => { slots.acquired += 1; return true; },
      releaseSlot: () => { slots.released += 1; },
    },
    buildEnv: () => ({ NODE_ENV: 'test' }),
    audit: async () => {},
    now: () => NOW,
    resolveGitHubToken: async () => token,
    ...over,
  };
  return { deps, slots, sandbox };
}

// Helper that captures runCommand calls by spying on the sandbox
function makeDepsWithSpy(token: string | null = 'ghp_test_token') {
  const runCommandCalls: Array<Parameters<ExecutableSandbox['runCommand']>[0]> = [];
  const sandbox: ExecutableSandbox = {
    sandboxId: 'sbx-1',
    spriteInstanceId: null,
    runCommand: async (opts): Promise<SandboxRunResult> => {
      runCommandCalls.push(opts);
      return { exitCode: 0, stdout: 'hello', stderr: '' };
    },
    writeFiles: async () => {},
    readFileToBuffer: async () => Buffer.from(''),
    createCheckpoint: async () => {},
  };
  const slots = { acquired: 0, released: 0 };
  const deps: GitSandboxRunDeps = {
    isEnabled: () => true,
    acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
    reconnect: async () => sandbox,
    quota: {
      acquireSlot: () => { slots.acquired += 1; return true; },
      releaseSlot: () => { slots.released += 1; },
    },
    buildEnv: () => ({ NODE_ENV: 'test' }),
    audit: async () => {},
    now: () => NOW,
    resolveGitHubToken: async () => token,
  };
  return { deps, slots, runCommandCalls };
}

describe('runGitInSandbox', () => {
  it('passes cmd and args directly to sandbox.runCommand — no sh -c wrapping', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy();
    await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(runCommandCalls).toHaveLength(1);
    expect(runCommandCalls[0].cmd).toBe('git');
    expect(runCommandCalls[0].args).toEqual(['status']);
  });

  it('given a ctx, should thread agentPageId/conversationId onto the acquireSandbox request', async () => {
    const seen: unknown[] = [];
    const { deps } = makeDeps({
      acquireSandbox: async (input) => {
        seen.push(input);
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    await runGitInSandbox({
      cmd: 'git',
      args: ['status'],
      ctx: makeCtx({ agentPageId: 'agent-1', conversationId: 'c1' }),
      deps,
    });
    expect(seen).toEqual([
      expect.objectContaining({ agentPageId: 'agent-1', conversationId: 'c1' }),
    ]);
  });

  it('injects GH_TOKEN and GITHUB_TOKEN when resolver returns a token', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy('ghp_abc123');
    await runGitInSandbox({ cmd: 'gh', args: ['pr', 'list'], ctx: makeCtx(), deps });
    expect(runCommandCalls[0].env).toMatchObject({
      GH_TOKEN: 'ghp_abc123',
      GITHUB_TOKEN: 'ghp_abc123',
    });
  });

  it('configures a one-shot credential helper for git HTTPS authentication', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy('ghp_abc123');
    await runGitInSandbox({ cmd: 'git', args: ['fetch', 'origin'], ctx: makeCtx(), deps });
    const call = runCommandCalls[0];
    expect(call).toBeDefined();
    if (!call) throw new Error('expected runCommand call');
    const env = call.env;
    expect(env).toBeDefined();
    if (!env) throw new Error('expected runCommand env');
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
    });
    const credentialHelper = env.GIT_CONFIG_VALUE_0;
    expect(credentialHelper).toBeDefined();
    if (!credentialHelper) throw new Error('expected credential helper');
    expect(credentialHelper).toContain('username=x-access-token');
    expect(credentialHelper).toContain('password=$GITHUB_TOKEN');
    expect(credentialHelper).not.toContain('ghp_abc123');
  });

  it('does not include GH_TOKEN or GITHUB_TOKEN when resolver returns null', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy(null);
    await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(runCommandCalls[0].env).not.toHaveProperty('GH_TOKEN');
    expect(runCommandCalls[0].env).not.toHaveProperty('GITHUB_TOKEN');
    expect(runCommandCalls[0].env).not.toHaveProperty('GIT_CONFIG_VALUE_0');
  });

  it('always injects GIT_TERMINAL_PROMPT=0', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy();
    await runGitInSandbox({ cmd: 'git', args: ['fetch'], ctx: makeCtx(), deps });
    expect(runCommandCalls[0].env).toMatchObject({ GIT_TERMINAL_PROMPT: '0' });
  });

  it('always injects GIT_CONFIG_NOSYSTEM=1', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy();
    await runGitInSandbox({ cmd: 'git', args: ['clone', 'https://github.com/a/b'], ctx: makeCtx(), deps });
    expect(runCommandCalls[0].env).toMatchObject({ GIT_CONFIG_NOSYSTEM: '1' });
  });

  it('always injects GH_CONFIG_DIR pointed at the persistent disk, not /tmp', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy();
    await runGitInSandbox({ cmd: 'gh', args: ['auth', 'status'], ctx: makeCtx(), deps });
    expect(runCommandCalls[0].env).toMatchObject({ GH_CONFIG_DIR });
    expect(runCommandCalls[0].env?.GH_CONFIG_DIR).not.toContain('/tmp');
    // Must NOT live under the workspace root — git_clone/git_init default their
    // destination there, and a non-empty /workspace breaks a no-path clone.
    expect(runCommandCalls[0].env?.GH_CONFIG_DIR?.startsWith(`${SANDBOX_ROOT}/`)).toBe(false);
  });

  it('returns success result with stdout, stderr, exitCode, truncated', async () => {
    const { deps } = makeDepsWithSpy();
    const result = await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true, stdout: 'hello', stderr: '', exitCode: 0, truncated: false });
  });

  it('uses the dev profile (persistent, egress-enabled) not the default profile', async () => {
    // The dev profile has timeoutMs=120_000 — verify it's passed to runCommand
    const { deps, runCommandCalls } = makeDepsWithSpy();
    await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(runCommandCalls[0].timeoutMs).toBe(120_000);
  });

  it('given no cwd, should default the working directory to the sandbox root', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy();
    await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(runCommandCalls[0].cwd).toBe(SANDBOX_ROOT);
  });

  it('given a valid relative cwd, should forward the resolved absolute path to runCommand', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy();
    await runGitInSandbox({ cmd: 'git', args: ['status'], cwd: 'myrepo', ctx: makeCtx(), deps });
    expect(runCommandCalls[0].cwd).toBe(`${SANDBOX_ROOT}/myrepo`);
  });

  it('given a cwd that escapes the sandbox root, should deny path_escape before acquiring a slot', async () => {
    const { deps, slots, runCommandCalls } = makeDepsWithSpy();
    const result = await runGitInSandbox({
      cmd: 'git',
      args: ['status'],
      cwd: '../../etc',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(slots.acquired).toBe(0);
    expect(runCommandCalls).toHaveLength(0);
  });

  it('releases the concurrency slot in finally even when sandbox.runCommand throws', async () => {
    const { deps, slots } = makeDepsWithSpy();
    deps.reconnect = async () => ({
      sandboxId: 'sbx-1',
      spriteInstanceId: null,
      runCommand: async () => { throw new Error('run failed'); },
      writeFiles: async () => {},
      readFileToBuffer: async () => null,
      createCheckpoint: async () => {},
    });
    const result = await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false });
    expect(slots.released).toBe(slots.acquired);
  });
});

describe('runGitInSandbox — injection seam (screenOutput, fail-open)', () => {
  it('screens git stdout AND stderr through deps.screenOutput before returning to the model', async () => {
    const { sandbox } = makeSandbox({
      runCommand: async () => ({ exitCode: 0, stdout: 'log out', stderr: 'log err' }),
    });
    const { deps } = makeDeps({
      reconnect: async () => sandbox,
      screenOutput: async (t) => `[SCREENED]${t}`,
    });
    const result = await runGitInSandbox({ cmd: 'git', args: ['log'], ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true });
    if (result.success) {
      expect(result.stdout).toBe('[SCREENED]log out');
      expect(result.stderr).toBe('[SCREENED]log err');
    }
  });

  it('given NO screenOutput hook, git output passes through unchanged (seam disabled)', async () => {
    const { sandbox } = makeSandbox({
      runCommand: async () => ({ exitCode: 0, stdout: 'plain', stderr: '' }),
    });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await runGitInSandbox({ cmd: 'git', args: ['log'], ctx: makeCtx(), deps });
    if (result.success) expect(result.stdout).toBe('plain');
  });
});

describe('buildGitToolEnv (pure)', () => {
  const base = { NODE_ENV: 'test' };

  it('given the tool env, should root GH_CONFIG_DIR at an absolute persistent path (not /tmp)', () => {
    const env = buildGitToolEnv({ baseEnv: base, token: 'ghp_x' });
    assert({
      given: 'a git/gh tool env',
      should: 'root GH_CONFIG_DIR at an absolute, non-ephemeral disk path',
      actual: env.GH_CONFIG_DIR.startsWith('/') && !env.GH_CONFIG_DIR.includes('/tmp'),
      expected: true,
    });
  });

  it('given any token state, should never reference /tmp in any env value', () => {
    const withToken = buildGitToolEnv({ baseEnv: base, token: 'ghp_x' });
    const withoutToken = buildGitToolEnv({ baseEnv: base, token: null });
    const referencesTmp = (env: Record<string, string>) =>
      Object.values(env).some((v) => v.includes('/tmp'));
    assert({
      given: 'the tool env with and without a token',
      should: 'contain no /tmp path in any value',
      actual: referencesTmp(withToken) || referencesTmp(withoutToken),
      expected: false,
    });
  });

  it('given the GH_CONFIG_DIR path, should sit entirely outside the workspace root', () => {
    // git_clone / git_init default their destination to SANDBOX_ROOT itself, so
    // ANY path under /workspace (not just /workspace/repo) would collide: a
    // non-empty /workspace breaks a no-path clone. The config dir must be fully
    // outside the workspace root. (Widen to string — the literal constants are
    // provably disjoint, which would otherwise trip TS's unintentional-compare
    // check.)
    const dir: string = GH_CONFIG_DIR;
    const root: string = SANDBOX_ROOT;
    assert({
      given: 'the persistent gh config dir',
      should: 'be neither the workspace root nor nested under it',
      actual: dir === root || dir.startsWith(`${root}/`),
      expected: false,
    });
  });

  it('given a token, should inject GH_TOKEN, GITHUB_TOKEN and the credential helper', () => {
    const env = buildGitToolEnv({ baseEnv: base, token: 'ghp_abc' });
    assert({
      given: 'a resolved GitHub token',
      should: 'expose both token env vars plus the one-shot credential-helper config',
      actual: {
        GH_TOKEN: env.GH_TOKEN,
        GITHUB_TOKEN: env.GITHUB_TOKEN,
        GIT_CONFIG_COUNT: env.GIT_CONFIG_COUNT,
        GIT_CONFIG_KEY_0: env.GIT_CONFIG_KEY_0,
        hasHelper: typeof env.GIT_CONFIG_VALUE_0 === 'string',
      },
      expected: {
        GH_TOKEN: 'ghp_abc',
        GITHUB_TOKEN: 'ghp_abc',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        hasHelper: true,
      },
    });
  });

  it('given no token, should omit token env vars but keep the pause-proof config dir', () => {
    const env = buildGitToolEnv({ baseEnv: base, token: null });
    assert({
      given: 'a null token',
      should: 'omit token vars yet still root GH_CONFIG_DIR on the persistent disk',
      actual: {
        hasGhToken: 'GH_TOKEN' in env,
        hasGithubToken: 'GITHUB_TOKEN' in env,
        hasHelper: 'GIT_CONFIG_VALUE_0' in env,
        ghConfigDir: env.GH_CONFIG_DIR,
      },
      expected: {
        hasGhToken: false,
        hasGithubToken: false,
        hasHelper: false,
        ghConfigDir: GH_CONFIG_DIR,
      },
    });
  });

  it('given a base env, should preserve base vars and the always-on git safety flags', () => {
    const env = buildGitToolEnv({ baseEnv: base, token: null });
    assert({
      given: 'a base sandbox env',
      should: 'carry base vars through alongside the git safety flags',
      actual: {
        NODE_ENV: env.NODE_ENV,
        GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT,
        GIT_CONFIG_NOSYSTEM: env.GIT_CONFIG_NOSYSTEM,
      },
      expected: { NODE_ENV: 'test', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    });
  });
});

describe('opportunistic storage measurement', () => {
  it('should measure the session AFTER the git command — clone is the biggest writer here', async () => {
    // A session that only ever ran git tools was never measured at all: the bash
    // path fires this seam from its `release`, and the git path has its own
    // acquire/release which did not. So an agent that cloned a large repo and
    // did nothing else billed its empty-disk baseline while the reconcile
    // advanced the watermark over gigabytes of checkout.
    //
    // Ordering asserted, not just the call: measuring before the command records
    // the pre-write footprint and then lets the per-session throttle suppress
    // the real one.
    const order: string[] = [];
    const { deps } = makeDeps({
      reconnect: async () => ({
        sandboxId: 'sbx-1',
        spriteInstanceId: null,
        runCommand: async (): Promise<SandboxRunResult> => {
          order.push('command');
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        },
        writeFiles: async () => {},
        readFileToBuffer: async () => Buffer.from(''),
        createCheckpoint: async () => {},
      }),
      measureStorage: async ({ workspaceId }) => {
        order.push(`measure:${workspaceId}`);
      },
    });

    await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx({ conversationId: 'c1' }), deps });
    await Promise.resolve();

    expect(order).toEqual(['command', 'measure:ws-1']);
  });

  it('given a THROWING measurement, should log it rather than swallow it silently', async () => {
    // "Best-effort" must not mean invisible. If this throws on every git call —
    // a bad exec adapter, a missing `du` — the largest writer in the system
    // stops being measured with no symptom whatsoever, which is exactly the bug
    // the seam was wired to fix, back again and now undetectable.
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const { deps } = makeDeps({
      measureStorage: async () => {
        throw new Error('du: command not found');
      },
      logger: {
        warn: (message: string, meta?: Record<string, unknown>) => {
          warnings.push({ message, meta });
        },
        error: () => {},
      },
    });

    const result = await runGitInSandbox({
      cmd: 'git',
      args: ['status'],
      ctx: makeCtx({ conversationId: 'c1' }),
      deps,
    });

    // The tool result is untouched — a billing observation never fails the op.
    expect(result).toMatchObject({ success: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(warnings).toHaveLength(1);
    expect(warnings[0].meta).toMatchObject({ workspaceId: 'ws-1' });
  });

  it('measures even with NO conversation id — the key is the acquired SESSION, not the conversation', async () => {
    // The old gate keyed on the conversation and silently skipped measurement
    // whenever the two ids diverged (codex review, P1: underbilling). The
    // session id comes from the acquire itself, so it is always present on a
    // successful run.
    const measured: Array<{ workspaceId: string }> = [];
    const { deps } = makeDeps({
      measureStorage: async (input) => {
        measured.push(input as { workspaceId: string });
      },
    });

    await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx({ conversationId: undefined }), deps });
    await Promise.resolve();

    expect(measured).toMatchObject([{ workspaceId: 'ws-1' }]);
  });
});

/**
 * Mirrors `tool-runners.test.ts`'s `makeBilling` — the same fake `billing`
 * deps every other sandbox-op runner's billing tests use.
 */
function makeBilling(over: Partial<NonNullable<SandboxRunDeps['billing']>> = {}): {
  billing: NonNullable<SandboxRunDeps['billing']>;
  resolveChargeCalls: Array<{ driveId: string | null; ownerId: string }>;
  gateCalls: Array<{ charge: ComputeCharge }>;
  trackUsageCalls: Array<{ charge: ComputeCharge; holdId?: string; activeSeconds: number; pageId?: string; driveId?: string; workspaceId?: string }>;
  releaseHoldCalls: string[];
} {
  const resolveChargeCalls: Array<{ driveId: string | null; ownerId: string }> = [];
  const gateCalls: Array<{ charge: ComputeCharge }> = [];
  const trackUsageCalls: Array<{ charge: ComputeCharge; holdId?: string; activeSeconds: number; pageId?: string; driveId?: string; workspaceId?: string }> = [];
  const releaseHoldCalls: string[] = [];
  const billing: NonNullable<SandboxRunDeps['billing']> = {
    resolveCharge: async (input) => {
      resolveChargeCalls.push(input);
      return { kind: 'user', userId: input.ownerId };
    },
    gate: async (input) => {
      gateCalls.push(input);
      return { allowed: true, holdId: 'hold-1' };
    },
    trackUsage: async (input) => {
      trackUsageCalls.push(input);
      return { persisted: true, creditsSettled: true };
    },
    releaseHold: async (holdId) => {
      releaseHoldCalls.push(holdId);
    },
    ...over,
  };
  return { billing, resolveChargeCalls, gateCalls, trackUsageCalls, releaseHoldCalls };
}

/** Mirrors `tool-runners.test.ts`'s `makeBillingSession` fake. */
function makeBillingSession(
  over: Partial<{ workspaceId: string; driveId: string | null; ownerId: string }> = {},
): NonNullable<SandboxRunDeps['resolveBillingSession']> {
  return async (ctx) => ({
    workspaceId: over.workspaceId ?? 'ws-1',
    driveId: over.driveId !== undefined ? over.driveId : (ctx.driveId ?? null),
    ownerId: over.ownerId ?? ctx.tenantId,
  });
}

describe('runGitInSandbox — machine billing (issue #2315: git/gh tools were never gated)', () => {
  it('places a hold BEFORE the sandbox is acquired, keyed to the payer resolved from the SESSION', async () => {
    const { deps, slots } = makeDepsWithSpy();
    const { billing, gateCalls } = makeBilling();
    deps.billing = billing;
    deps.resolveBillingSession = makeBillingSession({ ownerId: 'owner-42' });

    await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });

    expect(gateCalls).toEqual([{ charge: { kind: 'user', userId: 'owner-42' } }]);
    // The gate ran before acquisition — proven by acquisition having happened
    // at all (a denied gate, tested below, never reaches it).
    expect(slots.acquired).toBe(1);
  });

  it('on a successful git run, settles EXACTLY one usage row via trackUsage with the real active-window seconds', async () => {
    let now = NOW.getTime();
    const { sandbox } = makeSandbox({
      runCommand: async () => {
        now += 3000; // the sandbox was "active" for 3s running this git command
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const { deps } = makeDeps({ reconnect: async () => sandbox, now: () => new Date(now) });
    const { billing, trackUsageCalls, releaseHoldCalls } = makeBilling();
    deps.billing = billing;
    deps.resolveBillingSession = makeBillingSession({ ownerId: 'owner-42', driveId: 'd1', workspaceId: 'ws-1' });

    const result = await runGitInSandbox({ cmd: 'git', args: ['clone', 'https://github.com/a/b'], ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: true });
    expect(trackUsageCalls).toEqual([
      { charge: { kind: 'user', userId: 'owner-42' }, holdId: 'hold-1', activeSeconds: 3, pageId: undefined, driveId: 'd1', workspaceId: 'ws-1' },
    ]);
    expect(releaseHoldCalls).toEqual([]);
  });

  it('given the gate denies (insufficient credits), fails credit_exhausted, NEVER acquires a sandbox slot, and NEVER runs the git command — this is the exact gap issue #2315 closes', async () => {
    const { deps, slots, runCommandCalls } = makeDepsWithSpy();
    const { billing } = makeBilling({
      gate: async () => ({ allowed: false, reason: 'insufficient_balance' }),
    });
    deps.billing = billing;
    deps.resolveBillingSession = makeBillingSession();

    const result = await runGitInSandbox({ cmd: 'git', args: ['clone', 'https://github.com/a/b'], ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'credit_exhausted' });
    expect(slots.acquired).toBe(0);
    expect(runCommandCalls).toHaveLength(0);
  });

  it('given a forced execution error, releases the hold and records NO usage row', async () => {
    const { sandbox } = makeSandbox({
      runCommand: async () => {
        throw new Error('sandbox crashed');
      },
    });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const { billing, trackUsageCalls, releaseHoldCalls } = makeBilling();
    deps.billing = billing;
    deps.resolveBillingSession = makeBillingSession();

    const result = await runGitInSandbox({ cmd: 'git', args: ['fetch'], ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'execution_uncertain' });
    expect(trackUsageCalls).toEqual([]);
    expect(releaseHoldCalls).toEqual(['hold-1']);
  });

  it('given NO billing deps at all, runs unmetered exactly as before — an unmetered deployment is unaffected by this wiring', async () => {
    const { deps, runCommandCalls } = makeDepsWithSpy();
    const result = await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true });
    expect(runCommandCalls).toHaveLength(1);
  });
});

describe('runGitInSandbox — a refusal on the person\'s own computer', () => {
  it('keeps the approval challenge, so the agent can ask instead of reading a dead command', async () => {
    const { sandbox } = makeSandbox({
      runCommand: async () => {
        throw new LocalEnvGrantDeniedError('env-1', `${ASK_PENDING_PREFIX}chal-1`);
      },
    });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await runGitInSandbox({ cmd: 'git', args: ['status'], ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'local_approval_required', challengeId: 'chal-1', envId: 'env-1' });
  });
});

describe('runGitInSandbox — a run that is cut off', () => {
  /** A run that takes `seconds` and then fails with `error`. */
  function failingAfter(seconds: number, error: Error, over: Parameters<typeof makeBilling>[0] = {}) {
    let now = NOW.getTime();
    const billed = makeBilling(over);
    const { sandbox } = makeSandbox({
      runCommand: async () => {
        now += seconds * 1000;
        throw error;
      },
    });
    const { deps } = makeDeps({ reconnect: async () => sandbox, now: () => new Date(now) });
    deps.billing = billed.billing;
    deps.resolveBillingSession = makeBillingSession({ ownerId: 'owner-42', driveId: 'd1', workspaceId: 'ws-1' });
    return { ...billed, run: () => runGitInSandbox({ cmd: 'git', args: ['clone', 'https://github.com/a/b'], ctx: makeCtx(), deps }) };
  }

  it.each([
    ['its time limit', new SandboxCommandTimeoutError(120_000, true), 'execution_timeout'],
    ['its output limit', new SandboxOutputLimitError(1024), 'output_limit'],
  ])('at %s, is charged once from its start until the cut, on the hold it already has', async (_limit, error, reason) => {
    const { run, trackUsageCalls, releaseHoldCalls } = failingAfter(120, error);
    expect(await run()).toMatchObject({ success: false, reason });
    expect(trackUsageCalls).toEqual([
      { charge: { kind: 'user', userId: 'owner-42' }, holdId: 'hold-1', activeSeconds: 120, pageId: undefined, driveId: 'd1', workspaceId: 'ws-1' },
    ]);
    expect(releaseHoldCalls).toEqual([]);
  });

  it.each([
    ['whose time ran out before it started', new SandboxCommandTimeoutError(120_000, false), 'execution_timeout'],
    ['whose connection was lost', new Error('socket closed'), 'execution_uncertain'],
  ])('%s, is not charged and its hold is released', async (_what, error, reason) => {
    const { run, trackUsageCalls, releaseHoldCalls } = failingAfter(120, error);
    expect(await run()).toMatchObject({ success: false, reason });
    expect(trackUsageCalls).toEqual([]);
    expect(releaseHoldCalls).toEqual(['hold-1']);
  });

  it('refused because too many runs are open, says that and not that credits are missing', async () => {
    const { run } = failingAfter(0, new Error('never runs'), { gate: async () => ({ allowed: false, reason: 'too_many_in_flight' }) });
    expect(await run()).toMatchObject({ success: false, reason: 'concurrency_limit', error: TOO_MANY_RUNS_MESSAGE });
  });
});
