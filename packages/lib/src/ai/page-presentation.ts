import { z } from 'zod';
import { findNode } from '../agent-workspaces/workspace-node';
import type { WorkspaceNodeSnapshotResponse } from '../agent-workspaces/workspace-node-wire';

const gridSourceSchema = z.object({ workspaceId: z.string().min(1).max(200), nodeId: z.string().min(1).max(200) }).strict();
export type PresentationGrid = z.infer<typeof gridSourceSchema>;
export const pagePresentationRequest = z.object({ grid: gridSourceSchema.optional() }).strict();

export const pagePresentationResult = z.discriminatedUnion('presentation', [
  z.object({ presentation: z.literal('preview'), pageId: z.string().min(1) }),
  z.object({ presentation: z.literal('tab'), pageId: z.string().min(1) }),
  z.object({ presentation: z.literal('pane'), workspaceId: z.string().min(1), nodeId: z.string().min(1), placement: z.enum(['placed', 'existing']) }),
]);

export type PagePresentationResult = z.infer<typeof pagePresentationResult>;

export type PagePreviewTask = { status: string; priority: string; dueDate: string | null };

export type PagePreview = {
  id: string;
  driveId: string;
  title: string;
  type: string;
  excerpt: string | null;
  hasMore: boolean;
  task: PagePreviewTask | null;
  children: (PagePreviewTask & { id: string; title: string })[];
};

export const pagePresentationPath = ({ driveId, pageId }: { driveId: string; pageId: string }) =>
  `/dashboard/${encodeURIComponent(driveId)}/${encodeURIComponent(pageId)}`;

/** The structural event may have seated the pane before its viewer-specific metadata was read. */
export function shouldRefreshPlacedPaneSnapshot(
  tree: Pick<WorkspaceNodeSnapshotResponse, 'nodes' | 'targets'> | undefined,
  nodeId: string,
): boolean {
  if (!tree) return true;
  const node = findNode(tree.nodes, nodeId);
  if (node?.nodeType !== 'pane' || node.target?.kind !== 'page') return true;
  const pageId = node.target.id;
  return !tree.targets.some(target => target.kind === 'page' && target.id === pageId);
}

export function shouldPollStreamJoinFailure(status: number | undefined, hasPresentationReceiver: boolean): boolean {
  if (status === 404) return true;
  return hasPresentationReceiver && (status === undefined || status === 408 || status === 429 || (status >= 500 && status < 600));
}

const actionTools = { tab: 'open_page_in_tab', pane: 'open_page_pane' } as const;

type Action = Exclude<PagePresentationResult, { presentation: 'preview' }>;
type StreamPart = { type: string; toolName?: unknown; toolCallId?: unknown; state?: unknown; output?: unknown; input?: unknown };

export function presentationActions(parts: readonly StreamPart[], seen: ReadonlySet<string>) {
  const delivered = new Set(seen);
  const actions: Action[] = [];
  for (const part of parts) {
    if (part.state !== 'output-available' || typeof part.toolCallId !== 'string' || delivered.has(part.toolCallId)) continue;
    const parsed = pagePresentationResult.safeParse(part.output);
    if (!parsed.success || parsed.data.presentation === 'preview') continue;
    const name = part.type === 'dynamic-tool' ? part.toolName : part.type.replace(/^tool-/, '');
    const effective = name === 'execute_tool' && part.input && typeof part.input === 'object' && 'tool_name' in part.input
      ? part.input.tool_name
      : name;
    if (effective !== actionTools[parsed.data.presentation]) continue;
    delivered.add(part.toolCallId);
    actions.push(parsed.data);
  }
  return { delivered, actions };
}

/** A receiver belongs to one admitted POST, independent of transcript mounts and observers. */
export function createPresentationReceiver({
  onTab,
  onPane,
}: {
  onTab: (action: Extract<Action, { presentation: 'tab' }>) => void;
  onPane: (action: Extract<Action, { presentation: 'pane' }>) => void;
}) {
  let delivered = new Set<string>();
  return (parts: readonly StreamPart[]) => {
    const result = presentationActions(parts, delivered);
    delivered = result.delivered;
    for (const action of result.actions) {
      if (action.presentation === 'tab') onTab(action);
      else onPane(action);
    }
  };
}
