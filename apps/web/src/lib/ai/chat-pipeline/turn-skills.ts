/**
 * The skill router's part of a chat turn, shared by the page and global turns
 * so neither carries its own copy: start routing from the agent's permitted
 * skills as soon as the history is loaded, then, inside execute, fold the
 * selected bodies into the volatile per-turn context appended to the last
 * user message.
 */

import type { ModelMessage, UIMessage } from 'ai';
import {
  appendTurnContextToLastUserMessage,
  buildVolatileTurnContext,
  type VolatileTurnContextInput,
} from '@/lib/ai/core/prompt-assembly';
import type { CommandExecutionPlan } from '@/lib/ai/core/command-processor';
import type { UserCommandCatalog } from '@/lib/commands/command-catalog-loader';
import {
  buildRoutedSkillsPrompt,
  startSkillRoutingForTurn,
  type SkillRouter,
} from '@/lib/ai/skill-router/turn-router';

export interface TurnSkills {
  /** The router's selection, resolved for this actor through load_skill's own path. */
  readonly routedSkillsPrompt: (toolContext: object) => Promise<string>;
}

export interface StartTurnSkillsInput {
  readonly history: readonly UIMessage[];
  readonly allowedToolNames: readonly string[];
  /** The turn's command catalog: its commands, and the skills this agent may use (the router's whole candidate set). */
  readonly catalog: Pick<UserCommandCatalog, 'commands' | 'permittedSkills'>;
  /** This turn's chip-invoked commands: their instructions are already injected. */
  readonly commandPlans: readonly CommandExecutionPlan[];
  readonly conversationId: string;
}

/**
 * Start routing. It runs while the rest of the prompt is assembled; its result
 * is awaited once, inside execute, under the router's deadline.
 */
export function startTurnSkills(
  surface: 'page' | 'global',
  input: StartTurnSkillsInput,
  deps?: { router?: SkillRouter | null },
): TurnSkills {
  const routing = startSkillRoutingForTurn(
    {
      history: input.history,
      allowedToolNames: input.allowedToolNames,
      commands: input.catalog.commands,
      commandPlans: input.commandPlans,
      permittedSkills: input.catalog.permittedSkills,
      log: { surface, conversationId: input.conversationId },
    },
    deps,
  );
  return { routedSkillsPrompt: async (toolContext) => buildRoutedSkillsPrompt(await routing, toolContext) };
}

export type TurnContextFragments = Omit<VolatileTurnContextInput, 'routedSkillsPrompt' | 'experience'> & {
  readonly history: readonly UIMessage[];
};

/**
 * Volatile per-turn data (timestamp/location/mention/command/routed skills)
 * is appended to the last user message so the system prefix stays byte-stable
 * and provider prefix caches survive. One definition, so the abort-billing
 * prompt estimate prices exactly what the provider was sent.
 */
export async function turnContextAppender(
  availableTools: readonly string[],
  skills: TurnSkills,
  toolContext: object,
  { history, ...fragments }: TurnContextFragments,
): Promise<(messages: ModelMessage[]) => ModelMessage[]> {
  const routedSkillsPrompt = await skills.routedSkillsPrompt(toolContext);
  return (messages) =>
    appendTurnContextToLastUserMessage(
      messages,
      buildVolatileTurnContext({ ...fragments, routedSkillsPrompt, experience: { history, availableTools } }),
    );
}
