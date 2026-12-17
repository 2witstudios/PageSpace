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
import { loadAvailableCommands } from '@/lib/commands/available-commands';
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
  `No skill or command named "${name}" is available here. Use tool_search with a topic to find skills by what they cover.`;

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
 * Resolve a skill or command by name for this actor: the one path both
 * load_skill and the skill router use, so a skill the router injects passes
 * exactly the checks a model-initiated load does (shape, drive membership, the
 * owner/member gate, the actor's page access, the org's model policy).
 * null = not available here (unknown, or not visible to this actor).
 */
export async function resolveSkillForContext(
  name: string,
  ctx: ToolExecutionContext,
): Promise<CommandExecutionPlan | null> {
  // Shape-validate the hostile name before any lookup.
  if (!COMMAND_TRIGGER_PATTERN.test(name)) return null;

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

  const { winners } = await loadAvailableCommands(toolActor(ctx), driveId);
  const winner = winners.find((command) => command.trigger === name);
  if (!winner) return null;

  if (winner.scope === 'builtin') {
    // requiredTools gates DISCOVERY, never load-by-name: a read-only or
    // narrowly-allowlisted agent that asks for a skill explicitly gets it —
    // the body is knowledge (same model as Claude Code's name-only skills and
    // pi's read-any-skill-file loading).
    return resolveBuiltinInjection(name, toolActor(ctx), { driveId });
  }

  // A personal command's entry page can sit in a drive the user keeps
  // their Imago agent out of: the actor check, not only the user's.
  if (winner.entryPageId && await pageDeniedForActor(ctx, winner.entryPageId)) return null;

  const plan = await resolveCommandInjectionById(winner.id, toolActor(ctx), name);
  // POL-8: the command's pages reach this run's model only when their org allows it.
  const [judged] = (await commandsForModel([plan], ctx)).plans;
  return judged;
}

export const skillTools = {
  load_skill: tool({
    description:
      'Load the full instructions for a skill or command by name (from tool_search results, or a name the user or a skill gave you). Returns the instruction body as this tool result. Skills that fit the user\'s message are usually added to it automatically; load one yourself when the work moves into another skill\'s area, and again if an earlier load was elided from the conversation.',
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

      try {
        const plan = await resolveSkillForContext(name, ctx);
        if (!plan) return unavailable(name);
        // Invocation telemetry: load counts per skill justify each pack's
        // existence and show where the router missed.
        skillLogger.info('load_skill invoked', { skill: name, scope: plan.kind === 'inject' ? plan.injection.scope : undefined });
        return planToResult(plan, name);
      } catch (error) {
        skillLogger.error('load_skill failed; returning soft error', error as Error, {
          skill: name,
        });
        return `Loading "${name}" failed unexpectedly. Proceed without it or try again.`;
      }
    },
  }),
};
