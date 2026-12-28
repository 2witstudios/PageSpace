/**
 * The skills of a page agent that runs outside a chat turn.
 *
 * - An agent consulted by another agent or a person (ask_agent, the consult route) gets its
 *   own `skillAccess` from `consultedAgentSkillAccess`.
 * - A run that sets none (workflows, the completions API) is answered from the stored settings
 *   by load_skill itself, through `loadAgentSkillSettings`. Fails closed: an agent whose row
 *   cannot be read may use no skills.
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

/**
 * The skill access of an agent that is being consulted: its own settings and the tools it has in
 * this run, never the caller's. As in a page chat, an Imago run by its owner has every skill its
 * tools support, and anyone else's Imago answers to its stored settings.
 */
export async function consultedAgentSkillAccess(
  agent: { id: string; enabledSkills?: unknown; pinnedSkills?: unknown },
  run: { userId: string; toolNames: readonly string[] }
): Promise<NonNullable<ToolExecutionContext['skillAccess']>> {
  const stored = agentSkillSettings(agent);
  // With no skill turned off, being the person's Imago adds nothing: skip the read.
  const isOwnImago = stored.enabledSkills !== null && (await findOwnImagoHomeDriveId(run.userId, agent.id)) !== null;
  return { settings: isOwnImago ? FULL_SKILL_ACCESS : stored, availableTools: run.toolNames };
}
