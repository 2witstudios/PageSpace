import { beforeEach, expect, it, vi } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const deps = vi.hoisted(() => ({
  actorCanView: vi.fn(),
  userCanView: vi.fn(),
  sourceAllowed: vi.fn(),
  place: vi.fn(),
  find: vi.fn(),
}));
vi.mock('../actor-permissions', () => ({
  canActorViewPage: deps.actorCanView,
  toolActor: (context: { accessActor: unknown }) => context.accessActor,
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({ canUserViewPage: deps.userCanView }));
vi.mock('../../chat-pipeline/presentation-host', () => ({ authorizeGridSource: deps.sourceAllowed }));
vi.mock('@/lib/agent-workspaces/workspace-node-placement', () => ({ placePagePaneForConversation: deps.place }));
vi.mock('@pagespace/db/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: deps.find }) }) }) },
}));

import { pagePresentationTools } from '../page-presentation-tools';

const actor = credentialActor('viewer', null);
const grid = { workspaceId: 'workspace', nodeId: 'source' };
const options = (hostGrid: typeof grid | null) => ({
  toolCallId: 'call', messages: [],
  experimental_context: { presentationHost: { grid: hostGrid }, accessActor: actor, conversationId: 'conversation' },
});

beforeEach(() => {
  vi.resetAllMocks();
  deps.actorCanView.mockResolvedValue(true);
  deps.userCanView.mockResolvedValue(true);
  deps.sourceAllowed.mockResolvedValue(true);
  deps.find.mockResolvedValue([{ id: 'page' }]);
});

it('persists an opaque reference for a page both the agent and current viewer can access', async () => {
  const result = await pagePresentationTools.show_page.execute!({ pageId: 'page' }, options(null));
  expect(result).toEqual({ presentation: 'preview', pageId: 'page' });
  expect(deps.place).not.toHaveBeenCalled();
});

it('refuses a cross-drive page that only the agent may view', async () => {
  deps.userCanView.mockResolvedValue(false);
  const result = await pagePresentationTools.open_page_in_tab.execute!({ pageId: 'page' }, options(null));
  expect(result).toHaveProperty('error');
  expect(deps.find).not.toHaveBeenCalled();
});

it('refuses placement after the source or the target loses access, even for an existing destination pane', async () => {
  deps.sourceAllowed.mockResolvedValueOnce(false);
  const execute = pagePresentationTools.open_page_pane.execute!;
  expect(await execute({ pageId: 'page' }, options(grid))).toHaveProperty('error');
  deps.actorCanView.mockResolvedValueOnce(false);
  expect(await execute({ pageId: 'page' }, options(grid))).toHaveProperty('error');
  expect(deps.place).not.toHaveBeenCalled();

  deps.place.mockResolvedValue({ nodeId: 'destination', placement: 'existing' });
  expect(await execute({ pageId: 'page' }, options(grid))).toEqual({
    presentation: 'pane', workspaceId: 'workspace', nodeId: 'destination', placement: 'existing',
  });
  expect(deps.place).toHaveBeenCalledWith({ ...grid, conversationId: 'conversation', pageId: 'page', viewer: actor });
});
