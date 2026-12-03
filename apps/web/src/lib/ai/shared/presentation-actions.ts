import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import type { UIMessage } from 'ai';
import { createPresentationReceiver, pagePresentationPath, type PagePreview, type PresentationGrid } from '@pagespace/lib/client-safe';
import { refreshConversationSnapshot } from '@/hooks/conversationMessagesLoaders';
import { useAgentWorkspaceStore } from '@/stores/agent-workspace/useAgentWorkspaceStore';
import { useTabsStore } from '@/stores/useTabsStore';

/** The POST admission owns the action delivery for its reply. Other stream observers only render it. */
export function createPresentationDelivery(input: {
  messageId: string;
  conversationId: string;
  agentId: string | null;
  grid?: PresentationGrid;
  getMessages: (conversationId: string) => UIMessage[];
}) {
  const update = createPresentationReceiver({
    onTab: ({ pageId }) => { void openAuthorizedPageTab(pageId); },
    onPane: ({ workspaceId, nodeId }) => {
      if (input.grid?.workspaceId === workspaceId) void focusPlacedPane(input.grid, input.conversationId, nodeId);
    },
  });
  return {
    update,
    recover: async () => {
      await refreshConversationSnapshot(input.agentId, input.conversationId);
      update(input.getMessages(input.conversationId).find((message) => message.id === input.messageId)?.parts ?? []);
    },
  };
}

async function focusPlacedPane(grid: PresentationGrid, conversationId: string, nodeId: string): Promise<void> {
  const { workspaceId } = grid;
  const store = useAgentWorkspaceStore.getState();
  if (!store.workspaces[workspaceId]?.nodes.some((node) => node.id === nodeId)) {
    await store.refreshWorkspaceSnapshot(workspaceId);
  }
  const current = useAgentWorkspaceStore.getState();
  const source = current.workspaces[workspaceId]?.nodes.find((node) => node.id === grid.nodeId);
  if (source?.nodeType === 'pane' && source.target?.kind === 'chat' && source.target.id === conversationId) {
    current.selectNode(workspaceId, nodeId);
  }
}

async function openAuthorizedPageTab(pageId: string): Promise<void> {
  try {
    const response = await fetchWithAuth(`/api/pages/${encodeURIComponent(pageId)}/preview`, { cache: 'no-store' });
    if (!response.ok) return;
    const page = await response.json() as PagePreview;
    const path = pagePresentationPath({ pageId, driveId: page.driveId });
    useTabsStore.getState().createTab({ path, activate: false });
  } catch (error) {
    console.warn('[page presentation] Could not open app tab', error);
  }
}
