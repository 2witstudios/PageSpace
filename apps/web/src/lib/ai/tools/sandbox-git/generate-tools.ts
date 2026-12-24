/**
 * The single generator that turns declarative tool rows (tools/*.ts) into
 * AI-SDK tool() objects. This is now the ONE place that could violate the exec
 * contract, so it is exhaustively branch-tested (core/__tests__/generate-tools.test.ts):
 *   - cmd is always the row's literal 'git' | 'gh'
 *   - args are always the pure buildArgs string[] (nothing shell-interpolated)
 *   - open / withToken are the only effect seams; the seam is chosen by exec kind
 *   - an API-only row (exec 'api') reaches GitHub through `api` alone, never a machine
 *   - each row's validator runs in BOTH the schema (superRefine) and execute
 */
import { tool, type Tool } from 'ai';
import { z } from 'zod';
import type { AssistantDefaultRecoveryMetadata } from '@pagespace/lib/drive-envs/env-contract';
import type { ApiToolRow, GitToolRow } from './tools/types';
import { environmentIdField } from './tools/fields';
import type { SandboxActorContext } from '@pagespace/lib/services/sandbox/tool-runners';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

export type OpenResult =
  | { ok: true; userId: string; ctx: SandboxActorContext; actor: AccessActor }
  | { ok: false; error: { success: false; error: string; retryAfter?: number } & Partial<AssistantDefaultRecoveryMetadata> };

/** An opened sandbox context and the actor its gate authorized: the run is provisioned as that same actor. */
export interface GatedSandbox {
  ctx: SandboxActorContext;
  actor: AccessActor;
}

/**
 * The effect seams the generator injects. Built inside createSandboxGitTools so
 * they close over the factory deps; rows themselves stay pure data.
 */
export interface GeneratorSeams {
  /** Resolve and gate the machine a working-tree tool runs on: the named environment, else the conversation's own. */
  open: (environmentId: string | undefined, options: unknown) => Promise<OpenResult>;
  git: (cmd: 'git' | 'gh', args: string[], gated: GatedSandbox, cwd?: string) => Promise<unknown>;
  withToken: (
    environmentId: string | undefined,
    options: unknown,
    run: (gated: GatedSandbox, token: string) => Promise<unknown>,
  ) => Promise<unknown>;
  gitR: (
    cmd: 'git' | 'gh',
    args: string[],
    gated: GatedSandbox,
    token: string,
    cwd?: string,
  ) => Promise<unknown>;
  /** Run an API-only tool. It resolves no machine. */
  api: (row: ApiToolRow, input: unknown, options: unknown) => Promise<unknown>;
}

/** SANDBOX_GIT_TOOL_NAMES is derived from the rows — never hand-maintained. */
export function deriveToolNames(rows: readonly GitToolRow[]): string[] {
  return rows.map((r) => r.key);
}

/** Where a working-tree tool runs: the two fields such rows share. */
function placeOf(input: unknown): { cwd?: string; environmentId?: string } {
  return (input ?? {}) as { cwd?: string; environmentId?: string };
}

export function generateSandboxGitTools(
  rows: readonly GitToolRow[],
  seams: GeneratorSeams,
): Record<string, Tool> {
  const out: Record<string, Tool> = {};

  for (const row of rows) {
    const validate = row.validate;

    // Wire the validator ONCE into the schema — the same function object runs in
    // execute below, so the schema and the defense-in-depth check can never drift.
    const schema = row.exec === 'api' ? row.schema : row.schema.extend({ environmentId: environmentIdField });
    const inputSchema = validate
      ? schema.superRefine((val: unknown, ctx: z.RefinementCtx) => {
          const result = validate(val);
          if (!result.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
        })
      : schema;

    const execute = async (input: unknown, options: unknown) => {
      // 1. Pure precondition check BEFORE any sandbox is touched (fail-fast, no quota).
      if (validate) {
        const result = validate(input);
        if (!result.ok) return { success: false as const, error: result.error };
      }
      if (row.exec === 'api') return seams.api(row, input, options);
      // 2. Pure argv build — a path_escape denial is data, not an effect.
      const built = row.buildArgs(input);
      if ('error' in built) {
        return built.reason !== undefined
          ? { success: false as const, error: built.error, reason: built.reason }
          : { success: false as const, error: built.error };
      }
      // 3. Effect seam, chosen by exec kind. cmd is the row's literal; args string[].
      //    An explicit `cwd` still wins; absent one, the command runs at the
      //    sandbox root.
      const { cwd, environmentId } = placeOf(input);
      if (row.exec === 'local') {
        const opened = await seams.open(environmentId, options);
        if (!opened.ok) return opened.error;
        return seams.git(row.cmd, built.args, { ctx: opened.ctx, actor: opened.actor }, cwd);
      }
      return seams.withToken(environmentId, options, (gated, token) =>
        seams.gitR(row.cmd, built.args, gated, token, cwd),
      );
    };

    out[row.key] = tool({
      description: row.description,
      inputSchema: inputSchema as z.ZodTypeAny,
      execute,
    });
  }

  return out;
}
