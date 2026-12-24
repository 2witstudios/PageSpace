import { MARK_COLORS, type MarkColor } from '../avatars/avatar-core';

/**
 * The colours an agent's orb can take: the mark palette without slate. Silver is only ever Imago,
 * and slate on metal reads as silver at sidebar size, so no agent can choose it or be given it.
 */
export type AgentOrbColor = Exclude<MarkColor, 'slate'>;

export const AGENT_ORB_COLORS: readonly AgentOrbColor[] = MARK_COLORS.filter((color): color is AgentOrbColor => color !== 'slate');

export const isAgentOrbColor = (value: unknown): value is AgentOrbColor =>
  (AGENT_ORB_COLORS as readonly unknown[]).includes(value);

/**
 * An agent's colour when none was chosen. Taken from its page id, so it is the same for everyone,
 * on every device, without being stored.
 */
export const autoOrbColor = (agentId: string): AgentOrbColor => {
  let hash = 0;
  for (let i = 0; i < agentId.length; i += 1) hash = (Math.imul(hash, 31) + agentId.charCodeAt(i)) >>> 0;
  return AGENT_ORB_COLORS[hash % AGENT_ORB_COLORS.length] as AgentOrbColor;
};

/** The colour an agent's orb is drawn in: the stored choice, or its automatic one. */
export const orbColorOf = (agentId: string, chosen: unknown): AgentOrbColor =>
  isAgentOrbColor(chosen) ? chosen : autoOrbColor(agentId);
