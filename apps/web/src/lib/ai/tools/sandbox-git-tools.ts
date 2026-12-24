/**
 * Agent git/GitHub tools: 56 of them, of two kinds (#3320).
 *
 *   - WORKING-TREE tools (every git_*, gh_pr_create, gh_pr_checkout) run `git` or
 *     `gh` on a machine: the environment the call names, else the conversation's
 *     own. They resolve and gate it exactly as bash does.
 *   - API-ONLY tools (every other gh_*) call GitHub from the server. They resolve
 *     no machine, so they work while the conversation's own sandbox is
 *     unavailable, behind the same access checks (`gateApi`) and the same
 *     connected account.
 *
 * Pure factory — no DB imports, no Sprites SDK. Production wiring lives in
 * `sandbox-git-tools-runtime.ts`. Tools are declarative data rows in
 * `sandbox-git/tools/*` (pure core: refspec/push-guard, validators, arg builders,
 * per-subcommand command specs; `sandbox-git/api/*` for the API operations). One
 * generator (`sandbox-git/generate-tools.ts`) turns rows into AI-SDK tool()
 * objects, wiring each row's validator once into both the zod schema and the
 * execute path. This shell only builds the effect seams and injects them.
 *
 * A working-tree tool's execute: validate, build argv, resolve the environment
 * and run the gate on its payer, pre-check the GitHub token for remote commands
 * (fails fast, no quota), then `runGitInSandbox` with cmd + args[].
 *
 * Security: cmd is always a literal ('git' or 'gh'). Args are string[]. No
 * shell interpolation is possible. Token is injected per-command by the
 * runner, never persisted.
 */

import type { Tool } from 'ai';
import type { GitSandboxRunDeps } from '@pagespace/lib/services/sandbox/git-tool-runners';
import { runGitInSandbox } from '@pagespace/lib/services/sandbox/git-tool-runners';
import { nameEnvironmentOnResult, type SandboxActorContext } from '@pagespace/lib/services/sandbox/tool-runners';
import type { SandboxToolGateResult } from '@pagespace/lib/services/sandbox/tool-gate';
import { SANDBOX_MAX_OUTPUT_BYTES } from '@pagespace/lib/services/sandbox/execution-policy';
import { truncateToBytes } from '@pagespace/lib/services/sandbox/output-limit';
import type { ResolveEnvironmentTarget, ResolveSandboxContext, SandboxGate } from './sandbox-tools';
import type { ToolExecutionContext } from '../core/types';
import {
  generateSandboxGitTools,
  deriveToolNames,
  type GeneratorSeams,
  type OpenResult,
} from './sandbox-git/generate-tools';
import { SANDBOX_GIT_TOOL_ROWS } from './sandbox-git/tools/registry';
import type { ApiToolRow } from './sandbox-git/tools/types';
import { createGitHubClient, GitHubApiError, type GitHubClient } from './sandbox-git/api/github-client';
import { toolActor } from './tool-actor';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

// Tool names consumed by tool-filtering.ts to detect whether the sandbox git/gh
// toolkit is active. DERIVED from the tool rows — never hand-maintained — so a
// new row cannot drift from this export. Sync-checked against the factory's
// return keys in this file's own test suite.
export const SANDBOX_GIT_TOOL_NAMES: readonly string[] = deriveToolNames(SANDBOX_GIT_TOOL_ROWS);

export interface GitSandboxToolsDeps {
  /** The run deps, bound to the actor the gate authorized (provisioning re-checks code execution as them). */
  gitRunDeps: (actor: AccessActor) => GitSandboxRunDeps;
  resolveContext: ResolveSandboxContext;
  /** Which machine a working-tree tool runs on. The same resolver bash uses. */
  resolveEnvironment: ResolveEnvironmentTarget;
  gate: SandboxGate;
  /** The gate for an API-only tool: every access check of `gate`, with no machine to ask about. */
  gateApi: SandboxGate;
  createGitHubClient?: (token: string) => GitHubClient;
}

function readContext(options: unknown): ToolExecutionContext | undefined {
  return (options as { experimental_context?: ToolExecutionContext })?.experimental_context;
}

const NO_CONNECTION_ERROR = {
  success: false as const,
  error:
    'No GitHub connection found. Connect your GitHub account in Settings → Integrations to use remote git operations.',
  reason: 'error' as const,
};

function gateDenial({ error, retryAfter }: Extract<SandboxToolGateResult, { ok: false }>) {
  return { success: false as const, error, ...(retryAfter ? { retryAfter } : {}) };
}

export function createSandboxGitTools({
  gitRunDeps,
  resolveContext,
  resolveEnvironment,
  gate,
  gateApi,
  createGitHubClient: connect = createGitHubClient,
}: GitSandboxToolsDeps): Record<string, Tool> {
  const resolveActor = async (options: unknown): Promise<OpenResult> => {
    const rawContext = readContext(options);
    const ctx = await resolveContext(rawContext);
    if ('error' in ctx) return { ok: false, error: { success: false, ...ctx } };
    if (!rawContext) return { ok: false, error: { success: false, error: 'User authentication required' } };
    return { ok: true, userId: ctx.userId, ctx, actor: toolActor(rawContext) };
  };

  /**
   * Resolve the machine and run the gate on ITS payer, as bash's `openAt` does
   * (sandbox-tools.ts): the environment decides who pays and who may run there,
   * never the conversation that names it.
   */
  const open: GeneratorSeams['open'] = async (environmentId, options) => {
    const caller = await resolveActor(options);
    if (!caller.ok) return caller;
    const { conversationId } = caller.ctx;
    const resolved = await resolveEnvironment({ ctx: caller.ctx, actor: caller.actor, environmentId: environmentId ?? conversationId });
    if (!resolved.ok) {
      const { error, reason } = resolved;
      return { ok: false, error: { success: false, error, ...(reason && { reason, recovery: { kind: 'conversation', conversationId } }) } };
    }
    const { gateDriveId, ...payer } = resolved.payer;
    const ctx: SandboxActorContext = { ...caller.ctx, homeEnvId: undefined, ...payer, environment: resolved.target };
    const decision = await gate({ ...ctx, driveId: gateDriveId }, caller.actor);
    if (!decision.ok) return { ok: false, error: nameEnvironmentOnResult(resolved.target, gateDenial(decision)) };
    return { ...caller, ctx };
  };

  /** Every result says which machine it came from. */
  const named = <T extends object>(ctx: SandboxActorContext, result: T) =>
    ctx.environment ? nameEnvironmentOnResult(ctx.environment, result) : result;

  /** Direct-exec seam for local git commands (no token needed). */
  const git: GeneratorSeams['git'] = async (cmd, args, { ctx, actor }, cwd) =>
    named(ctx, await runGitInSandbox({ cmd, args, cwd, ctx, deps: gitRunDeps(actor) }));

  /**
   * For remote git and working-tree gh tools: pre-checks the GitHub token before opening a
   * sandbox. Passes the already-resolved token to `runGitInSandbox` to avoid a second DB fetch.
   */
  const withToken: GeneratorSeams['withToken'] = async (environmentId, options, run) => {
    const opened = await open(environmentId, options);
    if (!opened.ok) return opened.error;
    const token = await gitRunDeps(opened.actor).resolveGitHubToken(opened.userId);
    if (!token) return NO_CONNECTION_ERROR;
    return run({ ctx: opened.ctx, actor: opened.actor }, token);
  };

  /** Remote-exec seam: passes the pre-resolved token to skip the second DB lookup. */
  const gitR: GeneratorSeams['gitR'] = async (cmd, args, { ctx, actor }, token, cwd) =>
    named(ctx, await runGitInSandbox({ cmd, args, cwd, ctx, deps: gitRunDeps(actor), preResolvedToken: token }));

  /**
   * API-only seam. No environment is resolved, no slot taken and no machine
   * billed. What GitHub sends back is untrusted text, so it is screened, capped
   * and audited as command output is.
   */
  const api: GeneratorSeams['api'] = async (row, input, options) => {
    const caller = await resolveActor(options);
    if (!caller.ok) return caller.error;
    const { ctx, actor, userId } = caller;
    const decision = await gateApi(ctx, actor);
    if (!decision.ok) return gateDenial(decision);
    const deps = gitRunDeps(actor);
    const token = await deps.resolveGitHubToken(userId);
    if (!token) return NO_CONNECTION_ERROR;

    const screen = async (text: string) => (deps.screenOutput ? deps.screenOutput(text) : text);
    const startedAt = deps.now().getTime();
    try {
      const output = await row.run(connect(token), input);
      await auditApiCall(deps, ctx, row, input, 0, startedAt);
      const stdout = truncateToBytes({ text: await screen(output.stdout), maxBytes: SANDBOX_MAX_OUTPUT_BYTES });
      return { success: true, stdout: stdout.text, stderr: '', exitCode: 0, truncated: stdout.truncated || output.truncated === true };
    } catch (error) {
      await auditApiCall(deps, ctx, row, input, 1, startedAt);
      if (!(error instanceof GitHubApiError)) throw error;
      return { success: false, error: await screen(error.message), reason: 'github_error', ...(error.status !== null && { status: error.status }) };
    }
  };

  const seams: GeneratorSeams = { open, git, withToken, gitR, api };
  return generateSandboxGitTools(SANDBOX_GIT_TOOL_ROWS, seams);
}

/** The same forensic record a sandbox run leaves (the writer redacts and caps it). It must never break the call. */
async function auditApiCall(
  deps: GitSandboxRunDeps,
  ctx: SandboxActorContext,
  row: ApiToolRow,
  input: unknown,
  exitCode: number,
  startedAt: number,
): Promise<void> {
  const now = deps.now();
  try {
    await deps.audit({
      userId: ctx.userId,
      actorEmail: ctx.actorEmail,
      actorDisplayName: ctx.actorDisplayName,
      driveId: ctx.driveId ?? null,
      conversationId: ctx.conversationId,
      requestOrigin: ctx.requestOrigin,
      agentPageId: ctx.agentPageId,
      aiProvider: ctx.aiProvider,
      aiModel: ctx.aiModel,
      timestamp: now,
      code: `${row.key} ${JSON.stringify(input)}`,
      exitCode,
      durationMs: now.getTime() - startedAt,
    });
  } catch {
    // Fire-and-forget.
  }
}
