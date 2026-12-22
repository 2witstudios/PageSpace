import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { createPresentationReceiver, pagePresentationPath, shouldRefreshPlacedPaneSnapshot, type PagePreview, type PresentationGrid } from '@pagespace/lib/client-safe';
import { recoverCompletedReplyParts } from '@/imago/retained/hooks/conversationMessagesLoaders';
import { useAgentWorkspaceStore } from '@/imago/retained/stores/agent-workspace/useAgentWorkspaceStore';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { createTabId, presentationTabPath } from '@/imago/ui/frame/tabs/tabs-model';
import { imagoHref } from '@/imago/retained-adapters/navigation';

/** The POST admission owns the action delivery for its reply. Other stream observers only render it. */
export function createPresentationDelivery(input: {
  messageId: string;
  conversationId: string;
  agentId: string | null;
  grid?: PresentationGrid;
}) {
  const update = createPresentationReceiver({
    onTab: ({ pageId }) => { void openAuthorizedPageTab(pageId); },
    onPane: ({ workspaceId, nodeId }) => {
      if (input.grid?.workspaceId === workspaceId) void focusPlacedPane(input.grid, input.conversationId, nodeId);
    },
  });
  return {
    update,
    recover: async (signal?: AbortSignal): Promise<'settled' | 'inaccessible' | 'pending'> => {
      const parts = await recoverCompletedReplyParts(input.agentId, input.conversationId, input.messageId);
      if (signal?.aborted || parts === null) return 'pending';
      if (parts === 'inaccessible') return parts;
      update(parts);
      return 'settled';
    },
  };
}

async function focusPlacedPane(grid: PresentationGrid, conversationId: string, nodeId: string): Promise<void> {
  const { workspaceId } = grid;
  const store = useAgentWorkspaceStore.getState();
  if (shouldRefreshPlacedPaneSnapshot(store.workspaces[workspaceId], nodeId)) {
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
    dispatch(transactions.openBackgroundTab, { path: presentationTabPath(imagoHref(path), window.location.search), id: createTabId() });
  } catch (error) {
    console.warn('[page presentation] Could not open app tab', error);
  }
}
