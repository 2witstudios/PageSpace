/**
 * The skill router in a chat turn. Two calls, so routing overlaps prompt
 * assembly instead of adding to it:
 *
 *   const routing = startTurnSkillRouting({...});    // as soon as tools + commands are known
 *   ...build the system prompt, load memory, history...
 *   const prompt = await buildRoutedSkillsPrompt(await routing, toolExecutionContext);
 *
 * The prompt rides the VOLATILE turn context (never the stable system prompt),
 * is computed once per turn so it is byte-identical across tool-loop steps, and
 * is '' whenever the router abstains, times out or fails.
 */

import type { UIMessage } from 'ai';
import { BUILTIN_SKILLS, isSkillEligible, type CommandSummary } from '@pagespace/lib/commands/command-core';
import { getDeploymentMode } from '@pagespace/lib/deployment-mode';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { resolveSkillForContext } from '@/lib/ai/tools/skill-tools';
import { buildSkillLoadResult, type CommandExecutionPlan } from '@/lib/ai/core/command-processor';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { resolveRouterConfig, type RouterConfig } from './config';
import { createEmbedder } from './embedder';
import { createSystemOneDecider } from './deciders/system-one';
import { createRerankerDecider } from './deciders/reranker';
import { routeSkills, type RouteInput, type RouteOutcome } from './route-skills';
import type { SkillDocument } from './skill-document';
import { filterPermittedSkills, type PermittedSkillRef } from './skill-permissions-seam';

export interface RouterSkill extends SkillDocument {
  readonly scope?: 'builtin' | 'user' | 'drive';
}

/**
 * Every skill the router may choose from for this agent: the built-ins its
 * tools make relevant, plus the user's and the drive's commands. An agent
 * without load_skill gets none (the same rule the in-prompt catalog had).
 */
export function routerCandidates({
  allowedToolNames,
  commands,
}: {
  allowedToolNames: readonly string[];
  commands: readonly CommandSummary[];
}): RouterSkill[] {
  if (!allowedToolNames.includes('load_skill')) return [];
  const builtins = BUILTIN_SKILLS.filter((skill) => isSkillEligible(skill, allowedToolNames)).map((skill) => ({
    trigger: skill.trigger,
    description: skill.description,
    // Built-in skills ship no example requests: in the bake-off they lowered set F1.
    examples: [],
    scope: 'builtin' as const,
  }));
  const userAndDrive = commands
    .filter((command) => command.scope !== 'builtin')
    .map((command) => ({
      trigger: command.trigger,
      description: command.description,
      examples: command.examples ?? [],
      scope: command.scope,
    }));
  return [...builtins, ...userAndDrive];
}

/** Skills whose instructions the conversation already holds (a successful load_skill). */
export function loadedSkillNames(messages: readonly UIMessage[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.parts) {
      if (part.type !== 'tool-load_skill' && part.type !== 'tool-execute_tool') continue;
      const tool = part as { input?: unknown; output?: unknown };
      const input = (tool.input ?? {}) as { name?: unknown; tool_name?: unknown; parameters?: { name?: unknown } };
      const name = part.type === 'tool-load_skill' ? input.name : input.tool_name === 'load_skill' ? input.parameters?.name : undefined;
      if (typeof name !== 'string') continue;
      if (typeof tool.output === 'string' && tool.output.includes('<skill_instructions')) names.add(name);
    }
  }
  return names;
}

export interface SkillRouter {
  route(input: Pick<RouteInput, 'messages' | 'skills'>): Promise<RouteOutcome>;
}

/**
 * A router from resolved config. The overrides exist for tests (a mocked
 * endpoint, a fresh cache, a calibration); production uses the defaults.
 */
export function buildRouter(
  config: RouterConfig,
  overrides: Pick<RouteInput, 'calibrations' | 'cache'> & { readonly fetchImpl?: typeof fetch } = {},
): SkillRouter | null {
  if (!config.embedder || !config.decider) return null;
  const { fetchImpl, ...routeOptions } = overrides;
  const embedder = createEmbedder({ ...config.embedder, fetchImpl });
  const settings = config.decider;
  const decider =
    settings.type === 'reranker'
      ? createRerankerDecider({ ...settings, fetchImpl })
      : createSystemOneDecider({ ...settings, fetchImpl });
  return { route: (input) => routeSkills({ ...input, embedder, decider, ...routeOptions }) };
}

let processRouter: SkillRouter | null | undefined;

/** The deployment's router, built once from env. null = not configured: every turn abstains. */
export function getSkillRouter(): SkillRouter | null {
  if (processRouter === undefined) {
    processRouter = buildRouter(resolveRouterConfig(process.env, getDeploymentMode()));
    if (!processRouter) {
      loggers.ai.warn('Skill router not configured; skills are reachable only through tool_search and load_skill');
    }
  }
  return processRouter;
}

export interface TurnRoutingInput {
  readonly messages: readonly UIMessage[];
  /** Already filtered through the skill-permissions function. */
  readonly candidates: readonly RouterSkill[];
  /** Loaded earlier in the conversation, or invoked by chip this turn. */
  readonly exclude: ReadonlySet<string>;
  readonly log: { readonly surface: 'page' | 'global'; readonly conversationId: string };
}

/** Start routing. Never rejects; logs every outcome (the production record of what the router did). */
export async function startTurnSkillRouting(
  input: TurnRoutingInput,
  { router = getSkillRouter() }: { router?: SkillRouter | null } = {},
): Promise<RouteOutcome> {
  let outcome: RouteOutcome;
  if (!router) {
    outcome = { status: 'no-router', selected: [], latencyMs: 0 };
  } else {
    try {
      outcome = await router.route({
        messages: input.messages,
        skills: input.candidates.filter((skill) => !input.exclude.has(skill.trigger)),
      });
    } catch (error) {
      outcome = { status: 'error', selected: [], latencyMs: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (outcome.status !== 'no-router') {
    loggers.ai.info('skill router', {
      ...input.log,
      status: outcome.status,
      selected: outcome.selected,
      latencyMs: outcome.latencyMs,
      modelVersion: outcome.modelVersion,
      top: outcome.candidates
        ?.slice(0, 3)
        .map((c) => `${c.trigger}:${c.cosine.toFixed(3)}/${c.p.toFixed(3)}`),
      error: outcome.error,
    });
  }
  return outcome;
}

const HEADER =
  "SKILLS FOR THIS MESSAGE\nThe skill router matched these playbooks to the user's latest message. Follow them where they apply to what the user asked.";

/** The volatile block for the selected skills, resolved for this actor. '' when there are none. */
/**
 * `toolContext` is the turn's tool `experimental_context`, read the way
 * load_skill reads it, so a routed body resolves exactly as a loaded one would.
 */
export async function buildRoutedSkillsPrompt(outcome: RouteOutcome, toolContext: object): Promise<string> {
  if (outcome.selected.length === 0) return '';
  const ctx = toolContext as ToolExecutionContext;
  const bodies = await Promise.all(
    outcome.selected.map(async (trigger) => {
      try {
        const plan = await resolveSkillForContext(trigger, ctx);
        return plan?.kind === 'inject' ? buildSkillLoadResult(plan.injection) : '';
      } catch (error) {
        loggers.ai.warn('skill router: body resolution failed; skipping', {
          trigger,
          error: error instanceof Error ? error.message : String(error),
        });
        return '';
      }
    }),
  );
  const loaded = bodies.filter(Boolean);
  return loaded.length ? [HEADER, ...loaded].join('\n\n') : '';
}

/**
 * Both chat turns' one call: candidates for this agent → the permission
 * function → minus what the conversation already holds → start routing.
 */
export function startSkillRoutingForTurn(input: {
  readonly history: readonly UIMessage[];
  readonly allowedToolNames: readonly string[];
  readonly commands: readonly CommandSummary[];
  /** This turn's chip-invoked commands: their instructions are already injected. */
  readonly commandPlans: readonly CommandExecutionPlan[];
  /** skill-permissions' `loadPermittedSkills` result for this agent and turn; undefined until #3143 lands. */
  readonly permittedSkills: readonly PermittedSkillRef[] | undefined;
  readonly log: TurnRoutingInput['log'];
}): Promise<RouteOutcome> {
  const candidates = filterPermittedSkills(
    routerCandidates({ allowedToolNames: input.allowedToolNames, commands: input.commands }),
    input.permittedSkills,
  );
  const exclude = loadedSkillNames(input.history);
  for (const plan of input.commandPlans) if (plan.kind === 'inject') exclude.add(plan.injection.trigger);
  return startTurnSkillRouting({ messages: input.history, candidates, exclude, log: input.log });
}
