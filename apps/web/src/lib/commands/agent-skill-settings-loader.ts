/**
 * An agent page's stored skill settings, for tool paths that run a page agent
 * without a chat turn's precomputed `skillAccess` (workflows, consult, ask_agent,
 * the completions API). Fails closed: an agent whose row cannot be read may use
 * no skills.
 */

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { agentSkillSettings, type AgentSkillSettings } from '@pagespace/lib/commands/skill-access';

const NO_SKILLS: AgentSkillSettings = { enabledSkills: [], pinnedSkills: [] };

export async function loadAgentSkillSettings(agentPageId: string): Promise<AgentSkillSettings> {
  const [row] = await db
    .select({ enabledSkills: pages.enabledSkills, pinnedSkills: pages.pinnedSkills })
    .from(pages)
    .where(eq(pages.id, agentPageId));
  return row ? agentSkillSettings(row) : NO_SKILLS;
}
