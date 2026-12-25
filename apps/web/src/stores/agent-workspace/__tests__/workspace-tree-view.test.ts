// @vitest-environment jsdom
import '@/test/imago-setup';
/**
 * The derivations both renderings share — and, above all, the cases that only
 * exist because a member can be in the workspace WITHOUT being on the screen.
 */
import { describe, expect, it } from 'vitest';
import type { PaneNode, WorkspaceNode } from '@pagespace/lib/agent-workspaces/workspace-node';
import type { WorkspaceTree } from '@/stores/agent-workspace/useAgentWorkspaceStore';
import {
  artifactRowsOf,
  conversationDirectoryOf,
  conversationPlacement,
  gridPanesOf,
  indexTargets,
  isOnGrid,
  lookupTarget,
  nodeShowing,
  paneNodesOf,
  titleOf,
} from '@/stores/agent-workspace/workspace-tree-view';

const WS = 'ws-1';
const root: WorkspaceNode = { nodeType: 'root', id: WS, parentId: null, position: 0, axis: 'row' };

function chat(id: string, parentId: string, position: number, conversationId: string): PaneNode {
  return { nodeType: 'pane', id, parentId, position, target: { kind: 'chat', id: conversationId } };
}
function page(id: string, parentId: string, position: number, pageId: string): PaneNode {
  return { nodeType: 'pane', id, parentId, position, target: { kind: 'page', id: pageId } };
}
function shell(id: string, parentId: string, position: number, shellId: string): PaneNode {
  return { nodeType: 'pane', id, parentId, position, target: { kind: 'terminal', id: shellId } };
}

function makeTree(
  nodes: WorkspaceNode[],
  targets: WorkspaceTree['targets'] = [],
  // Defaults to a SERVER-READ tree: every derivation below other than
  // `conversationDirectoryOf` is about what a resolved tree looks like, and
  // only that one distinguishes a locally-seeded tree from a read one.
  hasServerSnapshot = true,
): WorkspaceTree {
  return {
    workspaceId: WS,
    rev: 1,
    nodes,
    targets,
    hasServerSnapshot,
    activeNodeId: null,
    pendingPickerNodeId: null,
  };
}

function chatTarget(
  conversationId: string,
  { agentPageId = null, lastMessageAt = null, title = 'Thread', agentUnnamed }: Partial<{
    agentPageId: string | null;
    lastMessageAt: string | null;
    title: string;
    agentUnnamed: true;
  }> = {},
): WorkspaceTree['targets'][number] {
  return { id: conversationId, kind: 'chat', title, lastMessageAt, agentPageId, ...(agentUnnamed && { agentUnnamed }) };
}

describe('gridPanesOf', () => {
  it('should walk depth-first through nested containers, in render order', () => {
    const nodes: WorkspaceNode[] = [
      root,
      { nodeType: 'split', id: 's', parentId: WS, position: 0, axis: 'column' },
      chat('a', 's', 0, 'c1'),
      chat('b', 's', 1, 'c2'),
      chat('c', WS, 1, 'c3'),
    ];
    expect(gridPanesOf(nodes).map((node) => node.id)).toEqual(['a', 'b', 'c']);
  });

  it('should agree with paneNodesOf, because every pane is in the tree', () => {
    // These two used to differ by exactly the PARKED panes: `paneNodesOf`
    // enumerated members and `gridPanesOf` enumerated rectangles. They are now
    // the same set in a different ORDER, which is all `gridPanesOf` is for.
    const nodes = [
      root,
      { nodeType: 'split', id: 's', parentId: WS, position: 0, axis: 'column' } as WorkspaceNode,
      chat('a', 's', 0, 'c1'),
      chat('b', 's', 1, 'c2'),
      chat('c', WS, 1, 'c3'),
    ];
    expect(gridPanesOf(nodes).map((node) => node.id)).toEqual(['a', 'b', 'c']);
    expect(paneNodesOf(nodes).map((node) => node.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('should answer nothing for a tree with no root', () => {
    expect(gridPanesOf([])).toEqual([]);
  });

  it('should terminate on a cyclic parent chain', () => {
    const nodes: WorkspaceNode[] = [
      root,
      { nodeType: 'split', id: 's1', parentId: WS, position: 0, axis: 'row' },
      { nodeType: 'split', id: 's2', parentId: 's1', position: 0, axis: 'row' },
      // s1 re-parented under its own descendant — a cycle the wire could carry.
      { nodeType: 'split', id: 's3', parentId: 's2', position: 0, axis: 'row' },
      chat('a', 's3', 0, 'c1'),
    ];
    expect(() => gridPanesOf([...nodes, { ...nodes[1], parentId: 's3' } as WorkspaceNode])).not.toThrow();
  });
});

describe('titleOf', () => {
  const index = indexTargets([
    { id: 'c1', kind: 'chat', title: 'Planning', lastMessageAt: null, agentPageId: 'agent-1' },
  ]);

  it('should use the resolved title', () => {
    expect(titleOf(index, chat('a', WS, 0, 'c1'))).toBe('Planning');
  });

  /**
   * A target with no entry is either GONE or one this viewer may not read, and
   * the two are deliberately indistinguishable. Either way the node still
   * occupies a rectangle and still has to be closable, so it must never render
   * as an error or collapse to nothing.
   */
  it('should fall back to the kind for an unresolved target', () => {
    expect(titleOf(index, chat('a', WS, 0, 'unknown'))).toBe('Conversation');
    expect(titleOf(index, page('b', WS, 1, 'unknown'))).toBe('Page');
    expect(titleOf(index, shell('c', WS, 2, 'unknown'))).toBe('Shell');
  });

  it('should fall back for a resolved-but-blank title, which redaction can produce', () => {
    const blank = indexTargets([{ id: 'c9', kind: 'chat', title: '   ', lastMessageAt: null, agentPageId: null }]);
    expect(titleOf(blank, chat('a', WS, 0, 'c9'))).toBe('Conversation');
  });

  it('should name an unbound pane', () => {
    expect(titleOf(index, { nodeType: 'pane', id: 'a', parentId: WS, position: 0, target: null })).toBe('New pane');
  });

  it('should not resolve a target of the wrong KIND with the same id', () => {
    // `targetId` is polymorphic — a conversation id and a page id may coincide.
    expect(lookupTarget(index, page('a', WS, 0, 'c1'))).toBeUndefined();
  });
});

describe('artifactRowsOf', () => {
  it('should list every page pane the tree holds, in render order', () => {
    // It used to concatenate a second list — the parked panes — so that a member
    // off the screen still appeared. One walk covers it now, because there is
    // nowhere off the screen for a member to be.
    const tree = makeTree(
      [root, page('open', WS, 0, 'page-a'), page('other', WS, 1, 'page-b')],
      [
        { id: 'page-a', kind: 'page', title: 'Spec', lastMessageAt: null, agentPageId: null },
        { id: 'page-b', kind: 'page', title: 'Notes', lastMessageAt: null, agentPageId: null },
      ],
    );
    expect(artifactRowsOf(tree)).toEqual([
      { key: 'page:page-a', kind: 'page', targetId: 'page-a', title: 'Spec', placement: 'grid', nodeId: 'open' },
      { key: 'page:page-b', kind: 'page', targetId: 'page-b', title: 'Notes', placement: 'grid', nodeId: 'other' },
    ]);
  });

  it('should not list chats — the conversation listing owns those rows', () => {
    const tree = makeTree([root, chat('a', WS, 0, 'c1')]);
    expect(artifactRowsOf(tree)).toEqual([]);
  });

  it('should not list terminals — the shell list already covers every shell', () => {
    const tree = makeTree([root, shell('a', WS, 0, 'shell-1')]);
    expect(artifactRowsOf(tree)).toEqual([]);
  });

  it('should list one row for a page open in two panes, addressed by the grid-first node', () => {
    const tree = makeTree(
      [root, page('first', WS, 0, 'page-a'), page('second', WS, 1, 'page-a')],
      [{ id: 'page-a', kind: 'page', title: 'Spec', lastMessageAt: null, agentPageId: null }],
    );
    const rows = artifactRowsOf(tree);
    expect(rows).toHaveLength(1);
    expect(rows[0].nodeId).toBe('first');
  });
});

describe('conversationPlacement', () => {
  const tree = makeTree([root, chat('open', WS, 0, 'c1'), chat('nested', WS, 1, 'c2')]);

  it('should report a thread this workspace holds', () => {
    expect(conversationPlacement(tree, 'c1')).toEqual({ placement: 'grid', nodeId: 'open' });
  });

  it('has no third answer — a node that exists is on screen', () => {
    // `'parked'` used to be the middle state: a member off the grid, which the
    // sidebar rendered dimmed. It is gone with the state it named, so the only
    // question left is whether this workspace holds a node at all.
    expect(conversationPlacement(tree, 'c2').placement).toBe('grid');
  });

  /** A thread this workspace does not hold is not a member of it. */
  it('should report a thread with no node as unplaced', () => {
    expect(conversationPlacement(tree, 'never-placed')).toEqual({ placement: 'unplaced', nodeId: null });
  });

  it('should report unplaced for a workspace the store has not seated', () => {
    expect(conversationPlacement(undefined, 'c1')).toEqual({ placement: 'unplaced', nodeId: null });
  });
});

describe('nodeShowing / isOnGrid', () => {
  const nodes: WorkspaceNode[] = [
    root,
    chat('open', WS, 0, 'c1'),
    { nodeType: 'split', id: 's', parentId: WS, position: 1, axis: 'column' },
    chat('deep', 's', 0, 'c2'),
    chat('beside', 's', 1, 'c3'),
  ];

  it('should find a node NESTED anywhere, because the binding is not a property of depth', () => {
    expect(nodeShowing(nodes, 'chat', 'c2')?.id).toBe('deep');
  });

  it('should answer for presence, which is now the whole of the question', () => {
    expect(isOnGrid(nodes, 'open')).toBe(true);
    expect(isOnGrid(nodes, 'deep')).toBe(true);
    expect(isOnGrid(nodes, 'ghost')).toBe(false);
  });
});

describe('conversationDirectoryOf', () => {
  it('given a tree never read from the server, should answer NOT RESOLVED rather than empty', () => {
    // `runCommand` seeds a root client-side at rev 0, so nodes can exist having
    // never been read. Answering `[]` here would let a close act on a listing
    // nobody has confirmed.
    const seeded = makeTree([root, chat('p1', WS, 0, 'c1')], [chatTarget('c1')], false);
    expect(conversationDirectoryOf(seeded)).toBeNull();
  });

  it('given no tree at all, should answer NOT RESOLVED', () => {
    expect(conversationDirectoryOf(undefined)).toBeNull();
  });

  it('should take MEMBERSHIP from the nodes, so a member whose facts have not arrived is still a member', () => {
    // The case a structural broadcast produces: another member placed a thread,
    // the nodes carry it, the per-viewer targets do not yet.
    const tree = makeTree([root, chat('p1', WS, 0, 'c1'), chat('p2', WS, 1, 'c2')], [chatTarget('c1')]);
    const directory = conversationDirectoryOf(tree);
    expect([...(directory?.memberConversationIds ?? [])]).toEqual(['c1', 'c2']);
  });

  it('should keep an unresolved member OUT of the agent-keyed list, never defaulting it to the Assistant', () => {
    // `agentPageId: null` is the Global Assistant, a real agent — a placeholder
    // would make a switch to the Assistant focus a thread of unknown agent. The
    // one resolved member here carries a REAL agent, so any null in `resolved`
    // could only have come from the unresolved one being padded in.
    const tree = makeTree(
      [root, chat('p1', WS, 0, 'c1'), chat('p2', WS, 1, 'c2')],
      [chatTarget('c1', { agentPageId: 'agent-1' })],
    );
    const directory = conversationDirectoryOf(tree);
    expect(directory?.resolved.map((member) => member.conversationId)).toEqual(['c1']);
    expect(directory?.resolved.some((member) => member.agentPageId === null)).toBe(false);
  });

  it('should keep a thread whose agent is not named as a known member, marked so it matches no agent', () => {
    const tree = makeTree([root, chat('p1', WS, 0, 'c1')], [chatTarget('c1', { agentPageId: null, agentUnnamed: true })]);
    const directory = conversationDirectoryOf(tree);
    expect(directory?.hasUnresolved).toBe(false);
    expect(directory?.resolved).toEqual([expect.objectContaining({ conversationId: 'c1', agentPageId: null, agentUnnamed: true })]);
  });

  it('should report unresolved facts exactly when a chat node has no target entry', () => {
    const complete = makeTree([root, chat('p1', WS, 0, 'c1')], [chatTarget('c1')]);
    expect(conversationDirectoryOf(complete)?.hasUnresolved).toBe(false);

    const partial = makeTree([root, chat('p1', WS, 0, 'c1'), chat('p2', WS, 1, 'c2')], [chatTarget('c1')]);
    expect(conversationDirectoryOf(partial)?.hasUnresolved).toBe(true);
  });

  it('should carry the agent and activity a resolved member was read with', () => {
    const tree = makeTree(
      [root, chat('p1', WS, 0, 'c1')],
      [chatTarget('c1', { agentPageId: 'agent-7', lastMessageAt: '2026-08-10T00:00:00.000Z' })],
    );
    expect(conversationDirectoryOf(tree)?.resolved).toEqual([
      { conversationId: 'c1', agentPageId: 'agent-7', lastMessageAt: '2026-08-10T00:00:00.000Z' },
    ]);
  });

  it('should ignore terminals, pages and unbound panes — only chats are conversations', () => {
    const tree = makeTree(
      [root, shell('t', WS, 0, 'sh-1'), page('g', WS, 1, 'page-1'), { nodeType: 'pane', id: 'empty', parentId: WS, position: 2, target: null }],
      [{ id: 'sh-1', kind: 'terminal', title: 'Shell', lastMessageAt: null, agentPageId: null }],
    );
    const directory = conversationDirectoryOf(tree);
    expect(directory?.memberConversationIds.size).toBe(0);
    expect(directory?.resolved).toEqual([]);
    expect(directory?.hasUnresolved).toBe(false);
  });
});
