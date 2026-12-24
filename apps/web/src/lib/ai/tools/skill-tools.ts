/**
 * load_skill — the model-initiated loader for the unified capability system
 * (Universal Commands + built-in skills).
 *
 * One load path for both sources: built-in skills resolve to code-shipped
 * bodies via the same resolveBuiltinInjection the chip path uses; user/drive
 * commands resolve through resolveCommandInjectionById, i.e. the full
 * hostile-input pipeline (owner/member gate, enabled, trash, use-time
 * canUserViewPage). Every failure degrades to a soft error string — a load
 * must never fail the agent turn.
 *
 * The result is a TOOL RESULT by design (streamText's only mid-stream
 * injection channel; prefix-cache-safe append). It is elidable: stale loads
 * collapse to the standard re-fetchable stub, and the newest load per skill
 * is protected (see tool-result-eliding).
 */

import { tool } from 'ai';
import { z } from 'zod';
import { COMMAND_TRIGGER_PATTERN } from '@pagespace/lib/commands/command-core';
import { isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { loadPermittedSkills } from '@/lib/commands/permitted-skills';
import { loadAgentSkillSettings } from '@/lib/commands/agent-skill-settings-loader';
import { FULL_SKILL_ACCESS, findPermittedSkill, type PermittedSkill } from '@pagespace/lib/commands/skill-access';
import {
  resolveBuiltinInjection,
  resolveCommandInjectionById,
} from '../core/command-resolver';
import {
  buildSkillLoadResult,
  COMMAND_SKIP_REASON_TEXT,
  type CommandExecutionPlan,
} from '../core/command-processor';
import type { ToolExecutionContext } from '../core/types';
import { commandsForModel } from '../core/command-model-policy';
import { driveDeniedForActor, pageDeniedForActor, toolActor } from './actor-permissions';

const skillLogger = loggers.ai.child({ module: 'skill-tools' });

const unavailable = (name: string) =>
  `No skill or command named "${name}" is available to this agent. Check the SKILLS and AVAILABLE COMMANDS listings for what exists.`;

function planToResult(plan: CommandExecutionPlan, name: string): string {
  if (plan.kind === 'skip') {
    // Same degrade philosophy as chip resolution: reasons are already
    // user-safe copy, and not_found is indistinguishable from no-access.
    return plan.reason === 'not_found'
      ? unavailable(name)
      : `The "${name}" skill could not be loaded — ${COMMAND_SKIP_REASON_TEXT[plan.reason]}.`;
  }
  return buildSkillLoadResult(plan.injection);
}

/**
 * The skill access this load answers to. A chat turn hands it over
 * precomputed. Any other path that runs a PAGE agent (workflows, consult,
 * ask_agent, the completions API) answers to that agent's stored settings,
 * with its tool allowlist standing in for its tools — never to full access.
 * Full access is for the Global Assistant and the owner's Imago only.
 */
async function skillAccessFor(
  ctx: ToolExecutionContext
): Promise<NonNullable<ToolExecutionContext['skillAccess']>> {
  if (ctx.skillAccess) return ctx.skillAccess;
  const agentPageId = ctx.chatSource?.type === 'page' ? ctx.chatSource.agentPageId : undefined;
  if (!agentPageId || ctx.isOwnerImagoTurn) return { settings: FULL_SKILL_ACCESS };
  return {
    settings: await loadAgentSkillSettings(agentPageId),
    availableTools: ctx.enabledTools ?? undefined,
  };
}

interface FoundSkill {
  readonly skill: PermittedSkill;
  /** The drive in view, once membership is verified. */
  readonly driveId: string | null;
}

/** The skill by that name this context may use, or null. */
async function findSkill(name: string, ctx: ToolExecutionContext): Promise<FoundSkill | null> {
  // Drive context is the caller's knowledge, but membership is not:
  // re-verify before scoping the command list (same contract as the
  // chip resolver — loadAvailableCommands requires a verified id).
  const requestedDriveId = ctx.locationContext?.currentDrive?.id ?? null;
  const driveId =
    requestedDriveId &&
    !(await driveDeniedForActor(ctx, requestedDriveId)) &&
    (await isUserDriveMember(toolActor(ctx), requestedDriveId))
      ? requestedDriveId
      : null;

  // The one rule every skill surface asks (skill-access): the actor's
  // reach, the agent's tools (requiredTools) and its owner's selection.
  const access = await skillAccessFor(ctx);
  const permitted = await loadPermittedSkills({
    actor: toolActor(ctx),
    driveId,
    availableTools: access.availableTools,
    settings: access.settings,
  });
  const skill = findPermittedSkill(permitted, name);
  return skill ? { skill, driveId } : null;
}

/** Its instructions, or null when this actor may not read them. */
async function planSkill({ skill, driveId }: FoundSkill, ctx: ToolExecutionContext): Promise<CommandExecutionPlan | null> {
  // Load-by-name answers to the same rule as discovery: an agent
  // never receives a skill it was not given, however it learned the
  // name.
  if (skill.scope === 'builtin') return resolveBuiltinInjection(skill.name, toolActor(ctx), { driveId });

  // A personal command's entry page can sit in a drive the user keeps
  // their Imago agent out of: the actor check, not only the user's.
  if (skill.entryPageId && (await pageDeniedForActor(ctx, skill.entryPageId))) return null;

  const plan = await resolveCommandInjectionById(skill.commandId, toolActor(ctx), skill.name);
  // POL-8: the command's pages reach this run's model only when their org allows it.
  const [judged] = (await commandsForModel([plan], ctx)).plans;
  return judged;
}

/** What load_skill would load, for the skill router: the same checks, no tool result. */
export async function resolveSkill(name: string, ctx: ToolExecutionContext): Promise<CommandExecutionPlan | null> {
  const found = await findSkill(name, ctx);
  return found && planSkill(found, ctx);
}

export const skillTools = {
  load_skill: tool({
    description:
      'Load the full instructions for a skill or command by name (from the SKILLS list, the available commands, or tool_search results). Returns the instruction body as this tool result. Call it BEFORE starting non-trivial work in a skill\'s domain, and call it again if an earlier load was elided from the conversation.',
    inputSchema: z.object({
      name: z
        .string()
        .describe(
          'The skill/command name exactly as listed, e.g. "canvas-websites" or "release-checklist". Lowercase letters, numbers, and hyphens.'
        ),
    }),
    execute: async ({ name }, { experimental_context: context }) => {
      const ctx = context as ToolExecutionContext | undefined;
      // Soft-degrade (never throw): a load must not be able to fail the turn.
      if (!ctx?.userId) return `Loading "${name}" failed: no authenticated user in this context.`;

      // Shape-validate the hostile name before any lookup.
      if (!COMMAND_TRIGGER_PATTERN.test(name)) return unavailable(name);

      try {
        const found = await findSkill(name, ctx);
        if (!found) return unavailable(name);

        // Invocation telemetry: load counts per skill drive future catalog
        // ordering/degradation decisions (least-loaded lose descriptions
        // first) and justify each pack's existence.
        skillLogger.info('load_skill invoked', { skill: name, scope: found.skill.scope });

        const plan = await planSkill(found, ctx);
        return plan ? planToResult(plan, name) : unavailable(name);
      } catch (error) {
        skillLogger.error('load_skill failed; returning soft error', error as Error, {
          skill: name,
        });
        return `Loading "${name}" failed unexpectedly. Proceed without it or try again.`;
      }
    },
  }),
};
