import type { PresentationGrid } from '@pagespace/lib/client-safe';
import { findNode, type WorkspaceNode } from '@pagespace/lib/agent-workspaces/workspace-node';

export type PresentationHost = { grid: PresentationGrid | null } | null;
export type GridTurnSource = PresentationGrid & { conversationId: string };

export function hasGridSource(nodes: readonly WorkspaceNode[], source: GridTurnSource): boolean {
  const node = findNode(nodes, source.nodeId);
  return node?.nodeType === 'pane' && node.target?.kind === 'chat' && node.target.id === source.conversationId;
}

const PANE_TOOLS = new Set(['open_page_pane', 'list_panes', 'resize_pane', 'move_pane', 'close_pane', 'arrange_panes']);
const INLINE_TOOLS = new Set(['show_page', 'open_page_in_tab']);

export function filterToolsForPresentation<T>(tools: Record<string, T>, host: PresentationHost | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(tools).filter(([name]) =>
    (!PANE_TOOLS.has(name) || host?.grid != null) && (!INLINE_TOOLS.has(name) || host != null),
  ));
}
