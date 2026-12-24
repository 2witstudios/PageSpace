/**
 * The skill router's part of a page, Imago or global turn.
 *
 * Off for everyone by default: the per-message context is exactly what
 * `buildVolatileTurnContext` makes of the turn's fragments. For people an admin
 * named (see skill-router/access.ts) the router reads the message, and the
 * matching playbooks are added after the command catalog in that context.
 *
 * It only ever adds. The system prompt and both skill catalogs are the same on
 * or off, so a turn where it abstains, times out or fails is exactly the turn
 * the agent would have had without it. A turn never waits for it longer than
 * ROUTER_DEADLINE_MS.
 */

import type { ModelMessage, UIMessage } from 'ai';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { PermittedSkill } from '@pagespace/lib/commands/skill-access';
import type { UserCommandCatalog } from '@/lib/commands/command-catalog-loader';
import { buildSkillLoadResult, type CommandExecutionPlan } from '@/lib/ai/core/command-processor';
import {
  appendTurnContextToLastUserMessage,
  buildVolatileTurnContext,
  type VolatileTurnContextInput,
} from '@/lib/ai/core/prompt-assembly';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { planPermittedSkill } from '@/lib/ai/tools/skill-tools';
import { isRouterOn, routerBlockedReason, type RouterAccessInput } from '@/lib/ai/skill-router/access';
import { buildRouterQuery } from '@/lib/ai/skill-router/query';
import {
  askDecider,
  DeciderHttpError,
  MAX_QUESTIONS,
  selectSkills,
  type Decision,
} from '@/lib/ai/skill-router/decider';

export const ROUTER_DEADLINE_MS = 250;

const ROUTED_HEADER =
  "SKILLS FOR THIS MESSAGE\nThe skill router matched these playbooks to the user's latest message. Follow them where they apply to what the user asked.";

export interface TurnSkills {
  /**
   * Adds the turn's volatile context (time, location, mentions, commands,
   * routed playbooks) to the last user message, so the system prefix stays
   * byte-stable and provider prefix caches survive. Resolved once per turn: the
   * abort-billing estimate prices exactly what every attempt was sent.
   */
  contextAppender(toolContext: object, fragments: TurnFragments): Promise<(messages: ModelMessage[]) => ModelMessage[]>;
  /** The run is over: log what was routed and which skills the model then loaded itself. */
  finished(assistantMessageId: string | null | undefined, steps: readonly unknown[]): void;
}

type TurnFragments = Omit<VolatileTurnContextInput, 'commandCatalogPrompt' | 'experience'>;

export interface TurnSkillsInput extends RouterAccessInput {
  readonly surface: 'page' | 'imago' | 'global';
  readonly conversationId: string;
  readonly history: readonly UIMessage[];
  readonly allowedToolNames: readonly string[];
  /** The turn's command catalog, and the skills the router chooses from: these and nothing else. */
  readonly catalog: Pick<UserCommandCatalog, 'catalogPrompt' | 'permittedSkills'>;
  /** The turn carries the first-conversation procedure, which a playbook added after it could contradict. */
  readonly firstConversation?: boolean;
  /** This turn's chip-invoked commands: their instructions are already in it. */
  readonly commandPlans: readonly CommandExecutionPlan[];
}

interface Route {
  readonly status: 'off' | 'not-allowed' | 'nothing-to-ask' | 'too-many-skills' | 'selected' | 'none' | 'uncalibrated' | 'timeout' | 'error';
  readonly selected: readonly PermittedSkill[];
  readonly decision?: Decision;
  readonly candidateCount?: number;
  /** Why not, for 'not-allowed' and 'error'; which step was slow, for 'timeout'. */
  readonly reason?: string;
}

/** The kind of a failure. Never its message, which could quote the request. */
const errorKind = (error: unknown): string =>
  error instanceof DeciderHttpError ? `http-${error.status}` : error instanceof Error ? error.name : 'unknown';

/** Resolves to `fallback` when `work` is slower than the deadline or fails. Never rejects. */
async function withinDeadline<T>(work: Promise<T>, fallback: (error?: unknown) => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback()), ROUTER_DEADLINE_MS);
  });
  try {
    return await Promise.race([work.catch((error: unknown) => fallback(error ?? new Error())), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The names given to load_skill, whether called directly or through execute_tool. */
function loadedNames(toolCalls: readonly unknown[]): string[] {
  return toolCalls.flatMap((call) => {
    const { toolName, input } = (call ?? {}) as { toolName?: unknown; input?: unknown };
    const args = (input ?? {}) as { name?: unknown; tool_name?: unknown; parameters?: { name?: unknown } };
    if (toolName === 'load_skill') return [String(args.name)];
    return toolName === 'execute_tool' && args.tool_name === 'load_skill' ? [String(args.parameters?.name)] : [];
  });
}

/** Skills whose instructions the conversation already holds. */
function skillsInHistory(history: readonly UIMessage[]): string[] {
  return history.flatMap((message) =>
    message.parts.flatMap((part) => {
      const { output, input } = part as { output?: unknown; input?: unknown };
      if (typeof output !== 'string' || !output.includes('<skill_instructions')) return [];
      return loadedNames([{ toolName: part.type.replace(/^tool-/, ''), input }]);
    }),
  );
}

type Step = 'flag' | 'access' | 'model';

async function decide(input: TurnSkillsInput, signal: AbortSignal, reached: (step: Step) => void): Promise<Route> {
  reached('flag');
  if (!(await isRouterOn(input.userId))) return { status: 'off', selected: [] };
  if (input.firstConversation) return { status: 'not-allowed', selected: [], reason: 'first-conversation' };
  reached('access');
  const blocked = await routerBlockedReason(input);
  if (blocked) return { status: 'not-allowed', selected: [], reason: blocked };

  const already = new Set([
    ...skillsInHistory(input.history),
    ...input.commandPlans.flatMap((plan) => (plan.kind === 'inject' ? [plan.injection.trigger] : [])),
  ]);
  const candidates = input.allowedToolNames.includes('load_skill')
    ? // Pinned skills are in the system prompt already.
      input.catalog.permittedSkills.filter((skill) => !skill.pinned && !already.has(skill.name))
    : [];
  const query = buildRouterQuery(input.history);
  const candidateCount = candidates.length;
  if (!query || candidateCount === 0) return { status: 'nothing-to-ask', selected: [], candidateCount };
  if (candidateCount > MAX_QUESTIONS) return { status: 'too-many-skills', selected: [], candidateCount };
  // The deadline may have passed during the access reads: don't pay for an answer nobody waits for.
  signal.throwIfAborted();
  reached('model');

  const decision = await askDecider({ query, candidates }, { signal });
  const selected = selectSkills(candidates, decision);
  const status = !decision.calibrated ? 'uncalibrated' : selected.length > 0 ? 'selected' : 'none';
  return { status, selected, decision, candidateCount };
}

/** Start routing this turn. Call it once the history is loaded, so it overlaps the rest of the assembly. */
export function startTurnSkills(input: TurnSkillsInput): TurnSkills {
  const { surface, conversationId } = input;
  const started = performance.now();
  const controller = new AbortController();
  let step: Step = 'flag';
  let route: Route | undefined;
  let injected: readonly string[] = [];
  let waitedMs = 0;

  const deciding = decide(input, controller.signal, (reached) => {
    step = reached;
  });
  const routing = withinDeadline(deciding, (error): Route => {
    if (error !== undefined) return { status: 'error', selected: [], reason: errorKind(error) };
    // An unread flag is off: most people this could be never had it on.
    return step === 'flag' ? { status: 'off', selected: [] } : { status: 'timeout', selected: [], reason: step };
  }).then((settled) => {
    controller.abort();
    route = settled;
    if (settled.status === 'off') return settled;
    loggers.ai.info('skill router: decided', {
      surface,
      conversationId,
      status: settled.status,
      reason: settled.reason,
      candidateCount: settled.candidateCount,
      selected: settled.selected.map((skill) => skill.commandId),
      scores: settled.decision?.scores,
      latencyMs: Math.round(performance.now() - started),
      inputTokens: settled.decision?.inputTokens,
      costUsd: settled.decision?.costUsd,
    });
    return settled;
  });

  return {
    async contextAppender(toolContext, fragments) {
      const asked = performance.now();
      const bodies = await withinDeadline(
        (async () => {
          const { selected } = await routing;
          const plans = await Promise.all(
            selected.map(async (skill) => ({ skill, plan: await planPermittedSkill(skill, toolContext as ToolExecutionContext) })),
          );
          return plans.flatMap(({ skill, plan }) =>
            plan?.kind === 'inject' ? [{ id: skill.commandId, body: buildSkillLoadResult(plan.injection) }] : [],
          );
        })(),
        () => [],
      );
      waitedMs = Math.round(performance.now() - asked);
      injected = bodies.map(({ id }) => id);
      const catalog = input.catalog.catalogPrompt;
      const turnContext = buildVolatileTurnContext({
        ...fragments,
        commandCatalogPrompt:
          bodies.length === 0
            ? catalog
            : [catalog, ROUTED_HEADER, ...bodies.map(({ body }) => body)].filter(Boolean).join('\n\n'),
        experience: { history: input.history, availableTools: input.allowedToolNames },
      });
      return (messages) => appendTurnContextToLastUserMessage(messages, turnContext);
    },

    finished(assistantMessageId, steps) {
      if (!route || route.status === 'off') return;
      const idOf = new Map(input.catalog.permittedSkills.map((skill) => [skill.name, skill.commandId]));
      const loaded = loadedNames(steps.flatMap((step) => (step as { toolCalls?: readonly unknown[] })?.toolCalls ?? []));
      loggers.ai.info('skill router: turn finished', {
        surface,
        conversationId,
        assistantMessageId,
        status: route.status,
        injected,
        waitedMs,
        costUsd: route.decision?.costUsd,
        loadSkillCalls: loaded.length,
        // Ids only: the name came from the model, and may be one it made up.
        loadedSkills: loaded.flatMap((name) => idOf.get(name) ?? []),
      });
    },
  };
}
