import type { ReadViewablePages } from '@/lib/auth/viewable-pages';

type AgentPage = { id: string; title: string } | null;
type TaskWithAgents = { assigneeAgent?: AgentPage; assignees?: { agentPage?: AgentPage }[] };

const HIDDEN_AGENT_TITLE = 'Agent';

/** The tasks, with a plain "Agent" in place of the title of an assigned agent the reader cannot open. */
export async function hideAgentTitles<T extends TaskWithAgents>(tasks: T[], readViewable: ReadViewablePages): Promise<T[]> {
  const agentIds = tasks.flatMap((task) => [task.assigneeAgent, ...(task.assignees ?? []).map((a) => a.agentPage)])
    .flatMap((agent) => (agent ? [agent.id] : []));
  if (agentIds.length === 0) return tasks;

  const viewable = await readViewable([...new Set(agentIds)]);
  const named = <A extends AgentPage | undefined>(agent: A): A =>
    agent && !viewable.has(agent.id) ? { ...agent, title: HIDDEN_AGENT_TITLE } : agent;

  return tasks.map((task) => ({
    ...task,
    ...(task.assigneeAgent ? { assigneeAgent: named(task.assigneeAgent) } : {}),
    ...(task.assignees ? { assignees: task.assignees.map((a) => ({ ...a, ...(a.agentPage ? { agentPage: named(a.agentPage) } : {}) })) } : {}),
  }));
}
