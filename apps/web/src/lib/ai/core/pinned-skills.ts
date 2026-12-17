/**
 * Pinned skills: skills a page agent's owner set to load into every turn.
 *
 * Only a PERMITTED skill can be pinned into a turn (listPinnedSkills drops a
 * pin the agent no longer may use), and its body is resolved through the same
 * permission-checked resolvers as a chip or load_skill, then judged against
 * the model the turn runs (POL-8). A pinned body is fixed agent
 * configuration, not a per-turn choice, so it lives in the STABLE system
 * prompt where the prefix cache pays for it once, not in the volatile block.
 *
 * Context budget: pins are paid for on every turn, so their bodies share a
 * budget of PINNED_SKILLS_CONTEXT_SHARE of the model's context window, capped
 * at PINNED_SKILLS_MAX_CHARS. Bodies load whole, in pin order, while they
 * fit; a pin that does not fit is named instead, with how to load it.
 */

import {
  listPinnedSkills,
  type AgentSkillSettings,
  type PermittedSkill,
} from '@pagespace/lib/commands/skill-access';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { resolveBuiltinInjection, resolveCommandInjectionById } from './command-resolver';
import { commandsForModel } from './command-model-policy';
import { skillInstructionText, type CommandExecutionPlan } from './command-processor';
import type { ModelRunFields } from '../tools/actor-permissions';

/** Share of the model's context window pinned bodies may take. */
export const PINNED_SKILLS_CONTEXT_SHARE = 0.05;
/** Absolute cap on pinned body characters (~8k tokens), whatever the window. */
export const PINNED_SKILLS_MAX_CHARS = 32_000;
const CHARS_PER_TOKEN = 4;

/** The character budget for pinned bodies on a model with this context window. */
export function pinnedSkillsCharBudget(contextWindowTokens: number): number {
  return Math.min(
    PINNED_SKILLS_MAX_CHARS,
    Math.floor(contextWindowTokens * CHARS_PER_TOKEN * PINNED_SKILLS_CONTEXT_SHARE)
  );
}

export interface PinnedSkillBody {
  readonly name: string;
  readonly text: string;
  /** Resources (child pages) the skill offers, read on demand. */
  readonly resources: readonly { id: string; title: string }[];
}

function renderBody(body: PinnedSkillBody): string {
  const lines = [`<skill_instructions name="${body.name}">`, body.text, '</skill_instructions>'];
  if (body.resources.length > 0) {
    lines.push(
      'Resources (NOT loaded; read on demand with read_page):',
      ...body.resources.map((resource) => `- "${resource.title}" (pageId: ${resource.id})`)
    );
  }
  return lines.join('\n');
}

/**
 * The PINNED SKILLS section. Pure and deterministic. '' when nothing is
 * pinned. `canLoad` = the agent has load_skill, so an over-budget pin can be
 * pointed at rather than only named.
 */
export function buildPinnedSkillsSection(
  bodies: readonly PinnedSkillBody[],
  { charBudget, canLoad }: { charBudget: number; canLoad: boolean }
): string {
  if (bodies.length === 0) return '';
  const loaded: string[] = [];
  const deferred: string[] = [];
  let used = 0;
  for (const body of bodies) {
    const rendered = renderBody(body);
    if (used + rendered.length <= charBudget) {
      loaded.push(rendered);
      used += rendered.length;
    } else {
      deferred.push(body.name);
    }
  }

  const lines = ['', '', 'PINNED SKILLS:', 'Your owner pinned these skills for every task. Follow them whenever they apply:'];
  lines.push(...loaded);
  if (deferred.length > 0) {
    lines.push(
      canLoad
        ? `Also pinned but not preloaded (context budget): ${deferred.join(', ')}. Call load_skill with the name before work it covers.`
        : `Also pinned but not preloaded (context budget): ${deferred.join(', ')}.`
    );
  }
  return lines.join('\n');
}

function planToBody(plan: CommandExecutionPlan): PinnedSkillBody | null {
  if (plan.kind === 'skip') return null;
  return {
    name: plan.injection.trigger,
    text: skillInstructionText(plan.injection),
    resources: plan.injection.children.map((child) => ({ id: child.id, title: child.title })),
  };
}

export interface LoadPinnedSkillsInput {
  /** The turn's driver: a user/drive body resolves with their access, as a chip does. */
  readonly actor: AccessActor;
  /** loadPermittedSkills' answer for this agent and turn. */
  readonly permitted: readonly PermittedSkill[];
  readonly settings: AgentSkillSettings;
  /** The model this turn runs: a body reaches it only when its org allows it. */
  readonly run: ModelRunFields;
  readonly contextWindowTokens: number;
  readonly canLoad: boolean;
}

/** Resolve the agent's pinned skills into the PINNED SKILLS section. Never throws. */
export async function loadPinnedSkillsPrompt({
  actor,
  permitted,
  settings,
  run,
  contextWindowTokens,
  canLoad,
}: LoadPinnedSkillsInput): Promise<string> {
  const pinned = listPinnedSkills(permitted, settings);
  if (pinned.length === 0) return '';
  try {
    const plans = await Promise.all(
      pinned.map((skill) =>
        skill.scope === 'builtin'
          ? resolveBuiltinInjection(skill.name, actor, {})
          : resolveCommandInjectionById(skill.commandId, actor, skill.name)
      )
    );
    const { plans: judged } = await commandsForModel(plans, run);
    const bodies = judged
      .map(planToBody)
      .filter((body): body is PinnedSkillBody => body !== null);
    return buildPinnedSkillsSection(bodies, {
      charBudget: pinnedSkillsCharBudget(contextWindowTokens),
      canLoad,
    });
  } catch (error) {
    loggers.ai.error('Pinned skills failed to load; proceeding without them', error as Error);
    return '';
  }
}
