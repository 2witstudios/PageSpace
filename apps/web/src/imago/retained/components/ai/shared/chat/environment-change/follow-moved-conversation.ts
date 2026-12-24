import { parseAgentSelection } from '@/lib/agents/agent-selection';
import { useAgentSurfaceStore } from '@/imago/retained/stores/agents/useAgentSurfaceStore';
import { useAgentWorkspaceStore } from '@/imago/retained/stores/agent-workspace/useAgentWorkspaceStore';
import { nodeShowing } from '@/imago/retained/stores/agent-workspace/workspace-tree-view';

/**
 * A chat moved to another workspace leaves the pane grid it was open in. If the
 * Console has it on screen, return how to select it in its new workspace, so the
 * person keeps looking at the chat they answered in. Null anywhere else (the
 * side chat, a page): there a chat is shown by its own id and stays put.
 *
 * Ask BEFORE the move: the grid's update can arrive before the click's answer.
 *
 * The address must name the workspace too: the store keeps its last selection
 * after the person leaves the Console, and selecting then would rewrite the
 * address of an unrelated page.
 */
export function followConversationFromConsole(conversationId: string): ((workspaceId: string) => void) | null {
  const { selectedSessionId, selectConversation } = useAgentSurfaceStore.getState();
  if (selectedSessionId === null || !consoleShows(selectedSessionId)) return null;
  const tree = useAgentWorkspaceStore.getState().workspaces[selectedSessionId];
  if (!tree || nodeShowing(tree.nodes, 'chat', conversationId) === undefined) return null;
  const agentId = tree.targets.find((target) => target.kind === 'chat' && target.id === conversationId)?.agentPageId ?? null;
  return (workspaceId) => {
    // Gone elsewhere while the answer was on its way: stay there.
    if (consoleShows(selectedSessionId)) selectConversation({ sessionId: workspaceId, conversationId, agentId });
  };
}

function consoleShows(sessionId: string): boolean {
  return parseAgentSelection(window.location.search).sessionId === sessionId;
}
