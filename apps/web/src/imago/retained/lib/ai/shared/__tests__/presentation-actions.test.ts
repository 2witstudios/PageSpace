// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import type { WorkspaceNode } from '@pagespace/lib/agent-workspaces/workspace-node';
import type { WorkspaceNodeTarget } from '@pagespace/lib/agent-workspaces/workspace-node-wire';
import { createPresentationDelivery } from '@/imago/retained/lib/ai/shared/presentation-actions';
import { useAgentWorkspaceStore } from '@/imago/retained/stores/agent-workspace/useAgentWorkspaceStore';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/imago/retained/hooks/conversationMessagesLoaders', () => ({ recoverCompletedReplyParts: vi.fn() }));

const workspaceId = 'workspace';
const conversationId = 'conversation';
const source = {
  nodeType: 'pane', id: 'source', parentId: workspaceId, position: 0,
  target: { kind: 'chat', id: conversationId },
} satisfies WorkspaceNode;
const destination = {
  nodeType: 'pane', id: 'destination', parentId: workspaceId, position: 1,
  target: { kind: 'page', id: 'page' },
} satisfies WorkspaceNode;
const initialNodes: WorkspaceNode[] = [
  { nodeType: 'root', id: workspaceId, parentId: null, position: 0, axis: 'row' },
  source,
];
const nodes = [...initialNodes, destination];
const pageMetadata: WorkspaceNodeTarget = {
  id: destination.target.id, kind: 'page', title: 'Presentation notes', lastMessageAt: null, agentPageId: null,
};
const toolOutput = [{
  type: 'tool-open_page_pane',
  toolCallId: 'place-page',
  state: 'output-available',
  output: { presentation: 'pane', workspaceId, nodeId: destination.id, placement: 'placed' },
}];
const snapshotResponse = () => Response.json({ rev: 2, nodes, targets: [pageMetadata] });
const store = () => useAgentWorkspaceStore.getState();
const tree = () => store().workspaces[workspaceId];
const deliver = () => createPresentationDelivery({
  agentId: null, conversationId, messageId: 'reply', grid: { workspaceId, nodeId: source.id },
});

beforeEach(() => {
  fetchWithAuth.mockReset();
  useAgentWorkspaceStore.setState({ workspaces: {}, sync: {}, focus: {}, queueErrors: {} });
  store().hydrateFromServer(workspaceId, { rev: 1, nodes: initialNodes, targets: [] });
  store().applyRemoteUpdate({ workspaceId, rev: 2, nodes });
});

it('hydrates the authorized page title when a structural event seats the pane before the sender result', async () => {
  fetchWithAuth.mockResolvedValue(snapshotResponse());
  expect(tree().nodes).toContainEqual(destination);
  expect(tree().targets).toEqual([]);
  expect(tree().activeNodeId).toBe(source.id);

  const receiver = deliver();
  receiver.update(toolOutput);
  receiver.update(toolOutput);

  expect(fetchWithAuth).toHaveBeenCalledOnce();
  expect(fetchWithAuth).toHaveBeenCalledWith('/api/agent-workspaces/workspace/nodes');
  await vi.waitFor(() => {
    expect(tree().targets).toContainEqual(pageMetadata);
    expect(tree().activeNodeId).toBe(destination.id);
  });
});

it('focuses an already resolved page pane without reading another snapshot', () => {
  store().hydrateFromServer(workspaceId, { rev: 2, nodes, targets: [pageMetadata] });

  deliver().update(toolOutput);

  expect(fetchWithAuth).not.toHaveBeenCalled();
  expect(tree().activeNodeId).toBe(destination.id);
});

it('keeps focus in the source pane if its conversation changes before the snapshot arrives', async () => {
  let settle: (response: Response) => void = () => {};
  fetchWithAuth.mockReturnValue(new Promise<Response>(resolve => { settle = resolve; }));

  deliver().update(toolOutput);
  expect(fetchWithAuth).toHaveBeenCalledOnce();

  const reboundNodes: WorkspaceNode[] = [
    initialNodes[0], { ...source, target: { kind: 'chat', id: 'other-conversation' } }, destination,
  ];
  const latestSnapshot = { rev: 3, nodes: reboundNodes, targets: [pageMetadata] };
  store().applyRemoteUpdate({ workspaceId, rev: 3, nodes: reboundNodes });
  settle(Response.json(latestSnapshot));

  await vi.waitFor(() => expect(tree().targets).toContainEqual(pageMetadata));
  expect(tree().activeNodeId).toBe(source.id);
});
