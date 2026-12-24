import { ASSISTANT_DEFAULT_UNAVAILABLE, driveEnvNameSchema, MAX_DRIVE_ENV_NAME_LENGTH, type AssistantDefaultRecoveryMetadata } from '@pagespace/lib/drive-envs/env-contract';
/**
 * Agent code-execution tools: `list_environments`, `create_environment`,
 * `bash`, `writeFile`, `readFile`, `editFile`.
 *
 * These are the thin AI SDK `tool()` wrappers over an ADDRESSED sandbox. Every
 * execution tool takes a MANDATORY, OPAQUE `environmentId`, and
 * `list_environments` is the only place one comes from.
 *
 * **This is not the predecessor's free addressing, and it is not the July
 * `target` either.** `switch_machine` / `list_machines` /
 * `resolveActiveMachine`, the MachineRef helpers and the node-target machinery
 * stay deleted: there is no mutable "active machine", no cwd binding, and no
 * way to describe an environment rather than name it. In July an OPTIONAL
 * free-text `target` was added to these same tools and removed two days later
 * (`cf576fbc1`) because the model habitually invented a plausible value
 * (`target: { branch: "main" }`) and every such call was refused. The shape
 * that survives both lessons is: ONE opaque id per call, copied from a
 * discovery list, where a guess simply does not exist and fails closed, and
 * where OMISSION is a schema error rather than a silent fallback to the
 * conversation's own sandbox.
 *
 * The conversation's own sandbox is addressed by the conversation's own id —
 * `ctx.conversationId`, the address the runtime already resolves a session
 * through (contract.ts invariant 1) — and is listed like any other row, so
 * there is no implicit path a model can take while believing it is somewhere
 * else. The injected `acquireSandbox` (sandbox-tools-runtime.ts) resolves that
 * address to a session and lazily ensures its sandbox on the first
 * sandbox-touching call. Every call runs at the sandbox root unless the caller
 * says otherwise.
 *
 * Each `execute` reads the chat context, resolves the actor, runs the
 * call-time gate, and delegates to the corresponding `@pagespace/lib` runner —
 * where the entire safety layer (kill-switch, command/path policy, quota,
 * authz, lifecycle, truncation, audit) lives. This file is deliberately small:
 * schema + context resolution + gate + delegation.
 *
 * This module is the provider-agnostic FACTORY only. It imports no DB and no
 * backing-provider SDK, so it is unit-tested directly with injected fakes. The
 * production wiring lives in `sandbox-tools-runtime.ts`.
 */

import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { nameEnvironmentOnResult, type SandboxEnvironmentTarget } from '@pagespace/lib/services/sandbox/tool-runners';
import {
  runBashInSandbox,
  writeSandboxFile,
  readSandboxFile,
  editSandboxFile,
  MAX_WRITE_BYTES,
  type SandboxActorContext,
  type SandboxRunDeps,
} from '@pagespace/lib/services/sandbox/tool-runners';
import { MAX_COMMAND_BYTES } from '@pagespace/lib/services/sandbox/command-policy';
import {
  buildEnvironmentDirectory,
  environmentIdSchema,
  type EnvironmentDirectory,
} from '@pagespace/lib/services/sandbox/environment-directory';
import { DEFAULT_READ_LINES } from '@pagespace/lib/services/sandbox/execution-policy';
import type { SandboxToolGateResult } from '@pagespace/lib/services/sandbox/tool-gate';
import type { ToolExecutionContext } from '../core/types';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { RELAY_ADMISSION_MESSAGES, RELAY_MAX_DECLARED_ACCOUNTS } from '@pagespace/lib/agent-accounts/script-relay/decide-relay-admission';
import { RELAY_ACCOUNTS_URL_ENV } from '@pagespace/lib/agent-accounts/script-relay/guest-stub';
import type { BashAccountRelay } from '@pagespace/lib/services/sandbox/tool-runners';
import type { ResolveAccountRelay } from '@/lib/agent-accounts/account-relay';
import { toolActor } from './tool-actor';

export const MAX_PATH_LENGTH = 1024;

const ENVIRONMENT_ADDRESS =
  "Omit environmentId to use this conversation's current machine. An explicit id must be copied EXACTLY from the output of list_environments, never constructed, guessed or described. ";

const environmentIdField = environmentIdSchema.optional().describe(
  "Omit to use this conversation's current machine. For an explicit target, copy the opaque id from list_environments.",
);

export const bashInputSchema = z
  .object({
    environmentId: environmentIdField,
    command: z
      .string()
      .min(1, 'command is required')
      .max(MAX_COMMAND_BYTES, 'command is too large'),
    cwd: z.string().max(MAX_PATH_LENGTH).optional(),
    // Opt-in override for long-running commands (e.g. `bun install`), clamped
    // to SANDBOX_MAX_TIMEOUT_MS by the runner. Omit for the default (120s).
    timeoutMs: z.number().int().positive().optional(),
    accounts: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(RELAY_MAX_DECLARED_ACCOUNTS)
      .optional()
      .describe(
        `Account ids (from list_accounts) this command's scripts may call through ${RELAY_ACCOUNTS_URL_ENV}. Omit when the command calls no account.`,
      ),
  })
  .strict();

export const writeFileInputSchema = z
  .object({
    environmentId: environmentIdField,
    path: z.string().min(1, 'path is required').max(MAX_PATH_LENGTH),
    content: z.string().max(MAX_WRITE_BYTES, 'content is too large'),
  })
  .strict();

export const readFileInputSchema = z
  .object({
    environmentId: environmentIdField,
    path: z.string().min(1, 'path is required').max(MAX_PATH_LENGTH),
    // Line-addressed paging. A file longer than the default window is not an
    // error and not a dead end: the result says how many lines exist and which
    // offset returns the next page.
    offset: z
      .number()
      .int()
      .optional()
      .describe('1-based first line to return. Omit to start at the beginning. Zero or negative is clamped to 1.'),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(`How many lines to return. Omit for the default ${DEFAULT_READ_LINES}.`),
  })
  .strict();

export const editFileInputSchema = z
  .object({
    environmentId: environmentIdField,
    path: z.string().min(1, 'path is required').max(MAX_PATH_LENGTH),
    oldString: z.string().min(1, 'oldString is required'),
    newString: z.string(),
    replaceAll: z.boolean().optional(),
  })
  .strict();

export const createEnvironmentInputSchema = z
  .object({
    name: driveEnvNameSchema.describe(
      `The environment's name, unique in its drive (1-${MAX_DRIVE_ENV_NAME_LENGTH} characters), e.g. "staging".`,
    ),
    driveId: z
      .string()
      .min(1)
      .optional()
      .describe("The drive that owns it, copied from list_drives. Omit for the person's Home drive."),
  })
  .strict();

/** Resolves the actor context for a turn, or an error to surface to the model. */
export type ResolveSandboxContext = (
  context: ToolExecutionContext | undefined,
) => Promise<SandboxActorContext | ({ error: string } & Partial<AssistantDefaultRecoveryMetadata>)>;

/**
 * The call-time authz/quota gate, bound to the resolved actor context. Denies
 * on the kill-switch, `canRunCode` (app admin + CODE_EXECUTION), and the
 * concurrency preflight — the derived sandbox capability, no stored toggle.
 */
/** `actor`: who drives the call (the tool context's actor) — code execution in a drive is asked of their credential. */
export type SandboxGate = (ctx: SandboxActorContext, actor: AccessActor) => Promise<SandboxToolGateResult>;

/**
 * The persistent environments this actor may reach — already filtered by the
 * store for BOTH conditions (they own the machine, and it is visible to the
 * global assistant). The factory never filters; it only shapes.
 */
export type ListReachableEnvironments = (
  ctx: SandboxActorContext,
  actor: AccessActor,
) => Promise<readonly { id: string; label: string; substrate: 'sprite' | 'local'; driveId: string }[]>;

/**
 * Resolve the effective `environmentId` into the server's own record of WHERE
 * this call goes, or refuse (leaf C).
 *
 * The refusal is ONE sentence for every reason — no such environment, not the
 * caller's, not visible — because telling the caller which of those applies is
 * itself a probe. It names `list_environments`, because a model that has just
 * been refused an id has to be told where a real one comes from.
 */
export type ResolveEnvironmentTarget = (input: {
  ctx: SandboxActorContext;
  /** Who drives the call; reaching a cloud env is asked of their credential. */
  actor: AccessActor;
  environmentId: string;
}) => Promise<{ ok: true; target: SandboxEnvironmentTarget; payer: SandboxPayerCoordinates } | { ok: false; error: string; reason?: typeof ASSISTANT_DEFAULT_UNAVAILABLE }>;

/**
 * WHO PAYS for this call, resolved from the TARGET rather than from the
 * conversation (leaf D).
 *
 * A named environment is billed and authorized against its own drive, so
 * acting on a drive environment bills that drive's owner exactly as it does
 * when a session is spawned into it from the sidebar — the conversation that
 * happens to be driving it does not change who pays, and must not change who
 * is entitled to run. The gate therefore runs on THESE coordinates, not on the
 * conversation's; resolving them is the runtime's job, because that is where
 * the database is.
 */
export interface SandboxPayerCoordinates {
  /** The payer's drive; absent for a driveless target (a global conversation's own sandbox). */
  readonly driveId?: string;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly tier: SandboxActorContext['tier'];
  /** `SandboxActorContext.homeEnvId` for THIS target; absent means the target is not the payer's Home env. */
  readonly homeEnvId?: string;
  /**
   * The drive to authorize the actor's own EDIT ACCESS against — `canRunCode`'s
   * drive-role leg. Absent means that leg does not apply, and only the kill
   * switch and the PAYER's tier leg do.
   *
   * **It is absent for exactly one case, and the case is the point.** A LOCAL
   * environment is one person's own computer: the entitlement is machine
   * OWNERSHIP, already proved by `decideEnvReach` here and re-proved by
   * `decideBind`'s owner-only `bind_policy` at bind ([D-6], which says in so
   * many words that a drive role never grants Bind). Authorizing it against the
   * env's drive as well meant the machine the discovery list deliberately still
   * shows after its owner leaves that drive — *it is their computer* — refused
   * on every call (Codex P2, #2616): `getUserDrivePermissions(...).hasAccess`
   * is false, so `canRunCode` denied `no_drive_access`.
   *
   * `driveId` above is unaffected and stays the env's drive: it is the BILLING
   * and tenant coordinate, and a drive environment is still paid for by that
   * drive's owner. This field separates "who pays" from "who must be a member",
   * which `canRunCode` already keeps as two legs — nothing here bypasses the
   * kill switch or the tier leg.
   */
  readonly gateDriveId?: string;
}

/**
 * Creates a persistent CLOUD environment. The implementation owns every
 * decision (drive owner/admin, plan allowance, org policy). A local one is
 * never created here: its one-time enrollment code must not enter a transcript.
 */
export type CreateEnvironment = (input: {
  context: ToolExecutionContext;
  name: string;
  driveId: string | undefined;
}) => Promise<
  | { ok: true; environment: { id: string; label: string; substrate: 'sprite'; driveId: string } }
  | { ok: false; reason: string; error: string }
>;

export interface SandboxToolsDeps {
  /** The run deps, bound to the actor the gate authorized (provisioning re-checks code execution as them). */
  runDeps: (actor: AccessActor) => SandboxRunDeps;
  resolveContext: ResolveSandboxContext;
  gate: SandboxGate;
  listEnvironments: ListReachableEnvironments;
  resolveEnvironment: ResolveEnvironmentTarget;
  /**
   * The gate for DISCOVERY, which is a different question from the gate for
   * running.
   *
   * `list_environments` runs no code, so gating it on the CONVERSATION's payer
   * is not a safety property — it is a contradiction. `canRunCode`'s own
   * docblock says the tier leg keys on the PAYER precisely so "a free-tier
   * member of a Pro-owned drive is still eligible", and `openAt` switches to
   * the ENVIRONMENT's payer for exactly that reason. Discovery gated on the
   * conversation was the one place that disagreed: a free-tier person who owns
   * a visible machine in a Pro-owned drive could never obtain the id of the
   * environment that would then have authorized their run (Codex P1, #2616).
   *
   * So this asks the honest question — may this actor run ANYWHERE they can
   * reach? — while staying behind the kill switch, which is never a UX
   * concern. It is never the security boundary: the id it hands back is
   * useless without `openAt`'s full gate on the target's own payer.
   */
  gateDiscovery: SandboxGate;
  /**
   * Admits a `bash` call that names accounts (ADR 0012). Absent = this build
   * has no account relay, and such a call is refused, never run without it.
   */
  resolveAccountRelay?: ResolveAccountRelay;
  /** Backs `create_environment`. Absent = this build cannot create one, and the call is refused. */
  createEnvironment?: CreateEnvironment;
}

function readContext(options: unknown): ToolExecutionContext | undefined {
  return (options as { experimental_context?: ToolExecutionContext })?.experimental_context;
}

// Translate a gate denial into the tool-facing error object (mirrors the
// runners' `{ success: false, error }` shape and carries any retry hint).
function gateDenial(
  denied: Extract<SandboxToolGateResult, { ok: false }>,
): { success: false; error: string; retryAfter?: number } {
  return {
    success: false,
    error: denied.error,
    ...(denied.retryAfter ? { retryAfter: denied.retryAfter } : {}),
  };
}

/**
 * The core sandbox tool names, exported for the per-agent `sandboxEnabled`
 * gate (tool-filtering.ts) — the return type of `createSandboxTools` below is
 * the source of truth, and this list's own test pins the two never drift.
 */
/** The discovery tool's name, so every other reference to it is this constant rather than a literal. */
export const LIST_ENVIRONMENTS_TOOL_NAME = 'list_environments';

/**
 * The four addressed execution tools accept an optional
 * `environmentId`. Distinct from the core set below, which also holds the
 * discovery tool they get that id from: the system prompt's addressing bullet
 * must name these and only these, because the git/gh toolkit and the shell
 * family take no addressing field at all.
 */
export const ADDRESSED_SANDBOX_TOOL_NAMES: readonly string[] = ['bash', 'writeFile', 'readFile', 'editFile'];

// A LITERAL on purpose: apps/web/scripts/build-tool-metadata.ts parses this
// declaration as JSON to build Imago's tool filter. It is the discovery tool
// (LIST_ENVIRONMENTS_TOOL_NAME), create_environment, then ADDRESSED_SANDBOX_TOOL_NAMES; the
// sandbox-tools suite pins that it stays exactly that.
export const SANDBOX_CORE_TOOL_NAMES: readonly string[] = ['list_environments', 'create_environment', 'bash', 'writeFile', 'readFile', 'editFile'];

export function createSandboxTools({ runDeps, resolveContext, gate, gateDiscovery, listEnvironments, resolveEnvironment, resolveAccountRelay, createEnvironment }: SandboxToolsDeps): {
  list_environments: Tool;
  create_environment: Tool;
  bash: Tool;
  writeFile: Tool;
  readFile: Tool;
  editFile: Tool;
} {
  // Resolve the actor, then run the call-time gate (kill-switch + canRunCode +
  // quota) BEFORE delegating to the runner — a denial returns a safe error and
  // never reaches provisioning. The runner re-enforces every check; this is the
  // defence-in-depth chokepoint at the tool boundary. The session sandbox needs
  // no resolution step: the ctx's conversationId IS its address, and the
  // injected acquireSandbox does the rest lazily.
  const resolveActor = async (
    options: unknown,
  ): Promise<
    | { ok: true; ctx: SandboxActorContext; actor: AccessActor }
    | { ok: false; error: { success: false; error: string; retryAfter?: number } & Partial<AssistantDefaultRecoveryMetadata> }
  > => {
    const rawContext = readContext(options);
    const ctx = await resolveContext(rawContext);
    if ('error' in ctx) return { ok: false, error: { success: false, ...ctx } };
    if (!rawContext) return { ok: false, error: { success: false, error: 'User authentication required' } };
    return { ok: true, ctx, actor: toolActor(rawContext) };
  };

  // DISCOVERY's open: the actor, then the discovery gate — which asks whether
  // they may run ANYWHERE they can reach, not whether they may run in this
  // conversation's own sandbox. See `gateDiscovery`.
  const openForDiscovery = async (
    options: unknown,
  ): Promise<
    | { ok: true; ctx: SandboxActorContext; actor: AccessActor }
    | { ok: false; error: { success: false; error: string; retryAfter?: number } & Partial<AssistantDefaultRecoveryMetadata> }
  > => {
    const actor = await resolveActor(options);
    if (!actor.ok) return actor;
    const decision = await gateDiscovery(actor.ctx, actor.actor);
    if (!decision.ok) return { ok: false, error: gateDenial(decision) };
    return { ok: true, ctx: actor.ctx, actor: actor.actor };
  };

  const openAt = async (
    environmentId: string | undefined,
    options: unknown,
  ): Promise<
    | { ok: true; ctx: SandboxActorContext; actor: AccessActor }
    | { ok: false; error: { success: false; error: string; retryAfter?: number } & Partial<AssistantDefaultRecoveryMetadata> }
  > => {
    const actor = await resolveActor(options);
    if (!actor.ok) return actor;
    const resolved = await resolveEnvironment({
      ctx: actor.ctx,
      actor: actor.actor,
      environmentId: environmentId ?? actor.ctx.conversationId,
    });
    if (!resolved.ok) return {
      ok: false,
      error: {
        success: false, error: resolved.error,
        ...(resolved.reason && {
          reason: resolved.reason,
          recovery: { kind: 'conversation', conversationId: actor.ctx.conversationId },
        }),
      },
    };
    // The gate runs on the TARGET's payer coordinates, not the conversation's.
    // A free-tier person's dashboard conversation acting in a Pro drive's
    // environment is entitled by that drive's owner — the same rule
    // `canRunCode` and billing already apply — and gating on the conversation
    // would refuse a call the payer has already paid for. It narrows as often
    // as it widens: naming an environment never inherits the conversation's
    // entitlement.
    // `gateDriveId` is split OFF rather than spread onto the context: it is an
    // input to the GATE, not a fact about the actor, and a stray undeclared
    // field riding a context this widely passed is a trap for the first person
    // who writes `...ctx`. Nothing spreads it wholesale today; this keeps that
    // true by construction rather than by habit.
    const { gateDriveId, ...payer } = resolved.payer;
    const ctx: SandboxActorContext = { ...actor.ctx, homeEnvId: undefined, ...payer, environment: resolved.target };
    // The gate sees `gateDriveId`, which is the env's drive for everything
    // except a LOCAL environment — where the entitlement is machine ownership
    // and the drive-role leg does not apply. `ctx.driveId` keeps the billing
    // coordinate either way. See `SandboxPayerCoordinates.gateDriveId`.
    const decision = await gate({ ...ctx, driveId: gateDriveId }, actor.actor);
    // A refusal names the environment that refused (leaf E), so a wrong target
    // reads as a wrong target rather than as a broken tool. Only AFTER
    // resolution: a refusal that never resolved an environment has none to
    // name, and naming one would be inventing it.
    if (!decision.ok) return { ok: false, error: nameEnvironmentOnResult(resolved.target, gateDenial(decision)) };
    return { ok: true, ctx, actor: actor.actor };
  };

  // Every result — a run's and a refusal's alike — says where it happened,
  // from the SERVER's resolved target and never from the model's input. One
  // place, so no runner can be added later that forgets.
  const named = <T extends object>(ctx: SandboxActorContext, result: T) =>
    ctx.environment ? nameEnvironmentOnResult(ctx.environment, result) : result;

  return {
    list_environments: tool({
      description:
        'List the environments you can run in, and the id of each. ' +
        'Call this to choose an alternate machine, or again if an explicit environment id is refused. ' +
        'Omit the id to use the conversation’s machine. For an alternate machine, copy an id from the output exactly. ' +
        'Never construct, guess, shorten or infer an environment id, and never reuse one from an earlier conversation — an id that did not come from this list does not exist and the call will be refused. ' +
        'Use the label, not the id, when you talk to the person about where something ran.',
      inputSchema: z.object({}).strict(),
      execute: async (_input, options): Promise<EnvironmentDirectory | { success: false; error: string; retryAfter?: number }> => {
        const opened = await openForDiscovery(options);
        if (!opened.ok) return opened.error;
        const [own, environments] = await Promise.all([
          resolveEnvironment({ ctx: opened.ctx, actor: opened.actor, environmentId: opened.ctx.conversationId }),
          listEnvironments(opened.ctx, opened.actor),
        ]);
        // The conversation's own sandbox is addressed by the conversation's own
        // id — the address the runtime already resolves a session through.
        return buildEnvironmentDirectory({
          conversation: { id: opened.ctx.conversationId, driveId: opened.ctx.driveId ?? null },
          // The session's own environment, so the own row says it runs THERE
          // (a local env: the person's computer) rather than in a cloud sandbox.
          sessionEnvironment: own.ok && own.target.preferredEnvironmentId && own.target.substrate
            ? { envId: own.target.preferredEnvironmentId, name: own.target.label, substrate: own.target.substrate,
                machineLabel: own.target.substrate === 'local' ? own.target.label : null }
            : own.ok ? opened.ctx.sessionEnvironment ?? null : null,
          ownAvailable: own.ok,
          environments,
        });
      },
    }),

    create_environment: tool({
      description:
        'Create a new persistent cloud environment: a named machine in a drive whose files survive between sessions. ' +
        'Use it when the person asks for a new environment. It counts toward the plan of the drive\'s owner, so do not create one just to run a command: the conversation already has a machine. ' +
        'Requires being an owner or admin of the drive. Returns the id to pass as environmentId; the machine starts on first use. ' +
        "It cannot connect the person's own computer; they do that from New environment in the sidebar.",
      inputSchema: createEnvironmentInputSchema,
      execute: async ({ name, driveId }, options) => {
        const opened = await openForDiscovery(options);
        if (!opened.ok) return opened.error;
        // Only the person's assistant can reach a persistent environment, so a page agent could never use what it made.
        if (opened.ctx.conversationKind !== 'global') {
          return { success: false, reason: 'assistant_only', error: "Only the person's own assistant can create environments. They can create one from New environment in the sidebar." };
        }
        const context = readContext(options);
        if (!createEnvironment || !context) {
          return { success: false, reason: 'unavailable', error: 'Creating environments is not available here.' };
        }
        const created = await createEnvironment({ context, name, driveId });
        if (!created.ok) return { success: false, reason: created.reason, error: created.error };
        return { success: true, environment: created.environment };
      },
    }),

    bash: tool({
      description:
        ENVIRONMENT_ADDRESS +
        'Run a shell command in the named environment. Returns stdout, stderr, the exit code, and the environment it actually ran in. ' +
        "The filesystem is that environment's own and persists across turns. " +
        `To let a script call APIs with this agent's accounts (many calls, paging, bulk reads), list their ids in accounts: the script then POSTs the http_request JSON ({accountId, method, url, headers?, body?}) to $${RELAY_ACCOUNTS_URL_ENV} with Content-Type application/json and gets the http_request result back as JSON. ` +
        'The credential never enters the sandbox, the same permissions and approvals apply as for http_request, and the result lists how many requests each account made and any that need approval.',
      inputSchema: bashInputSchema,
      execute: async ({ environmentId, command, cwd, timeoutMs, accounts }, options) => {
        const opened = await openAt(environmentId, options);
        if (!opened.ok) return opened.error;
        let relay: BashAccountRelay | undefined;
        if (accounts !== undefined) {
          const context = readContext(options);
          const admitted = resolveAccountRelay !== undefined && context !== undefined
            ? await resolveAccountRelay({ ctx: opened.ctx, context, accountIds: accounts })
            : ({ ok: false, reason: 'relay_accounts_unavailable' } as const);
          if (!admitted.ok) return named(opened.ctx, { success: false, reason: admitted.reason, error: RELAY_ADMISSION_MESSAGES[admitted.reason] });
          relay = admitted.relay;
        }
        return named(opened.ctx, await runBashInSandbox({ command, cwd, timeoutMs, ctx: opened.ctx, deps: runDeps(opened.actor), relay }));
      },
    }),

    writeFile: tool({
      description:
        ENVIRONMENT_ADDRESS +
        'Write a file inside the named environment. A relative path resolves from that environment\'s root and cannot escape it.',
      inputSchema: writeFileInputSchema,
      execute: async ({ environmentId, path, content }, options) => {
        const opened = await openAt(environmentId, options);
        if (!opened.ok) return opened.error;
        return named(opened.ctx, await writeSandboxFile({ path, content, ctx: opened.ctx, deps: runDeps(opened.actor) }));
      },
    }),

    readFile: tool({
      description:
        ENVIRONMENT_ADDRESS +
        `Read a file from the named environment. A relative path resolves from that environment's root and cannot escape it. ` +
        `Returns at most ${DEFAULT_READ_LINES} lines per call (override with limit); when a file is longer the result reports totalLines and a notice naming the offset that returns the next page, so page through rather than assuming the file ended. ` +
        `Very long individual lines are shown clipped and marked, so do not build an editFile anchor from a clipped line. ` +
        `Note editFile matches against the whole file, including lines outside the window you read.`,
      inputSchema: readFileInputSchema,
      execute: async ({ environmentId, path, offset, limit }, options) => {
        const opened = await openAt(environmentId, options);
        if (!opened.ok) return opened.error;
        return named(opened.ctx, await readSandboxFile({ path, offset, limit, ctx: opened.ctx, deps: runDeps(opened.actor) }));
      },
    }),

    editFile: tool({
      description:
        ENVIRONMENT_ADDRESS +
        'Edit a file in the named environment by replacing oldString with newString. oldString must be unique in the file unless replaceAll is set. Prefer this over writeFile for targeted changes — it does not rewrite the whole file. A relative path resolves from that environment\'s root and cannot escape it.',
      inputSchema: editFileInputSchema,
      execute: async ({ environmentId, path, oldString, newString, replaceAll }, options) => {
        const opened = await openAt(environmentId, options);
        if (!opened.ok) return opened.error;
        return named(opened.ctx, await editSandboxFile({ path, oldString, newString, replaceAll, ctx: opened.ctx, deps: runDeps(opened.actor) }));
      },
    }),
  };
}
