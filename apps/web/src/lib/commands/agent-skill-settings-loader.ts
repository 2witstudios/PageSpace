/**
 * The skills of a page agent that runs outside a page chat or a voice call, by one rule.
 *
 * - Every such run (a workflow and each of its ai steps, the completions API, a consult) sets its
 *   `skillAccess` from `agentRunSkillAccess`. The slash commands of a channel mention answer to
 *   `agentRunSkillSettings`.
 * - `loadAgentSkillSettings` is load_skill's own fallback, for a run that set none. Fails closed:
 *   an agent whose row cannot be read may use no skills.
 */

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { FULL_SKILL_ACCESS, agentSkillSettings, type AgentSkillSettings } from '@pagespace/lib/commands/skill-access';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const NO_SKILLS: AgentSkillSettings = { enabledSkills: [], pinnedSkills: [] };

export async function loadAgentSkillSettings(agentPageId: string): Promise<AgentSkillSettings> {
  const [row] = await db
    .select({ enabledSkills: pages.enabledSkills, pinnedSkills: pages.pinnedSkills })
    .from(pages)
    .where(eq(pages.id, agentPageId));
  return row ? agentSkillSettings(row) : NO_SKILLS;
}

type AgentSkillRow = { id: string; enabledSkills?: unknown; pinnedSkills?: unknown };

/**
 * The skill settings an agent answers to when `userId` runs it: its own, never a caller's. As in
 * a page chat, an Imago run by its owner has every skill, and anyone else's Imago answers to its
 * stored settings.
 */
export async function agentRunSkillSettings(agent: AgentSkillRow, userId: string): Promise<AgentSkillSettings> {
  const stored = agentSkillSettings(agent);
  // With no skill turned off, being the person's Imago adds nothing: skip the read.
  const isOwnImago = stored.enabledSkills !== null && (await findOwnImagoHomeDriveId(userId, agent.id)) !== null;
  return isOwnImago ? FULL_SKILL_ACCESS : stored;
}

/**
 * The skills an agent may load in a run: `agentRunSkillSettings`, and only those its tools support.
 * `toolNames` are PageSpace's tools it has in this run, once every filter has been applied.
 *
 * It does not ask whether the credential may run the agent: a key limited to drives is refused a
 * built-in Imago page before this (`imago-chat-access.ts`).
 */
export async function agentRunSkillAccess(
  agent: AgentSkillRow,
  run: { userId: string; toolNames: readonly string[] }
): Promise<NonNullable<ToolExecutionContext['skillAccess']>> {
  return { settings: await agentRunSkillSettings(agent, run.userId), availableTools: run.toolNames };
}
