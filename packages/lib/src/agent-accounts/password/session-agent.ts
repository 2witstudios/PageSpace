/**
 * The agent a saved sign-in belongs to (slice 4c review M2; ADR 0004 §3.4, ADR 0005 §10h). Pure.
 *
 * A saved sign-in is bound to (person, agent): the person whose turn signed in, and the agent that turn ran on — an
 * agent page, or the person's global assistant. Both are explicit; an absent binding is never read as "any agent" or
 * as "the global assistant". The plane seals the agent into the login it hands a browser (from the grant), the worker
 * seals it back into the capture, and the plane stores it in the session's material, so the plane refuses a restore
 * for any other agent whatever the main DB or a signed grant says.
 */

export type SessionAgent = { readonly kind: 'agent'; readonly agentPageId: string } | { readonly kind: 'global' };

/** The agent of a run: its agent page, or — none — the person's global assistant. */
export const sessionAgentOf = (agentPageId: string | null): SessionAgent => (agentPageId === null ? { kind: 'global' } : { kind: 'agent', agentPageId });

export function isSessionAgent(value: unknown): value is SessionAgent {
  if (typeof value !== 'object' || value === null) return false;
  const agent = value as { readonly kind?: unknown; readonly agentPageId?: unknown };
  if (agent.kind === 'global') return Object.keys(agent).length === 1;
  return agent.kind === 'agent' && typeof agent.agentPageId === 'string' && agent.agentPageId.length > 0 && Object.keys(agent).length === 2;
}

/** Is this run's agent the one the sign-in is bound to? An unbound (or malformed) sign-in matches no agent. */
export function isSessionAgentFor({ agent, agentPageId }: { readonly agent: unknown; readonly agentPageId: string | null }): boolean {
  if (!isSessionAgent(agent)) return false;
  return agent.kind === 'global' ? agentPageId === null : agentPageId === agent.agentPageId;
}
